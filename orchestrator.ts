import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ACTIONS_BRIDGE_MJS } from "./actions-bridge";
import { DESKTOP_BAR_JS } from "./desktop-bar";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_ROOT = path.resolve(
  process.argv[2] || process.env.ACDE_APP_DATA || process.cwd(),
);
const BUNDLE_DIR = path.resolve(
  process.argv[3] ||
    [
      __dirname,
      path.resolve(__dirname, "../web/_oneuptime_bundle"),
      path.resolve(__dirname, "runtime-bundle/_oneuptime_bundle"),
    ].find((p) => fs.existsSync(path.join(p, "manifest.json"))) ||
    __dirname,
);
const LISTEN_PORT = Number(process.env.ORCHESTRATOR_PORT || 0);
const PUBLIC_HOST = process.env.ONEUPTIME_PUBLIC_HOST || "acde.local";

type ServiceName = "postgres" | "redis" | "clickhouse" | "app" | "probe" | "testEndpoint";
type ServiceState = "pending" | "starting" | "ready" | "error" | "stopped";

interface Secrets {
  oneuptimeSecret: string;
  encryptionSecret: string;
  pgPassword: string;
  redisPassword: string;
  chPassword: string;
  registerProbeKey: string;
  probeKey: string;
}

interface Ports {
  pg: number;
  redis: number;
  chHttp: number;
  chNative: number;
  chKeeper: number;
  chRaft: number;
  chInterserver: number;
  app: number;
  probe: number;
  testEndpoint: number;
}

interface IpcEndpoints {
  postgresSocketDir: string | null;
  redisSocketPath: string | null;
}

interface BundleManifest {
  buildId: string;
  archives: Record<string, { sha256: string; size: number }>;
}

const state = {
  phase: "initializing" as string,
  ready: false,
  error: null as string | null,
  services: {
    postgres: "pending" as ServiceState,
    redis: "pending" as ServiceState,
    clickhouse: "pending" as ServiceState,
    app: "pending" as ServiceState,
    probe: "pending" as ServiceState,
  },
  ports: null as Ports | null,
  ipc: {
    postgresSocketDir: null as string | null,
    redisSocketPath: null as string | null,
  } as IpcEndpoints,
  logs: [] as string[],
};

const children = new Map<ServiceName, ChildProcess>();
let shuttingDown = false;
let appTargetPort: number | null = null;
let testEndpointPort: number | null = null;
let runtimeNodeBin: string | null = null;
let runtimeOneuptimeDir: string | null = null;

function pushLog(tag: string, line: string): void {
  const cleaned = line.replace(/\r/g, "").trimEnd();
  if (!cleaned) return;
  const entry = `[${tag}] ${cleaned}`;
  state.logs.push(entry);
  if (state.logs.length > 160) {
    state.logs.splice(0, state.logs.length - 160);
  }
  console.log(entry);
}

function attachLogs(tag: string, child: ChildProcess, logFile?: string): void {
  const stream = logFile ? fs.createWriteStream(logFile, { flags: "a" }) : null;
  const handle = (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    stream?.write(text);
    for (const line of text.split("\n")) {
      if (line.trim()) {
        pushLog(tag, line.slice(0, 400));
      }
    }
  };
  child.stdout?.on("data", handle);
  child.stderr?.on("data", handle);
  child.on("close", () => {
    stream?.end();
  });
}

function runCommand(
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
    child.stdout?.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr?.on("data", (d) => {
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

function resolveIpcSocketDir(): string {
  // Prefer $ACDE_APP_SOCKETS for native AF_UNIX sockets (per Dopame OS convention),
  // falling back to a short /tmp directory if unset or if sun_path would exceed Linux's 108-byte limit.
  const acdeSockDir = process.env.ACDE_APP_SOCKETS?.trim();
  if (acdeSockDir && Buffer.byteLength(path.join(acdeSockDir, ".s.PGSQL.65535")) <= 104) {
    fs.mkdirSync(acdeSockDir, { recursive: true, mode: 0o700 });
    return acdeSockDir;
  }
  const shortHash = crypto.createHash("sha1").update(DATA_ROOT).digest("hex").slice(0, 10);
  const fallback = path.join(os.tmpdir(), `ou-sock-${shortHash}`);
  fs.mkdirSync(fallback, { recursive: true, mode: 0o700 });
  return fallback;
}

function loadOrCreateSecrets(): Secrets {
  const secretsPath = path.join(DATA_ROOT, "secrets.json");
  if (fs.existsSync(secretsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(secretsPath, "utf8")) as Partial<Secrets>;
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
      // regenerate below
    }
  }
  const hex = (bytes: number) => crypto.randomBytes(bytes).toString("hex");
  const secrets: Secrets = {
    oneuptimeSecret: hex(32),
    encryptionSecret: hex(32),
    pgPassword: hex(16),
    redisPassword: hex(16),
    chPassword: hex(16),
    registerProbeKey: hex(24),
    probeKey: hex(24),
  };
  fs.mkdirSync(DATA_ROOT, { recursive: true });
  fs.writeFileSync(secretsPath, JSON.stringify(secrets, null, 2) + "\n", {
    mode: 0o600,
  });
  return secrets;
}

async function ensureRuntimeExtracted(): Promise<{
  runtimeDir: string;
  nodeBin: string;
  pgDir: string;
  redisDir: string;
  clickhouseBin: string;
  oneuptimeDir: string;
}> {
  const manifestPath = path.join(BUNDLE_DIR, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Bundled runtime manifest not found at ${manifestPath}`);
  }
  const manifest = JSON.parse(
    fs.readFileSync(manifestPath, "utf8"),
  ) as BundleManifest;
  const runtimeRoot = path.join(DATA_ROOT, "runtime");
  const runtimeDir = path.join(runtimeRoot, manifest.buildId);
  const readyMarker = path.join(runtimeDir, ".extracted");

  const nodeDir = path.join(runtimeDir, "node");
  const pgDir = path.join(runtimeDir, "postgres");
  const redisDir = path.join(runtimeDir, "redis");
  const chDir = path.join(runtimeDir, "clickhouse");
  const oneuptimeDir = path.join(runtimeDir, "oneuptime");

  if (!fs.existsSync(readyMarker)) {
    state.phase = "extracting bundled services";
    pushLog("boot", `Extracting bundled runtime (${manifest.buildId})...`);
    for (const d of [pgDir, redisDir, chDir, oneuptimeDir]) {
      fs.rmSync(d, { recursive: true, force: true });
      fs.mkdirSync(d, { recursive: true });
    }
    fs.mkdirSync(nodeDir, { recursive: true });

    const archivesDir = path.join(BUNDLE_DIR, "archives");
    const tasks: Array<Promise<unknown>> = [
      runCommand("tar", [
        "-xJf",
        path.join(archivesDir, "postgres-linux-x64.tar.xz"),
        "-C",
        pgDir,
      ]),
      runCommand("tar", [
        "-xzf",
        path.join(archivesDir, "redis-linux-x64.tar.gz"),
        "-C",
        redisDir,
      ]),
      runCommand("tar", [
        "-xzf",
        path.join(archivesDir, "clickhouse-linux-x64.tar.gz"),
        "-C",
        chDir,
      ]),
      runCommand("tar", [
        "-xzf",
        path.join(archivesDir, "oneuptime-linux-x64.tar.gz"),
        "-C",
        oneuptimeDir,
      ]),
    ];
    if (!fs.existsSync(path.join(nodeDir, "bin", "node"))) {
      tasks.push(
        runCommand("tar", [
          "-xzf",
          path.join(archivesDir, "node-linux-x64.tar.gz"),
          "-C",
          nodeDir,
        ]),
      );
    }
    await Promise.all(tasks);

    fs.writeFileSync(readyMarker, new Date().toISOString() + "\n");

    for (const entry of fs.readdirSync(runtimeRoot)) {
      if (entry !== manifest.buildId) {
        fs.rmSync(path.join(runtimeRoot, entry), { recursive: true, force: true });
      }
    }
    pushLog("boot", "Bundled runtime extracted.");
  } else {
    pushLog("boot", `Using extracted runtime (${manifest.buildId}).`);
  }

  const chCandidates = [path.join(chDir, "usr", "bin", "clickhouse")];
  for (const entry of fs.readdirSync(chDir)) {
    chCandidates.push(path.join(chDir, entry, "usr", "bin", "clickhouse"));
  }
  const clickhouseBin = chCandidates.find((p) => fs.existsSync(p));
  if (!clickhouseBin) {
    throw new Error(`ClickHouse binary not found in ${chDir}`);
  }

  const nodeBin = path.join(nodeDir, "bin", "node");
  fs.chmodSync(nodeBin, 0o755);
  fs.chmodSync(clickhouseBin, 0o755);

  return {
    runtimeDir,
    nodeBin,
    pgDir,
    redisDir,
    clickhouseBin,
    oneuptimeDir,
  };
}

// Allocate 10 free loopback TCP ports via an unpatched child Node process
// (server.ts itself runs under acde-listen.js which turns listen() into unix sockets).
async function allocateFreePorts(nodeBin: string): Promise<Ports> {
  const script = `
const net = require("node:net");
function getPort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      resolve({ server: s, port: addr.port });
    });
  });
}
(async () => {
  const held = [];
  for (let i = 0; i < 10; i++) held.push(await getPort());
  const ports = held.map(h => h.port);
  await Promise.all(held.map(h => new Promise(r => h.server.close(r))));
  process.stdout.write(JSON.stringify(ports));
})();
`;
  const { stdout } = await runCommand(nodeBin, ["-e", script]);
  const [pg, redis, chHttp, chNative, chKeeper, chRaft, chInterserver, app, probe, testEndpoint] =
    JSON.parse(stdout) as number[];
  return { pg, redis, chHttp, chNative, chKeeper, chRaft, chInterserver, app, probe, testEndpoint };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function waitForUnixSocket(socketPath: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      if (shuttingDown) {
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

async function waitForHttpOk(
  url: string,
  timeoutMs: number,
  checkAlive?: () => void,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (shuttingDown) throw new Error("Shutting down");
    checkAlive?.();
    try {
      const ok = await new Promise<boolean>((resolve) => {
        const req = http.get(url, { timeout: 2500 }, (res) => {
          res.resume();
          resolve(res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300);
        });
        req.on("error", () => resolve(false));
        req.on("timeout", () => {
          req.destroy();
          resolve(false);
        });
      });
      if (ok) return;
    } catch {
      // retry
    }
    await sleep(400);
  }
  throw new Error(`Timed out waiting for HTTP 2xx at ${url}`);
}

// Built-in controllable local HTTP test endpoint (binds 127.0.0.1 only)
// Allows users to test HTTP monitors and trigger simulated HTTP 500/503/latency failures inside the app.
async function startTestEndpoint(nodeBin: string, port: number): Promise<void> {
  const script = `
