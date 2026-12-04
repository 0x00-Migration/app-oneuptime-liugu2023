import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { Ports, Secrets, StackState } from "./types";

const MAX_LOG_LINES = 160;
const MAX_LINE_CHARS = 400;
const LINUX_UNIX_SOCKET_MAX_BYTES = 104;

let gatewayLogPath: string | null = null;

export function setGatewayLogFile(filePath: string): void {
  gatewayLogPath = filePath;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function pushLog(state: StackState, tag: string, line: string): void {
  const cleaned = line.replace(/\r/g, "").trimEnd();
  if (!cleaned) return;
  const entry = `[${tag}] ${cleaned}`;
  state.logs.push(entry);
  if (state.logs.length > MAX_LOG_LINES) {
    state.logs.splice(0, state.logs.length - MAX_LOG_LINES);
  }
  console.log(entry);
  if (
    gatewayLogPath &&
    (tag === "boot" || tag === "proxy" || tag === "probe" || tag === "test-endpoint" || tag === "clickhouse")
  ) {
    try {
      fs.appendFileSync(
        gatewayLogPath,
        `${new Date().toISOString()} [pid=${process.pid}] ${entry}\n`,
      );
    } catch {
      // ignore log write errors
    }
  }
}

export function attachLogs(
  state: StackState,
  tag: string,
  child: ChildProcess,
  logFile?: string,
): void {
  const stream = logFile ? fs.createWriteStream(logFile, { flags: "a" }) : null;
  const handle = (chunk: Buffer): void => {
    const text = chunk.toString("utf8");
    stream?.write(text);
    for (const line of text.split("\n")) {
      if (line.trim()) {
        pushLog(state, tag, line.slice(0, MAX_LINE_CHARS));
      }
    }
  };
  child.stdout?.on("data", handle);
  child.stderr?.on("data", handle);
  child.on("close", () => {
    stream?.end();
  });
}

export function runCommand(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: ["ignore", "pipe", "pipe"],
      ...opts,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(
          new Error(
            `Command failed (${code}): ${cmd} ${args.join(" ")}\n${stderr || stdout}`,
          ),
        );
      }
    });
  });
}

export function getEffectiveMemoryLimitMb(): number {
  const hostMb = Math.floor(os.totalmem() / 1048576);
  for (const cgPath of ["/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"]) {
    try {
      const raw = fs.readFileSync(cgPath, "utf8").trim();
      if (raw && raw !== "max") {
        const bytes = Number(raw);
        if (Number.isFinite(bytes) && bytes > 128 * 1048576 && bytes < hostMb * 1048576) {
          return Math.floor(bytes / 1048576);
        }
      }
    } catch {
      // Not in a cgroup with readable memory limit
    }
  }
  return hostMb;
}

export interface AppDirectories {
  dataRoot: string;
  runtimeRoot: string;
  dataFsType: string;
  runtimeFsType: string;
}

/**
 * Determine the Linux filesystem type backing targetPath by inspecting /proc/self/mountinfo.
 * Returns "unknown" on non-Linux hosts or if mountinfo cannot be read.
 */
export function getMountFsType(targetPath: string): string {
  try {
    const resolved = path.resolve(targetPath);
    const lines = fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n");
    let bestLen = -1;
    let bestFs = "unknown";
    for (const line of lines) {
      if (!line) continue;
      const sepIdx = line.indexOf(" - ");
      if (sepIdx === -1) continue;
      const left = line.slice(0, sepIdx).split(" ");
      const right = line.slice(sepIdx + 3).split(" ");
      const mountPoint = (left[4] || "").replace(/\\040/g, " ");
      const fsType = right[0] || "unknown";
      if (!mountPoint) continue;
      const matches =
        mountPoint === "/" ||
        resolved === mountPoint ||
        resolved.startsWith(`${mountPoint}/`);
      if (matches && mountPoint.length > bestLen) {
        bestLen = mountPoint.length;
        bestFs = fsType;
      }
    }
    return bestFs;
  } catch {
    return "unknown";
  }
}

/**
 * Resolve persistent data and extracted-runtime directories.
 * In real Dopame OS (bwrap sandbox), $HOME is mounted on an ephemeral RAM tmpfs while
 * $HOME/.local/share/acde/storage/app-<id> and $HOME/.cache/acde/apps/<id> are bind-mounted
 * to persistent disk (acfs). When ACDE_APP_DATA falls inside tmpfs, automatically redirect
 * persistent data to the bind-mounted storage directory and runtime extraction to the
 * bind-mounted cache directory so data survives restarts and tmpfs never OOMs.
 */