const http = require("node:http");
const cfg = { statusCode: 200, delayMs: 0, hits: 0, lastHitAt: null };
const server = http.createServer((req, res) => {
  if (req.url === "/__control" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      url: "http://127.0.0.1:${port}/health",
      statusCode: cfg.statusCode,
      delayMs: cfg.delayMs,
      hits: cfg.hits,
      lastHitAt: cfg.lastHitAt,
    }));
    return;
  }
  if (req.url === "/__control" && req.method === "POST") {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      try {
        const patch = JSON.parse(body || "{}");
        if (typeof patch.statusCode === "number" && patch.statusCode >= 100 && patch.statusCode <= 599) {
          cfg.statusCode = Math.floor(patch.statusCode);
        }
        if (typeof patch.delayMs === "number" && patch.delayMs >= 0 && patch.delayMs <= 30000) {
          cfg.delayMs = Math.floor(patch.delayMs);
        }
        if (patch.resetHits) {
          cfg.hits = 0;
          cfg.lastHitAt = null;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          url: "http://127.0.0.1:${port}/health",
          statusCode: cfg.statusCode,
          delayMs: cfg.delayMs,
          hits: cfg.hits,
          lastHitAt: cfg.lastHitAt,
        }));
      } catch (e) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }
  cfg.hits++;
  cfg.lastHitAt = new Date().toISOString();
  const respond = () => {
    res.writeHead(cfg.statusCode, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: cfg.statusCode >= 200 && cfg.statusCode < 400,
      statusCode: cfg.statusCode,
      hits: cfg.hits,
      timestamp: cfg.lastHitAt,
    }));
  };
  if (cfg.delayMs > 0) {
    setTimeout(respond, cfg.delayMs);
  } else {
    respond();
  }
});
server.listen(${port}, "127.0.0.1", () => {
  process.stdout.write("READY\\n");
});
`;
  const child = spawn(nodeBin, ["-e", script], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.set("testEndpoint", child);
  await waitForHttpOk(`http://127.0.0.1:${port}/__control`, 10_000);
  testEndpointPort = port;
  pushLog("test-endpoint", `Built-in HTTP test endpoint ready at http://127.0.0.1:${port}/health`);
}

async function startPostgres(
  pgDir: string,
  nodeBin: string,
  oneuptimeDir: string,
  pgSockDir: string,
  port: number,
  secrets: Secrets,
  logsDir: string,
): Promise<void> {
  state.services.postgres = "starting";
  const pgData = path.join(DATA_ROOT, "data", "postgres");
  fs.mkdirSync(pgSockDir, { recursive: true, mode: 0o700 });

  const pgEnv: NodeJS.ProcessEnv = {
    ...process.env,
    LD_LIBRARY_PATH: `${path.join(pgDir, "lib")}${process.env.LD_LIBRARY_PATH ? `:${process.env.LD_LIBRARY_PATH}` : ""}`,
    PGPASSWORD: secrets.pgPassword,
    LC_ALL: "C",
  };

  if (!fs.existsSync(path.join(pgData, "PG_VERSION"))) {
    pushLog("postgres", "Initializing PostgreSQL data directory...");
    fs.mkdirSync(pgData, { recursive: true, mode: 0o700 });
    const pwFile = path.join(pgSockDir, "pgpass");
    fs.writeFileSync(pwFile, secrets.pgPassword + "\n", { mode: 0o600 });
    try {
      await runCommand(
        path.join(pgDir, "bin", "initdb"),
        [
          "-D",
          pgData,
          "-U",
          "postgres",
          "--encoding=UTF8",
          "--locale=C",
          "--auth=scram-sha-256",
          `--pwfile=${pwFile}`,
        ],
        { env: pgEnv },
      );
    } finally {
      fs.rmSync(pwFile, { force: true });
    }
  } else {
    const stalePid = path.join(pgData, "postmaster.pid");
    if (fs.existsSync(stalePid)) {
      try {
        const pidStr = fs.readFileSync(stalePid, "utf8").split("\n")[0]?.trim();
        const pid = Number(pidStr);
        if (pid > 0) {
          try {
            process.kill(pid, 0);
          } catch {
            fs.rmSync(stalePid, { force: true });
          }
        }
      } catch {
        // ignore
      }
    }
  }

  // AF_UNIX only: listen_addresses='' (no TCP port opened), socket file .s.PGSQL.<port> in pgSockDir
  const child = spawn(
    path.join(pgDir, "bin", "postgres"),
    [
      "-D",
      pgData,
      "-h",
      "",
      "-p",
      String(port),
      "-k",
      pgSockDir,
      "-c",
      "listen_addresses=",
      "-c",
      "shared_buffers=128MB",
      "-c",
      "max_connections=100",
      "-c",
      "logging_collector=off",
    ],
    { env: pgEnv, stdio: ["ignore", "pipe", "pipe"] },
  );
  children.set("postgres", child);
  attachLogs("postgres", child, path.join(logsDir, "postgres.log"));

  let exitedEarly: number | null = null;
  child.on("exit", (code) => {
    exitedEarly = code ?? 1;
    if (!shuttingDown) {
      state.services.postgres = "error";
    }
  });

  const pgSockFile = path.join(pgSockDir, `.s.PGSQL.${port}`);
  await waitForUnixSocket(pgSockFile, 30_000);
  if (exitedEarly !== null) {
    throw new Error(`PostgreSQL exited prematurely with code ${exitedEarly}`);
  }

  // Ensure database "oneuptimedb" exists over AF_UNIX (retry while Postgres completes WAL recovery)
  const ensureDbScript = `
const { Client } = require(${JSON.stringify(path.join(oneuptimeDir, "packages", "Common", "node_modules", "pg"))});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const deadline = Date.now() + 30000;
  let lastErr;
  while (Date.now() < deadline) {
    const c = new Client({
      host: ${JSON.stringify(pgSockDir)},
      port: ${port},
      user: "postgres",
      password: process.env.PGPASSWORD,
      database: "postgres",
    });
    try {
      await c.connect();
      const r = await c.query("SELECT 1 FROM pg_database WHERE datname = 'oneuptimedb'");
      if (r.rowCount === 0) {
        await c.query("CREATE DATABASE oneuptimedb");
      }
      await c.end();
      return;
    } catch (err) {
      lastErr = err;
      try { await c.end(); } catch {}
      await sleep(300);
    }
  }
  throw lastErr || new Error("Timed out connecting to PostgreSQL");
})();
`;
  await runCommand(nodeBin, ["-e", ensureDbScript], { env: pgEnv });

  state.ipc.postgresSocketDir = pgSockDir;
  state.services.postgres = "ready";
  pushLog("postgres", `Ready via AF_UNIX socket ${pgSockFile}`);
}

async function startRedis(
  redisDir: string,
  sockDir: string,
  secrets: Secrets,
  logsDir: string,
): Promise<void> {
  state.services.redis = "starting";
  const redisData = path.join(DATA_ROOT, "data", "redis");
  fs.mkdirSync(redisData, { recursive: true });
  const redisSock = path.join(sockDir, "redis.sock");
  fs.rmSync(redisSock, { force: true });

  // AF_UNIX only: --port 0 disables TCP completely, filename "redis.sock" (10 bytes <= 30 bytes)
  const child = spawn(
    path.join(redisDir, "bin", "redis-server"),
    [
      "--port",
      "0",
      "--unixsocket",
      redisSock,
      "--unixsocketperm",
      "700",
      "--requirepass",
      secrets.redisPassword,
      "--dir",
      redisData,
      "--appendonly",
      "yes",
      "--save",
      "",
      "--daemonize",
      "no",
      "--loglevel",
      "notice",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  children.set("redis", child);
  attachLogs("redis", child, path.join(logsDir, "redis.log"));

  child.on("exit", () => {
    if (!shuttingDown) {
      state.services.redis = "error";
    }
  });

  await waitForUnixSocket(redisSock, 15_000);
  const redisDeadline = Date.now() + 20_000;
  while (Date.now() < redisDeadline) {
    try {
      const ping = await runCommand(path.join(redisDir, "bin", "redis-cli"), [
        "-s",
        redisSock,
        "-a",
        secrets.redisPassword,
        "--no-auth-warning",
        "PING",
      ]);
      if (ping.stdout.trim() === "PONG") break;
    } catch {
      // Redis may still be loading AOF
    }
    await sleep(250);
  }
  state.ipc.redisSocketPath = redisSock;
  state.services.redis = "ready";
  pushLog("redis", `Ready via AF_UNIX socket ${redisSock}`);
}

async function startClickHouse(
  clickhouseBin: string,
  httpPort: number,
  nativePort: number,
  keeperPort: number,
  raftPort: number,
  interserverPort: number,
  secrets: Secrets,
  logsDir: string,
): Promise<void> {
  state.services.clickhouse = "starting";
  const chData = path.join(DATA_ROOT, "data", "clickhouse");
  const chTmp = path.join(chData, "tmp");
  const chUserFiles = path.join(chData, "user_files");
  const chFormatSchemas = path.join(chData, "format_schemas");
  const chAccess = path.join(chData, "access");
  const chLogDir = path.join(chData, "log");
  const chCoordLog = path.join(chData, "coordination", "log");
  const chCoordSnap = path.join(chData, "coordination", "snapshots");
  for (const d of [
    chData,
    chTmp,
    chUserFiles,
    chFormatSchemas,
    chAccess,
    chLogDir,
    chCoordLog,
    chCoordSnap,
  ]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const usersXmlPath = path.join(chData, "users.xml");
  const configXmlPath = path.join(chData, "config.xml");

  const usersXml = `<?xml version="1.0"?>
<clickhouse>
  <profiles>
    <default>
      <max_memory_usage>2147483648</max_memory_usage>
      <load_balancing>random</load_balancing>
      <async_insert_busy_timeout_ms>1000</async_insert_busy_timeout_ms>
    </default>
  </profiles>
  <users>
    <default>
      <password>${secrets.chPassword}</password>
      <networks>
        <ip>127.0.0.1</ip>
        <ip>::1</ip>
      </networks>
      <profile>default</profile>
      <quota>default</quota>
      <access_management>1</access_management>
    </default>
  </users>
  <quotas>
    <default>
      <interval>
        <duration>3600</duration>
        <queries>0</queries>
        <errors>0</errors>
        <result_rows>0</result_rows>
        <read_rows>0</read_rows>
        <execution_time>0</execution_time>
      </interval>
    </default>
  </quotas>
</clickhouse>
`;

  // ClickHouse binds strictly to 127.0.0.1 on dynamic free ports
  const configXml = `<?xml version="1.0"?>
<clickhouse>
  <logger>
    <level>warning</level>
    <console>1</console>
    <log>${path.join(chLogDir, "clickhouse-server.log")}</log>
    <errorlog>${path.join(chLogDir, "clickhouse-server.err.log")}</errorlog>
    <size>20M</size>
    <count>2</count>
  </logger>
  <http_port>${httpPort}</http_port>
  <tcp_port>${nativePort}</tcp_port>
  <interserver_http_host>127.0.0.1</interserver_http_host>
  <interserver_http_port>${interserverPort}</interserver_http_port>
  <listen_host>127.0.0.1</listen_host>
  <max_connections>128</max_connections>
  <keep_alive_timeout>10</keep_alive_timeout>
  <max_concurrent_queries>200</max_concurrent_queries>
  <max_server_memory_usage_to_ram_ratio>0.4</max_server_memory_usage_to_ram_ratio>
  <mark_cache_size>67108864</mark_cache_size>
  <uncompressed_cache_size>0</uncompressed_cache_size>
  <path>${chData}/</path>
  <tmp_path>${chTmp}/</tmp_path>
  <user_files_path>${chUserFiles}/</user_files_path>
  <format_schema_path>${chFormatSchemas}/</format_schema_path>
  <users_config>${usersXmlPath}</users_config>
  <default_profile>default</default_profile>
  <default_database>default</default_database>
  <timezone>UTC</timezone>
  <mlock_executable>false</mlock_executable>
  <keeper_server>
    <tcp_port>${keeperPort}</tcp_port>
    <listen_host>127.0.0.1</listen_host>
    <server_id>1</server_id>
    <log_storage_path>${chCoordLog}</log_storage_path>
    <snapshot_storage_path>${chCoordSnap}</snapshot_storage_path>
    <coordination_settings>
      <operation_timeout_ms>10000</operation_timeout_ms>
      <session_timeout_ms>30000</session_timeout_ms>
      <raft_logs_level>warning</raft_logs_level>
    </coordination_settings>
    <raft_configuration>
      <server>
        <id>1</id>
        <hostname>127.0.0.1</hostname>
        <port>${raftPort}</port>
      </server>
    </raft_configuration>
  </keeper_server>
  <zookeeper>
    <node>
      <host>127.0.0.1</host>
      <port>${keeperPort}</port>
    </node>
  </zookeeper>
  <distributed_ddl>
    <path>/clickhouse/task_queue/ddl</path>
  </distributed_ddl>
  <macros>
    <shard>01</shard>
    <replica>replica-1</replica>
    <cluster>oneuptime</cluster>
  </macros>
  <remote_servers>
    <oneuptime>
      <shard>
        <internal_replication>true</internal_replication>
        <replica>
          <host>127.0.0.1</host>
          <port>${nativePort}</port>
          <user>default</user>
          <password>${secrets.chPassword}</password>
        </replica>
      </shard>
    </oneuptime>
  </remote_servers>
  <user_directories>
    <users_xml>
      <path>${usersXmlPath}</path>
    </users_xml>
    <local_directory>
      <path>${chAccess}/</path>
    </local_directory>
  </user_directories>
  <query_log remove="1" />
  <trace_log remove="1" />
  <text_log remove="1" />
  <part_log remove="1" />
  <metric_log remove="1" />
  <asynchronous_metric_log remove="1" />
  <asynchronous_insert_log remove="1" />
  <error_log remove="1" />
  <processors_profile_log remove="1" />
  <query_views_log remove="1" />
  <query_thread_log remove="1" />
  <query_metric_log remove="1" />
  <opentelemetry_span_log remove="1" />
</clickhouse>
`;

  fs.writeFileSync(usersXmlPath, usersXml, { mode: 0o600 });
  fs.writeFileSync(configXmlPath, configXml, { mode: 0o600 });

  const child = spawn(
    clickhouseBin,
    ["server", `--config-file=${configXmlPath}`],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  children.set("clickhouse", child);
  attachLogs("clickhouse", child, path.join(logsDir, "clickhouse.log"));

  let exitedEarly: number | null = null;
  child.on("exit", (code) => {
    exitedEarly = code ?? 1;
    if (!shuttingDown) {
      state.services.clickhouse = "error";
    }
  });

  await waitForHttpOk(`http://127.0.0.1:${httpPort}/ping`, 45_000, () => {
    if (exitedEarly !== null) {
      throw new Error(`ClickHouse exited prematurely with code ${exitedEarly}`);
    }
  });

  await new Promise<void>((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: httpPort,
        path: "/?query=" + encodeURIComponent("CREATE DATABASE IF NOT EXISTS oneuptime"),
        method: "POST",
        headers: {
          "X-ClickHouse-User": "default",
          "X-ClickHouse-Key": secrets.chPassword,
        },
      },
      (res) => {
        let body = "";
        res.on("data", (d) => (body += d.toString("utf8")));
        res.on("end", () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve();
          } else {
            reject(
              new Error(`ClickHouse CREATE DATABASE failed (${res.statusCode}): ${body}`),
            );
          }
        });
      },
    );
    req.on("error", reject);
    req.end();
  });

  state.services.clickhouse = "ready";
  pushLog("clickhouse", `Ready on 127.0.0.1:${httpPort}`);
}