export function resolveAppDirectories(): AppDirectories {
  const appId = process.env.ACDE_APP_ID?.trim() || "oneuptime";
  const home = process.env.HOME?.trim() || os.homedir();
  const envDataRoot = path.resolve(process.env.ACDE_APP_DATA?.trim() || process.cwd());
  const envFsType = getMountFsType(envDataRoot);

  const bwrapStorage = path.join(home, ".local", "share", "acde", "storage", `app-${appId}`);
  const bwrapCache = path.join(home, ".cache", "acde", "apps", appId);

  let dataRoot = envDataRoot;
  let dataFsType = envFsType;
  if (envFsType === "tmpfs" && fs.existsSync(bwrapStorage)) {
    const storageFs = getMountFsType(bwrapStorage);
    if (storageFs !== "tmpfs") {
      dataRoot = bwrapStorage;
      dataFsType = storageFs;
    }
  }

  let runtimeRoot = path.join(dataRoot, "runtime");
  let runtimeFsType = dataFsType;
  if (envFsType === "tmpfs" && fs.existsSync(bwrapCache)) {
    const cacheFs = getMountFsType(bwrapCache);
    if (cacheFs !== "tmpfs") {
      runtimeRoot = path.join(bwrapCache, "runtime");
      runtimeFsType = cacheFs;
    }
  }

  return { dataRoot, runtimeRoot, dataFsType, runtimeFsType };
}

/**
 * Prefer $ACDE_APP_SOCKETS for native AF_UNIX sockets (per Dopame OS spec),
 * falling back to a short /tmp directory if unset or if sun_path would exceed Linux's 108-byte limit.
 */
export function resolveIpcSocketDir(dataRoot: string): string {
  const acdeSockDir = process.env.ACDE_APP_SOCKETS?.trim();
  if (
    acdeSockDir &&
    Buffer.byteLength(path.join(acdeSockDir, ".s.PGSQL.65535")) <=
      LINUX_UNIX_SOCKET_MAX_BYTES
  ) {
    fs.mkdirSync(acdeSockDir, { recursive: true, mode: 0o700 });
    return acdeSockDir;
  }
  const shortHash = crypto
    .createHash("sha1")
    .update(dataRoot)
    .digest("hex")
    .slice(0, 10);
  const fallback = path.join(os.tmpdir(), `ou-sock-${shortHash}`);
  fs.mkdirSync(fallback, { recursive: true, mode: 0o700 });
  return fallback;
}

export function loadOrCreateSecrets(dataRoot: string): Secrets {
  const secretsPath = path.join(dataRoot, "secrets.json");
  if (fs.existsSync(secretsPath)) {
    try {
      const parsed = JSON.parse(
        fs.readFileSync(secretsPath, "utf8"),
      ) as Partial<Secrets>;
      if (
        parsed.oneuptimeSecret &&
        parsed.encryptionSecret &&
        parsed.pgPassword &&
        parsed.redisPassword &&
        parsed.chPassword &&
        parsed.registerProbeKey &&
        parsed.probeKey
      ) {
        return parsed as Secrets;
      }
    } catch {
      // Regenerate below if secrets.json is corrupted
    }
  }
  const hex = (bytes: number): string => crypto.randomBytes(bytes).toString("hex");
  const secrets: Secrets = {
    oneuptimeSecret: hex(32),
    encryptionSecret: hex(32),
    pgPassword: hex(16),
    redisPassword: hex(16),
    chPassword: hex(16),
    registerProbeKey: hex(24),
    probeKey: hex(24),
  };
  fs.mkdirSync(dataRoot, { recursive: true });
  fs.writeFileSync(secretsPath, `${JSON.stringify(secrets, null, 2)}\n`, {
    mode: 0o600,
  });
  return secrets;
}

export function persistTestEndpointPort(
  dataRoot: string,
  secrets: Secrets,
  port: number,
): void {
  if (secrets.testEndpointPort === port) return;
  secrets.testEndpointPort = port;
  const secretsPath = path.join(dataRoot, "secrets.json");
  fs.mkdirSync(dataRoot, { recursive: true });
  fs.writeFileSync(secretsPath, `${JSON.stringify(secrets, null, 2)}\n`, {
    mode: 0o600,
  });
}