async function startOneUptimeApp(
  nodeBin: string,
  oneuptimeDir: string,
  ports: Ports,
  ipc: IpcEndpoints,
  secrets: Secrets,
  logsDir: string,
): Promise<void> {
  state.services.app = "starting";
  const appDir = path.join(oneuptimeDir, "packages", "App");

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: "production",
    PRODUCTION: "true",
    ENVIRONMENT: "production",
    ONEUPTIME_EDITION: "community",
    IS_ENTERPRISE_EDITION: "false",
    BILLING_ENABLED: "false",
    APP_ROLE: "all",
    ENABLED_FEATURES: "identity,notification,base-api,frontend,workers,telemetry",
    BIND_HOST: "127.0.0.1",
    APP_PORT: String(ports.app),
    PORT: String(ports.app),
    HOST: PUBLIC_HOST,
    HTTP_PROTOCOL: "http",
    SERVER_APP_HOSTNAME: "127.0.0.1",
    DATABASE_HOST: "127.0.0.1",
    DATABASE_UNIX_SOCKET_DIR: ipc.postgresSocketDir || "",
    DATABASE_PORT: String(ports.pg),
    DATABASE_USERNAME: "postgres",
    DATABASE_PASSWORD: secrets.pgPassword,
    DATABASE_NAME: "oneuptimedb",
    VALKEY_HOST: "127.0.0.1",
    VALKEY_PORT: String(ports.redis),
    VALKEY_PASSWORD: secrets.redisPassword,
    VALKEY_DB: "0",
    REDIS_HOST: "127.0.0.1",
    REDIS_PORT: String(ports.redis),
    REDIS_UNIX_SOCKET: ipc.redisSocketPath || "",
    REDIS_PASSWORD: secrets.redisPassword,
    REDIS_DB: "0",
    CLICKHOUSE_HOST: "127.0.0.1",
    CLICKHOUSE_PORT: String(ports.chHttp),
    CLICKHOUSE_USER: "default",
    CLICKHOUSE_PASSWORD: secrets.chPassword,
    CLICKHOUSE_DATABASE: "oneuptime",
    CLICKHOUSE_IS_HOST_HTTPS: "false",
    ONEUPTIME_SECRET: secrets.oneuptimeSecret,
    ENCRYPTION_SECRET: secrets.encryptionSecret,
    REGISTER_PROBE_KEY: secrets.registerProbeKey,
    RUN_DATABASE_MIGRATIONS_ON_BOOT: "true",
    DISABLE_TELEMETRY: "true",
    DISABLE_TELEMETRY_INGESTION: "false",
    DISABLE_UPDATE_CHECK: "true",
    DISABLE_GRPC_SERVER: "true",
    MQTT_INGEST_ENABLED: "false",
    CAPTCHA_ENABLED: "false",
    ALLOW_PRIVATE_NETWORK_WEBHOOKS: "true",
    DATA_SOURCE_BLOCK_PRIVATE_ADDRESSES: "false",
    LOG_LEVEL: "INFO",
    NODE_OPTIONS: "--max-old-space-size=1536",
  };

  const child = spawn(
    nodeBin,
    [
      "--no-node-snapshot",
      "--require",
      "Common/Server/Utils/TsNode/PrecompiledSourceMaps.js",
      "Index.js",
    ],
    { cwd: appDir, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  children.set("app", child);
  attachLogs("app", child, path.join(logsDir, "app.log"));

  let exitedEarly: number | null = null;
  child.on("exit", (code) => {
    exitedEarly = code ?? 1;
    if (!shuttingDown) {
      state.services.app = "error";
    }
  });

  await waitForHttpOk(`http://127.0.0.1:${ports.app}/status/ready`, 240_000, () => {
    if (exitedEarly !== null) {
      throw new Error(`OneUptime App exited prematurely with code ${exitedEarly}`);
    }
  });

  appTargetPort = ports.app;
  state.services.app = "ready";
  pushLog("app", `Ready on 127.0.0.1:${ports.app}`);
}

async function startOneUptimeProbe(
  nodeBin: string,
  oneuptimeDir: string,
  ports: Ports,
  secrets: Secrets,
  logsDir: string,
): Promise<void> {
  state.services.probe = "starting";
  const probeDir = path.join(oneuptimeDir, "packages", "Probe");

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: "production",
    PRODUCTION: "true",
    BIND_HOST: "127.0.0.1",
    PORT: String(ports.probe),
    ONEUPTIME_URL: `http://127.0.0.1:${ports.app}`,
    PROBE_NAME: "Local Probe",
    PROBE_DESCRIPTION: "Built-in OneUptime HTTP Monitoring Probe",
    PROBE_KEY: secrets.probeKey,
    REGISTER_PROBE_KEY: secrets.registerProbeKey,
    PROBE_CORE_MONITORS_ONLY: "true",
    PROBE_MONITORING_WORKERS: "2",
    PROBE_MONITOR_FETCH_LIMIT: "20",
    PROBE_ALLOW_PRIVATE_NETWORK_MONITORS: "true",
    PROBE_ALLOW_LOOPBACK_MONITORS: "true",
    PROBE_SYSLOG_RECEIVER_ENABLED: "false",
    PROBE_NETFLOW_RECEIVER_ENABLED: "false",
    PROBE_SNMP_TRAP_RECEIVER_ENABLED: "false",
    PROBE_PACKET_CAPTURE_ENABLED: "false",
    BILLING_ENABLED: "false",
    DISABLE_TELEMETRY: "true",
    LOG_LEVEL: "INFO",
    NODE_OPTIONS: "--max-old-space-size=512",
  };

  const child = spawn(
    nodeBin,
    [
      "--no-node-snapshot",
      "--require",
      "Common/Server/Utils/TsNode/PrecompiledSourceMaps.js",
      "Index.js",
    ],
    { cwd: probeDir, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  children.set("probe", child);
  attachLogs("probe", child, path.join(logsDir, "probe.log"));

  let exitedEarly: number | null = null;
  child.on("exit", (code) => {
    exitedEarly = code ?? 1;
    if (!shuttingDown) {
      state.services.probe = "error";
    }
  });

  await waitForHttpOk(`http://127.0.0.1:${ports.probe}/status/ready`, 60_000, () => {
    if (exitedEarly !== null) {
      throw new Error(`OneUptime Probe exited prematurely with code ${exitedEarly}`);
    }
  });

  state.services.probe = "ready";
  pushLog("probe", `Ready on 127.0.0.1:${ports.probe}`);
}

function rewritePathForApp(rawUrl: string): string {
  const qIdx = rawUrl.indexOf("?");
  const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
  const query = qIdx === -1 ? "" : rawUrl.slice(qIdx);

  let rewritten = pathname;
  if (pathname.startsWith("/status-page-api/")) {
    rewritten = "/api/status-page/" + pathname.slice("/status-page-api/".length);
  } else if (pathname.startsWith("/status-page-sso-api/")) {
    rewritten = "/api/identity/status-page-sso/" + pathname.slice("/status-page-sso-api/".length);
  } else if (pathname.startsWith("/status-page-oidc-api/")) {
    rewritten = "/api/identity/status-page-oidc/" + pathname.slice("/status-page-oidc-api/".length);
  } else if (pathname.startsWith("/status-page-identity-api/")) {
    rewritten = "/api/identity/status-page/" + pathname.slice("/status-page-identity-api/".length);
  } else if (pathname.startsWith("/public-dashboard-api/")) {
    rewritten = "/api/dashboard/" + pathname.slice("/public-dashboard-api/".length);
  } else if (pathname === "/identity" || pathname.startsWith("/identity/")) {
    rewritten = "/api/identity" + pathname.slice("/identity".length);
  } else if (pathname === "/notification" || pathname.startsWith("/notification/")) {
    rewritten = "/api/notification" + pathname.slice("/notification".length);
  } else if (
    (pathname === "/file" || pathname.startsWith("/file/")) &&
    !pathname.startsWith("/files/")
  ) {
    rewritten = "/api/file" + pathname.slice("/file".length);
  } else if (pathname === "/workers" || pathname.startsWith("/workers/")) {
    rewritten = "/api/workers" + pathname.slice("/workers".length);
  } else if (pathname === "/heartbeat" || pathname.startsWith("/heartbeat/")) {
    rewritten = "/incoming-request" + pathname.slice("/heartbeat".length);
  } else if (pathname.startsWith("/l/")) {
    rewritten = "/api/short-link/redirect-to-shortlink/" + pathname.slice("/l/".length);
  }

  return rewritten + query;
}

function readRequestBody(req: http.IncomingMessage, maxBytes = 1024 * 1024): Promise<string> {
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

function getDirSizeBytes(dir: string): number {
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
    // ignore transient files
  }
  return total;
}

interface JsonApiResponse {
  status: number;
  json: Record<string, unknown> | Array<Record<string, unknown>> | null;
  text: string;
}

interface ReportMonitorItem {
  _id?: string;
  name?: string;
  monitorType?: string;
  currentMonitorStatus?: { name?: string; isOperationalState?: boolean };
}

interface ReportIncidentItem {
  _id?: string;
  title?: string;
  createdAt?: string;
  currentIncidentState?: { name?: string; isResolvedState?: boolean };
}

interface ReportStatusPageItem {
  _id?: string;
  name?: string;
  isPublicStatusPage?: boolean;
}

interface ReportProjectEntry {
  id: string;
  name: string;
  monitors: ReportMonitorItem[];
  incidents: ReportIncidentItem[];
  statusPages: ReportStatusPageItem[];
}

function internalAppRequest(
  method: string,
  reqPath: string,
  body: unknown | null,
  headers: Record<string, string>,
): Promise<JsonApiResponse> {
  return new Promise((resolve, reject) => {
    if (!appTargetPort) {
      reject(new Error("OneUptime App is not ready"));
      return;
    }
    const payload = body !== null ? JSON.stringify(body) : null;
    const reqHeaders: Record<string, string | number> = {
      Host: PUBLIC_HOST,
      Accept: "application/json",
      ...headers,
    };
    if (payload !== null) {
      reqHeaders["Content-Type"] = "application/json";
      reqHeaders["Content-Length"] = Buffer.byteLength(payload);
    }
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: appTargetPort,
        path: reqPath,
        method,
        headers: reqHeaders,
      },
      (res) => {
        let data = "";
        res.on("data", (d) => (data += d.toString("utf8")));
        res.on("end", () => {
          let json: JsonApiResponse["json"] = null;
          try {
            json = JSON.parse(data) as JsonApiResponse["json"];
          } catch {}
          resolve({ status: res.statusCode || 500, json, text: data });
        });
      },
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function handleQuickProbe(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const started = Date.now();
  try {
    const body = JSON.parse((await readRequestBody(req)) || "{}") as {
      url?: string;
      method?: string;
    };
    const rawUrl = (body.url || "").trim();
    const method = (body.method || "GET").toUpperCase();
    if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "URL must start with http:// or https://", durationMs: 0 }));
      return;
    }
    const parsed = new URL(rawUrl);
    const client = parsed.protocol === "https:" ? https : http;
    const result = await new Promise<{
      statusCode: number;
      statusText: string;
      headers: http.IncomingHttpHeaders;
      bodyPreview: string;
    }>((resolve, reject) => {
      const probeReq = client.request(
        parsed,
        { method, timeout: 10_000 },
        (probeRes) => {
          const chunks: Buffer[] = [];
          let size = 0;
          probeRes.on("data", (c: Buffer) => {
            if (size < 4096) {
              chunks.push(c.subarray(0, 4096 - size));
              size += c.length;
            }
          });
          probeRes.on("end", () => {
            resolve({
              statusCode: probeRes.statusCode || 0,
              statusText: probeRes.statusMessage || "",
              headers: probeRes.headers,
              bodyPreview: Buffer.concat(chunks).toString("utf8"),
            });
          });
        },
      );
      probeReq.on("timeout", () => {
        probeReq.destroy(new Error("Request timed out after 10s"));
      });
      probeReq.on("error", reject);
      probeReq.end();
    });

    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ...result, durationMs: Date.now() - started }));
  } catch (err) {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(
      JSON.stringify({
        error: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - started,
      }),
    );
  }
}

async function handleExportReport(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  try {
    const cookie = req.headers.cookie || "";
    if (!cookie) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Please sign in first to export project monitor & incident reports." }));
      return;
    }
    const projRes = await internalAppRequest(
      "POST",
      "/api/project/list-user-projects",
      {},
      { Cookie: cookie },
    );
    const rawProjData =
      projRes.json && !Array.isArray(projRes.json) ? projRes.json.data : projRes.json;
    const reqUrlObj = new URL(req.url || "/__acde/export-report", `http://${PUBLIC_HOST}`);
    const filterProjectId = reqUrlObj.searchParams.get("projectId")?.trim() || "";
    const allProjects: Array<{ _id: string; name?: string }> = Array.isArray(rawProjData)
      ? (rawProjData as Array<{ _id: string; name?: string }>)
      : [];
    const projects = filterProjectId
      ? allProjects.filter((p) => p._id === filterProjectId)
      : allProjects;

    const reportProjects: ReportProjectEntry[] = [];
    let totalMonitors = 0;
    let totalIncidents = 0;
    let totalStatusPages = 0;
    const mdLines: string[] = [
      `# OneUptime Observability Report`,
      ``,
      `Generated: ${new Date().toISOString()}`,
      ``,
    ];

    for (const proj of projects) {
      const pHeaders = { Cookie: cookie, projectid: proj._id };
      const [monRes, incRes, spRes] = await Promise.all([
        internalAppRequest(
          "POST",
          "/api/monitor/get-list?limit=100&skip=0",
          {
            query: {},
            select: {
              _id: true,
              name: true,
              monitorType: true,
              currentMonitorStatus: { name: true, isOperationalState: true },
            },
          },
          pHeaders,
        ),
        internalAppRequest(
          "POST",
          "/api/incident/get-list?limit=50&skip=0",
          {
            query: {},
            select: {
              _id: true,
              title: true,
              createdAt: true,
              currentIncidentState: { name: true, isResolvedState: true },
            },
          },
          pHeaders,
        ),
        internalAppRequest(
          "POST",
          "/api/status-page/get-list?limit=50&skip=0",
          {
            query: {},
            select: { _id: true, name: true, isPublicStatusPage: true },
          },
          pHeaders,
        ),
      ]);

      const extractList = <T>(r: JsonApiResponse): T[] => {
        if (r.json && !Array.isArray(r.json) && Array.isArray(r.json.data)) {
          return r.json.data as T[];
        }
        return [];
      };
      const monitors = extractList<ReportMonitorItem>(monRes);
      const incidents = extractList<ReportIncidentItem>(incRes);
      const statusPages = extractList<ReportStatusPageItem>(spRes);
      totalMonitors += monitors.length;
      totalIncidents += incidents.length;
      totalStatusPages += statusPages.length;

      reportProjects.push({
        id: proj._id,
        name: proj.name || proj._id,
        monitors,
        incidents,
        statusPages,
      });

      mdLines.push(`## Project: ${proj.name || proj._id}`);
      mdLines.push(``);
      mdLines.push(`### Monitors (${monitors.length})`);
      if (monitors.length === 0) {
        mdLines.push(`- (none)`);
      } else {
        for (const m of monitors) {
          mdLines.push(
            `- **${m.name}** (${m.monitorType || "Monitor"}) — Status: \`${m.currentMonitorStatus?.name || "Unknown"}\``,
          );
        }
      }
      mdLines.push(``);
      mdLines.push(`### Incidents (${incidents.length})`);
      if (incidents.length === 0) {
        mdLines.push(`- (none)`);
      } else {
        for (const inc of incidents) {
          mdLines.push(
            `- **${inc.title}** — State: \`${inc.currentIncidentState?.name || "Unknown"}\``,
          );
        }
      }
      mdLines.push(``);
      mdLines.push(`### Status Pages (${statusPages.length})`);
      if (statusPages.length === 0) {
        mdLines.push(`- (none)`);
      } else {
        for (const sp of statusPages) {
          mdLines.push(`- **${sp.name}** — Path: \`/status-page/${sp._id}\``);
        }
      }
      mdLines.push(``);
    }

    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(
      JSON.stringify({
        generatedAt: new Date().toISOString(),
        summary: {
          projects: projects.length,
          monitors: totalMonitors,
          incidents: totalIncidents,
          statusPages: totalStatusPages,
        },
        projects: reportProjects,
        markdown: mdLines.join("\n"),
      }),
    );
  } catch (err) {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
  }
}