/**
 * Allocate 10 free loopback TCP ports via an unpatched child Node process
 * (server.ts runs under acde-listen.js which turns net.Server.listen into unix sockets).
 * Reuses preferredTestEndpointPort when available so monitors targeting the built-in
 * Test Endpoint continue working seamlessly across app restarts.
 */
export async function allocateFreePorts(
  nodeBin: string,
  preferredTestEndpointPort?: number,
): Promise<Ports> {
  const pref =
    typeof preferredTestEndpointPort === "number" &&
    Number.isInteger(preferredTestEndpointPort) &&
    preferredTestEndpointPort >= 1024 &&
    preferredTestEndpointPort <= 65535
      ? preferredTestEndpointPort
      : 0;
  const script = `
const net = require("node:net");
const preferredTestPort = ${pref};
function getPort(preferred = 0) {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on("error", (err) => {
      if (preferred > 0) {
        getPort(0).then(resolve, reject);
      } else {
        reject(err);
      }
    });
    s.listen(preferred, "127.0.0.1", () => {
      resolve({ server: s, port: s.address().port });
    });
  });
}
(async () => {
  const held = [];
  // Hold the preferred test endpoint port first so the other 9 dynamic allocations cannot grab it.
  const testHeld = await getPort(preferredTestPort);
  for (let i = 0; i < 9; i++) held.push(await getPort(0));
  held.push(testHeld);
  const ports = held.map((h) => h.port);
  await Promise.all(held.map((h) => new Promise((r) => h.server.close(r))));
  process.stdout.write(JSON.stringify(ports));
})();
`;
  const { stdout } = await runCommand(nodeBin, ["-e", script]);
  const [
    pg,
    redis,
    chHttp,
    chNative,
    chKeeper,
    chRaft,
    chInterserver,
    app,
    probe,
    testEndpoint,
  ] = JSON.parse(stdout) as number[];
  return {
    pg,
    redis,
    chHttp,
    chNative,
    chKeeper,
    chRaft,
    chInterserver,
    app,
    probe,
    testEndpoint,
  };
}

export function waitForUnixSocket(
  socketPath: string,
  timeoutMs: number,
  isShuttingDown: () => boolean,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = (): void => {
      if (isShuttingDown()) {
        reject(new Error("Shutting down"));
        return;
      }
      if (!fs.existsSync(socketPath)) {
        if (Date.now() > deadline) {
          reject(new Error(`Timed out waiting for unix socket ${socketPath}`));
        } else {
          setTimeout(attempt, 200);
        }
        return;
      }
      const sock = net.connect(socketPath);
      sock.once("connect", () => {
        sock.destroy();
        resolve();
      });
      sock.once("error", () => {
        sock.destroy();
        if (Date.now() > deadline) {
          reject(new Error(`Timed out connecting to unix socket ${socketPath}`));
        } else {
          setTimeout(attempt, 200);
        }
      });
    };
    attempt();
  });
}

export async function waitForHttpOk(
  url: string,
  timeoutMs: number,
  isShuttingDown: () => boolean,
  checkAlive?: () => void,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isShuttingDown()) {
      throw new Error("Shutting down");
    }
    checkAlive?.();
    const ok = await new Promise<boolean>((resolve) => {
      const req = http.get(url, { timeout: 2500 }, (res) => {
        res.resume();
        resolve(
          res.statusCode !== undefined &&
            res.statusCode >= 200 &&
            res.statusCode < 300,
        );
      });
      req.on("error", () => resolve(false));
      req.on("timeout", () => {
        req.destroy();
        resolve(false);
      });
    });
    if (ok) return;
    await sleep(400);
  }
  throw new Error(`Timed out waiting for HTTP 2xx at ${url}`);
}

export function readRequestBody(
  req: http.IncomingMessage,
  maxBytes = 1024 * 1024,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function getDirSizeBytes(dir: string): number {
  let total = 0;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        total += getDirSizeBytes(full);
      } else if (entry.isFile()) {
        total += fs.statSync(full).size;
      }
    }
  } catch {
    // Ignore transient files removed during traversal
  }
  return total;
}

export function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
): void {
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload));
}