async function resolveProjectIdForCookie(
  cookie: string,
  requestedProjectId?: string,
  autoCreateIfEmpty = false,
): Promise<string> {
  if (requestedProjectId) {
    return requestedProjectId;
  }
  const projRes = await internalAppRequest(
    "POST",
    "/api/project/list-user-projects",
    {},
    { Cookie: cookie },
  );
  const raw = projRes.json && !Array.isArray(projRes.json) ? projRes.json.data : projRes.json;
  const projects = Array.isArray(raw) ? (raw as Array<{ _id?: string }>) : [];
  if (projects.length > 0 && projects[0]?._id) {
    return projects[0]._id;
  }
  if (!autoCreateIfEmpty) {
    throw new Error("No OneUptime project found for the current user. Please create a project first.");
  }
  const created = await internalAppRequest(
    "POST",
    "/api/project",
    { data: { name: "Default Project" } },
    { Cookie: cookie },
  );
  const createdId =
    created.json && !Array.isArray(created.json) && typeof created.json._id === "string"
      ? created.json._id
      : null;
  if (created.status !== 200 || !createdId) {
    throw new Error(`Failed to create default project (${created.status}): ${created.text}`);
  }
  return createdId;
}

async function handleActionCreateHttpMonitor(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  try {
    const cookie = req.headers.cookie || "";
    if (!cookie) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Please sign in to OneUptime first before creating a monitor." }));
      return;
    }
    if (!runtimeNodeBin || !runtimeOneuptimeDir) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "OneUptime runtime is not ready yet." }));
      return;
    }

    const body = JSON.parse((await readRequestBody(req)) || "{}") as {
      name?: string;
      url?: string;
      method?: string;
      projectId?: string;
      monitoringInterval?: string;
      createIncidentOnFailure?: boolean;
    };

    const name = (body.name || "").trim();
    if (!name) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Missing required field: name" }));
      return;
    }

    let targetUrl = (body.url || "").trim();
    if (!targetUrl) {
      if (!testEndpointPort) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Missing url and built-in test endpoint is not ready." }));
        return;
      }
      targetUrl = `http://127.0.0.1:${testEndpointPort}/health`;
    }
    if (!/^https?:\/\//i.test(targetUrl)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "url must start with http:// or https://" }));
      return;
    }

    const method = (body.method || "GET").toUpperCase();
    const monitoringInterval = (body.monitoringInterval || "* * * * *").trim() || "* * * * *";
    const createIncidentOnFailure = body.createIncidentOnFailure !== false;

    const projectId = await resolveProjectIdForCookie(cookie, body.projectId?.trim(), true);
    const authHeaders = { Cookie: cookie, projectid: projectId };

    const extractData = (r: JsonApiResponse): Array<Record<string, unknown>> =>
      r.json && !Array.isArray(r.json) && Array.isArray(r.json.data)
        ? (r.json.data as Array<Record<string, unknown>>)
        : [];

    const [msRes, incSevRes, alertSevRes] = await Promise.all([
      internalAppRequest(
        "POST",
        "/api/monitor-status/get-list?limit=20&skip=0",
        { query: {}, select: { name: true, isOperationalState: true, isOfflineState: true, priority: true } },
        authHeaders,
      ),
      internalAppRequest(
        "POST",
        "/api/incident-severity/get-list?limit=10&skip=0",
        { query: {}, select: { name: true, order: true } },
        authHeaders,
      ),
      internalAppRequest(
        "POST",
        "/api/alert-severity/get-list?limit=10&skip=0",
        { query: {}, select: { name: true, order: true } },
        authHeaders,
      ),
    ]);

    const statuses = extractData(msRes);
    const operational = statuses.find((s) => s.isOperationalState === true);
    const offline = statuses.find((s) => s.isOfflineState === true) || statuses.find((s) => !s.isOperationalState);
    const incSev = extractData(incSevRes)[0];
    const alertSev = extractData(alertSevRes)[0];

    if (!operational?._id || !offline?._id || !incSev?._id || !alertSev?._id) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Project monitor statuses or severities are not initialized." }));
      return;
    }

    // Build canonical MonitorSteps JSON using bundled OneUptime Common types
    const buildStepsScript = `
const path = require("node:path");
const base = process.argv[1];
const cfg = JSON.parse(process.argv[2]);
const MonitorSteps = require(path.join(base, "packages/Common/Types/Monitor/MonitorSteps")).default;
const MonitorType = require(path.join(base, "packages/Common/Types/Monitor/MonitorType")).default;
const ObjectID = require(path.join(base, "packages/Common/Types/ObjectID")).default;
const URLType = require(path.join(base, "packages/Common/Types/API/URL")).default;
const HTTPMethod = require(path.join(base, "packages/Common/Types/API/HTTPMethod")).default;
const steps = MonitorSteps.getDefaultMonitorSteps({
  defaultMonitorStatusId: new ObjectID(cfg.operationalId),
  monitorType: MonitorType.API,
  monitorName: cfg.name,
  onlineMonitorStatusId: new ObjectID(cfg.operationalId),
  offlineMonitorStatusId: new ObjectID(cfg.offlineId),
  defaultIncidentSeverityId: new ObjectID(cfg.incSevId),
  defaultAlertSeverityId: new ObjectID(cfg.alertSevId),
});
const firstStep = steps.data.monitorStepsInstanceArray[0];
firstStep.data.monitorDestination = URLType.fromString(cfg.url);
firstStep.data.requestType = HTTPMethod[cfg.method] || HTTPMethod.GET;
for (const crit of firstStep.data.monitorCriteria.data.monitorCriteriaInstanceArray) {
  if (crit.data.monitorStatusId && crit.data.monitorStatusId.toString() === cfg.offlineId) {
    crit.data.createIncidents = Boolean(cfg.createIncidentOnFailure);
  }
}
process.stdout.write(JSON.stringify(steps.toJSON()));
`;
    const { stdout: stepsJsonStr } = await runCommand(runtimeNodeBin, [
      "-e",
      buildStepsScript,
      runtimeOneuptimeDir,
      JSON.stringify({
        name,
        url: targetUrl,
        method,
        operationalId: String(operational._id),
        offlineId: String(offline._id),
        incSevId: String(incSev._id),
        alertSevId: String(alertSev._id),
        createIncidentOnFailure,
      }),
    ]);

    const monRes = await internalAppRequest(
      "POST",
      "/api/monitor",
      {
        data: {
          name,
          description: `HTTP monitor for ${targetUrl}`,
          monitorType: "API",
          monitoringInterval,
          monitorSteps: JSON.parse(stepsJsonStr),
        },
      },
      authHeaders,
    );

    const monitorId =
      monRes.json && !Array.isArray(monRes.json) && typeof monRes.json._id === "string"
        ? monRes.json._id
        : null;
    if (monRes.status !== 200 || !monitorId) {
      res.writeHead(monRes.status >= 400 ? monRes.status : 500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: `Failed to create monitor (${monRes.status}): ${monRes.text}` }));
      return;
    }

    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(
      JSON.stringify({
        projectId,
        monitorId,
        name,
        url: targetUrl,
        createIncidentOnFailure,
      }),
    );
  } catch (err) {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
  }
}

async function handleActionCreateStatusPage(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  try {
    const cookie = req.headers.cookie || "";
    if (!cookie) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Please sign in to OneUptime first before creating a status page." }));
      return;
    }

    const body = JSON.parse((await readRequestBody(req)) || "{}") as {
      name?: string;
      description?: string;
      projectId?: string;
      monitorIds?: string[];
      isPublic?: boolean;
    };

    const name = (body.name || "").trim();
    if (!name) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Missing required field: name" }));
      return;
    }

    const projectId = await resolveProjectIdForCookie(cookie, body.projectId?.trim(), true);
    const authHeaders = { Cookie: cookie, projectid: projectId };

    const spRes = await internalAppRequest(
      "POST",
      "/api/status-page",
      {
        data: {
          name,
          description: body.description || `Status page ${name}`,
          isPublicStatusPage: body.isPublic !== false,
        },
      },
      authHeaders,
    );
    const statusPageId =
      spRes.json && !Array.isArray(spRes.json) && typeof spRes.json._id === "string"
        ? spRes.json._id
        : null;
    if (spRes.status !== 200 || !statusPageId) {
      res.writeHead(spRes.status >= 400 ? spRes.status : 500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: `Failed to create status page (${spRes.status}): ${spRes.text}` }));
      return;
    }

    // Resolve monitors to attach: explicit monitorIds or all monitors in project
    const monListRes = await internalAppRequest(
      "POST",
      "/api/monitor/get-list?limit=100&skip=0",
      { query: {}, select: { _id: true, name: true } },
      authHeaders,
    );
    const allMonitors =
      monListRes.json && !Array.isArray(monListRes.json) && Array.isArray(monListRes.json.data)
        ? (monListRes.json.data as Array<{ _id?: string; name?: string }>)
        : [];
    const targetMonitors =
      Array.isArray(body.monitorIds) && body.monitorIds.length > 0
        ? allMonitors.filter((m) => m._id && body.monitorIds!.includes(m._id))
        : allMonitors;

    let attachedMonitorCount = 0;
    for (const m of targetMonitors) {
      if (!m._id) continue;
      const attachRes = await internalAppRequest(
        "POST",
        "/api/status-page-resource",
        {
          data: {
            statusPageId: { _type: "ObjectID", value: statusPageId },
            monitorId: { _type: "ObjectID", value: m._id },
            displayName: m.name || m._id,
            showCurrentStatus: true,
            showUptimePercent: true,
          },
        },
        authHeaders,
      );
      if (attachRes.status === 200) {
        attachedMonitorCount++;
      }
    }

    const pagePath = `/status-page/${statusPageId}`;
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(
      JSON.stringify({
        projectId,
        statusPageId,
        name,
        path: pagePath,
        url: `http://${PUBLIC_HOST}${pagePath}`,
        attachedMonitorCount,
      }),
    );
  } catch (err) {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
  }
}

function renderLoadingHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Starting OneUptime...</title>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
      font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: #0f172a; color: #e2e8f0; padding: 24px;
    }
    .card {
      width: 100%; max-width: 560px; background: #1e293b; border: 1px solid #334155;
      border-radius: 14px; padding: 28px; box-shadow: 0 20px 50px rgba(0,0,0,0.35);
    }
    h1 { margin: 0 0 6px; font-size: 22px; font-weight: 600; color: #f8fafc; }
    .sub { margin: 0 0 20px; font-size: 14px; color: #94a3b8; }
    .list { list-style: none; padding: 0; margin: 0 0 18px; display: grid; gap: 10px; }
    .item {
      display: flex; align-items: center; justify-content: space-between;
      padding: 10px 14px; border-radius: 8px; background: #0f172a; border: 1px solid #334155;
      font-size: 14px;
    }
    .badge {
      font-size: 12px; font-weight: 600; padding: 2px 10px; border-radius: 999px;
      text-transform: uppercase; letter-spacing: 0.04em;
    }
    .pending { background: #334155; color: #cbd5e1; }
    .starting { background: #1d4ed8; color: #dbeafe; }
    .ready { background: #15803d; color: #dcfce7; }
    .error { background: #b91c1c; color: #fee2e2; }
    .errbox {
      display: none; margin-top: 12px; padding: 12px; border-radius: 8px;
      background: #450a0a; border: 1px solid #dc2626; color: #fecaca;
      font-family: ui-monospace, monospace; font-size: 12px; white-space: pre-wrap;
      max-height: 180px; overflow: auto;
    }
    .logs {
      margin-top: 14px; padding: 10px 12px; border-radius: 8px; background: #020617;
      border: 1px solid #1e293b; color: #94a3b8; font-family: ui-monospace, monospace;
      font-size: 11px; line-height: 1.45; max-height: 150px; overflow: auto;
      white-space: pre-wrap; word-break: break-all;
    }
  </style>
</head>
<body>
  <main class="card" aria-live="polite">
    <h1>OneUptime</h1>
    <p class="sub" id="phase">Starting local observability stack...</p>
    <ul class="list" aria-label="Bundled services startup status">
      <li class="item"><span>PostgreSQL (AF_UNIX)</span><span class="badge pending" id="s-postgres">pending</span></li>
      <li class="item"><span>Redis (AF_UNIX)</span><span class="badge pending" id="s-redis">pending</span></li>
      <li class="item"><span>ClickHouse (127.0.0.1)</span><span class="badge pending" id="s-clickhouse">pending</span></li>
      <li class="item"><span>OneUptime App &amp; Workers</span><span class="badge pending" id="s-app">pending</span></li>
      <li class="item"><span>HTTP Monitoring Probe</span><span class="badge pending" id="s-probe">pending</span></li>
    </ul>
    <div class="errbox" id="errbox" role="alert"></div>
    <div class="logs" id="logs">Waiting for services...</div>
  </main>
  <script>
    async function poll() {
      try {
        const res = await fetch('/__acde/status', { cache: 'no-store' });
        const data = await res.json();
        document.getElementById('phase').textContent = data.phase || 'Starting...';
        for (const [k, v] of Object.entries(data.services || {})) {
          const el = document.getElementById('s-' + k);
          if (el) {
            el.textContent = v;
            el.className = 'badge ' + v;
          }
        }
        if (data.error) {
          const box = document.getElementById('errbox');
          box.style.display = 'block';
          box.textContent = data.error;
        }
        if (Array.isArray(data.logs) && data.logs.length) {
          const logsEl = document.getElementById('logs');
          logsEl.textContent = data.logs.slice(-15).join('\\n');
          logsEl.scrollTop = logsEl.scrollHeight;
        }
        if (data.ready) {
          window.location.replace('/accounts');
          return;
        }
      } catch (e) {}
      setTimeout(poll, 1000);
    }
    poll();
  </script>
  <script type="module" src="/__acde/actions-bridge.mjs"></script>
</body>
</html>`;
}

function proxyHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
  const rawUrl = req.url || "/";
  if (rawUrl === "/" || rawUrl === "/index.html") {
    res.writeHead(302, { Location: "/accounts" });
    res.end();
    return;
  }

  const targetPort = appTargetPort;
  if (!targetPort) {
    res.writeHead(503, { "Content-Type": "text/plain" });
    res.end("OneUptime is starting...");
    return;
  }

  const targetPath = rewritePathForApp(rawUrl);
  const headers: http.OutgoingHttpHeaders = { ...req.headers };
  headers.host = PUBLIC_HOST;
  headers["x-forwarded-host"] = PUBLIC_HOST;
  headers["x-forwarded-proto"] = "http";
  headers["x-real-ip"] = req.socket.remoteAddress || "127.0.0.1";
  // Disable upstream compression for HTML page navigations so we can safely inject the desktop bar script
  const wantsHtml =
    req.method === "GET" &&
    typeof req.headers.accept === "string" &&
    req.headers.accept.includes("text/html");
  if (wantsHtml) {
    headers["accept-encoding"] = "identity";
  }

  const proxyReq = http.request(
    {
      hostname: "127.0.0.1",
      port: targetPort,
      path: targetPath,
      method: req.method,
      headers,
    },
    (proxyRes) => {
      const respHeaders: http.IncomingHttpHeaders = { ...proxyRes.headers };
      if (typeof respHeaders.location === "string") {
        respHeaders.location = respHeaders.location.replace(
          new RegExp(`^http://127\\.0\\.0\\.1:${targetPort}(?=/|$)`),
          `http://${PUBLIC_HOST}`,
        );
      }

      const contentType = String(respHeaders["content-type"] || "");
      const contentEncoding = String(respHeaders["content-encoding"] || "");
      const isHtmlPage =
        req.method === "GET" &&
        contentType.includes("text/html") &&
        !contentEncoding &&
        (proxyRes.statusCode === 200 || proxyRes.statusCode === 404);

      if (isHtmlPage) {
        const chunks: Buffer[] = [];
        proxyRes.on("data", (c: Buffer) => chunks.push(c));
        proxyRes.on("end", () => {
          let html = Buffer.concat(chunks).toString("utf8");
          const tag =
            '<script src="/__acde/desktop-bar.js" defer></script>' +
            '<script type="module" src="/__acde/actions-bridge.mjs"></script>';
          if (html.includes("</body>")) {
            html = html.replace("</body>", `${tag}</body>`);
          } else {
            html += tag;
          }
          const outBuf = Buffer.from(html, "utf8");
          delete respHeaders["content-length"];
          respHeaders["content-length"] = String(outBuf.length);
          res.writeHead(proxyRes.statusCode || 200, respHeaders);
          res.end(outBuf);
        });
        return;
      }

      res.writeHead(proxyRes.statusCode || 502, respHeaders);
      proxyRes.pipe(res);
    },
  );

  proxyReq.on("error", (err) => {
    pushLog("proxy", `HTTP proxy error for ${rawUrl}: ${err.message}`);
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "text/plain" });
    }
    res.end("Bad Gateway");
  });

  req.pipe(proxyReq);
}

function proxyUpgrade(
  req: http.IncomingMessage,
  socket: net.Socket,
  head: Buffer,
): void {
  const targetPort = appTargetPort;
  if (!targetPort) {
    socket.destroy();
    return;
  }
  const targetPath = rewritePathForApp(req.url || "/");
  const upstream = net.connect(targetPort, "127.0.0.1", () => {
    const rawHeaders: string[] = [];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const k = req.rawHeaders[i]!;
      const v = req.rawHeaders[i + 1]!;
      if (k.toLowerCase() === "host") {
        rawHeaders.push(`Host: ${PUBLIC_HOST}`);
      } else {
        rawHeaders.push(`${k}: ${v}`);
      }
    }
    rawHeaders.push(`X-Forwarded-Host: ${PUBLIC_HOST}`);
    rawHeaders.push("X-Forwarded-Proto: http");
    const handshake = `${req.method || "GET"} ${targetPath} HTTP/${req.httpVersion}\r\n${rawHeaders.join("\r\n")}\r\n\r\n`;
    upstream.write(handshake);
    if (head.length > 0) {
      upstream.write(head);
    }
    upstream.pipe(socket);
    socket.pipe(upstream);
  });

  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
}

async function shutdownAll(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  pushLog("boot", "Shutting down all bundled services...");
  const order: ServiceName[] = [
    "testEndpoint",
    "probe",
    "app",
    "clickhouse",
    "redis",
    "postgres",
  ];

  for (const name of order) {
    const child = children.get(name);
    if (!child || child.exitCode !== null) continue;
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
  }

  const deadline = Date.now() + 2200;
  while (Date.now() < deadline) {
    const anyAlive = [...children.values()].some((c) => c.exitCode === null);
    if (!anyAlive) break;
    await sleep(100);
  }

  for (const child of children.values()) {
    if (child.exitCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }
}

async function bootStack(): Promise<void> {
  try {
    const logsDir = path.join(DATA_ROOT, "logs");
    fs.mkdirSync(logsDir, { recursive: true });

    const secrets = loadOrCreateSecrets();
    const ipcSockDir = resolveIpcSocketDir();
    const { nodeBin, pgDir, redisDir, clickhouseBin, oneuptimeDir } =
      await ensureRuntimeExtracted();
    runtimeNodeBin = nodeBin;
    runtimeOneuptimeDir = oneuptimeDir;

    state.phase = "allocating local loopback ports";
    const ports = await allocateFreePorts(nodeBin);
    state.ports = ports;
    pushLog("boot", `IPC socket dir: ${ipcSockDir} | internal ports: ${JSON.stringify(ports)}`);

    state.phase = "starting PostgreSQL, Redis, ClickHouse, and Test Endpoint";
    await Promise.all([
      startPostgres(pgDir, nodeBin, oneuptimeDir, ipcSockDir, ports.pg, secrets, logsDir),
      startRedis(redisDir, ipcSockDir, secrets, logsDir),
      startClickHouse(
        clickhouseBin,
        ports.chHttp,
        ports.chNative,
        ports.chKeeper,
        ports.chRaft,
        ports.chInterserver,
        secrets,
        logsDir,
      ),
      startTestEndpoint(nodeBin, ports.testEndpoint),
    ]);

    state.phase = "starting OneUptime App & running migrations";
    await startOneUptimeApp(nodeBin, oneuptimeDir, ports, state.ipc, secrets, logsDir);

    state.phase = "starting HTTP Monitoring Probe";
    await startOneUptimeProbe(nodeBin, oneuptimeDir, ports, secrets, logsDir);

    state.phase = "ready";
    state.ready = true;
    pushLog("boot", "All OneUptime services are up and ready!");
  } catch (err) {
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    state.phase = "failed";
    state.error = msg;
    pushLog("boot", `Startup failed: ${msg}`);
  }
}

const server = http.createServer((req, res) => {
  const url = req.url || "/";

  if (url === "/__acde/desktop-bar.js") {
    res.writeHead(200, {
      "Content-Type": "application/javascript; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(DESKTOP_BAR_JS);
    return;
  }

  if (url === "/__acde/actions-bridge.mjs") {
    res.writeHead(200, {
      "Content-Type": "application/javascript; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(ACTIONS_BRIDGE_MJS);
    return;
  }

  if (url === "/__acde/actions/create-http-monitor" && req.method === "POST") {
    void handleActionCreateHttpMonitor(req, res);
    return;
  }

  if (url === "/__acde/actions/create-status-page" && req.method === "POST") {
    void handleActionCreateStatusPage(req, res);
    return;
  }

  if (url === "/__acde/status" || url.startsWith("/__acde/status?")) {
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(
      JSON.stringify({
        phase: state.phase,
        ready: state.ready,
        error: state.error,
        services: state.services,
        logs: state.logs.slice(-40),
      }),
    );
    return;
  }

  if (url === "/__acde/diagnostics") {
    const dataBytes = getDirSizeBytes(path.join(DATA_ROOT, "data"));
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(
      JSON.stringify({
        phase: state.phase,
        ready: state.ready,
        services: state.services,
        dataDir: DATA_ROOT,
        dataSizeMb: Number((dataBytes / 1048576).toFixed(2)),
        endpoints: {
          postgres: state.ipc.postgresSocketDir
            ? `unix://${path.join(state.ipc.postgresSocketDir, `.s.PGSQL.${state.ports?.pg || 5432}`)}`
            : null,
          redis: state.ipc.redisSocketPath ? `unix://${state.ipc.redisSocketPath}` : null,
          clickhouse: state.ports ? `http://127.0.0.1:${state.ports.chHttp}` : null,
          app: state.ports ? `http://127.0.0.1:${state.ports.app}` : null,
          probe: state.ports ? `http://127.0.0.1:${state.ports.probe}` : null,
          testEndpoint: testEndpointPort ? `http://127.0.0.1:${testEndpointPort}/health` : null,
        },
        logs: state.logs.slice(-60),
      }),
    );
    return;
  }

  if (url === "/__acde/test-endpoint") {
    if (!testEndpointPort) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Test endpoint is starting" }));
      return;
    }
    const proxy = http.request(
      {
        hostname: "127.0.0.1",
        port: testEndpointPort,
        path: "/__control",
        method: req.method,
        headers: { "Content-Type": "application/json" },
      },
      (upRes) => {
        res.writeHead(upRes.statusCode || 200, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        });
        upRes.pipe(res);
      },
    );
    proxy.on("error", (err) => {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err.message }));
    });
    req.pipe(proxy);
    return;
  }

  if (url === "/__acde/quick-probe" && req.method === "POST") {
    void handleQuickProbe(req, res);
    return;
  }

  if (
    (url === "/__acde/export-report" || url.startsWith("/__acde/export-report?")) &&
    req.method === "GET"
  ) {
    void handleExportReport(req, res);
    return;
  }

  if (!state.ready) {
    if (req.headers.accept?.includes("application/json")) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ready: false, phase: state.phase, error: state.error }));
    } else {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(renderLoadingHtml());
    }
    return;
  }

  proxyHttpRequest(req, res);
});

server.on("upgrade", (req, socket, head) => {
  proxyUpgrade(req, socket as net.Socket, head);
});

server.listen(LISTEN_PORT, "127.0.0.1", () => {
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : LISTEN_PORT;
  process.stdout.write(`ORCHESTRATOR_PORT=${actualPort}\n`);
  pushLog("boot", `OneUptime orchestrator listening on 127.0.0.1:${actualPort}`);
});

for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
  process.on(sig, () => {
    void shutdownAll().finally(() => {
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 300).unref();
    });
  });
}

void bootStack();
