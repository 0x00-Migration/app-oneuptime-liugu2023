#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const CACHE_DIR = path.join(PROJECT_ROOT, ".cache", "binaries");
const ARCHIVES_DIR = path.join(
  PROJECT_ROOT,
  "runtime-bundle",
  "_oneuptime_bundle",
  "archives",
);

const VERSIONS = {
  node: "24.14.0",
  postgres: "16.4.0",
  redis: "7.4.2",
  clickhouse: "26.3.77.6-lts",
  clickhouseFileVersion: "26.3.77.6",
};

const URLS = {
  node: [
    `https://nodejs.org/dist/v${VERSIONS.node}/node-v${VERSIONS.node}-linux-x64.tar.xz`,
  ],
  // GitHub Releases first (fast & never rate-limited on GitHub Actions),
  // with Google Maven Central mirrors as automatic fallback.
  postgresTarGz: [
    `https://github.com/theseus-rs/postgresql-binaries/releases/download/${VERSIONS.postgres}/postgresql-${VERSIONS.postgres}-x86_64-unknown-linux-gnu.tar.gz`,
  ],
  postgresJarFallback: [
    `https://maven-central.storage-download.googleapis.com/maven2/io/zonky/test/postgres/embedded-postgres-binaries-linux-amd64/${VERSIONS.postgres}/embedded-postgres-binaries-linux-amd64-${VERSIONS.postgres}.jar`,
    `https://maven-central-eu.storage-download.googleapis.com/maven2/io/zonky/test/postgres/embedded-postgres-binaries-linux-amd64/${VERSIONS.postgres}/embedded-postgres-binaries-linux-amd64-${VERSIONS.postgres}.jar`,
    `https://repo1.maven.org/maven2/io/zonky/test/postgres/embedded-postgres-binaries-linux-amd64/${VERSIONS.postgres}/embedded-postgres-binaries-linux-amd64-${VERSIONS.postgres}.jar`,
  ],
  redis: [
    `https://github.com/redis/redis/archive/refs/tags/${VERSIONS.redis}.tar.gz`,
    `https://download.redis.io/releases/redis-${VERSIONS.redis}.tar.gz`,
  ],
  clickhouse: [
    `https://github.com/ClickHouse/ClickHouse/releases/download/v${VERSIONS.clickhouse}/clickhouse-common-static-${VERSIONS.clickhouseFileVersion}-amd64.tgz`,
  ],
};

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: opts.quiet ? "pipe" : "inherit",
      ...opts,
    });
    let stderr = "";
    if (opts.quiet && child.stderr) {
      child.stderr.on("data", (d) => {
        stderr += d.toString();
      });
    }
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(
          new Error(
            `Command failed (${code}): ${cmd} ${args.join(" ")}${stderr ? `\n${stderr}` : ""}`,
          ),
        );
      }
    });
  });
}

async function downloadFile(urlOrList, dest) {
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
    console.log(`[binaries] cached: ${path.basename(dest)}`);
    return;
  }
  const urls = Array.isArray(urlOrList) ? urlOrList : [urlOrList];
  let lastErr = null;
  for (const url of urls) {
    const tmp = `${dest}.tmp.${process.pid}`;
    try {
      console.log(`[binaries] downloading ${url}`);
      await run("curl", [
        "-fsSL",
        "--retry",
        "3",
        "--retry-delay",
        "2",
        "--connect-timeout",
        "30",
        "-o",
        tmp,
        url,
      ]);
      fs.renameSync(tmp, dest);
      return;
    } catch (err) {
      lastErr = err;
      fs.rmSync(tmp, { force: true });
      console.warn(`[binaries] download failed from ${url}, trying next mirror if available...`);
    }
  }
  throw lastErr || new Error(`Failed to download ${path.basename(dest)}`);
}

async function prepareNode() {
  const outArchive = path.join(ARCHIVES_DIR, "node-linux-x64.tar.gz");
  const cacheOut = path.join(
    CACHE_DIR,
    `node-${VERSIONS.node}-slim-linux-x64.tar.gz`,
  );
  if (!process.env.CI && fs.existsSync(cacheOut) && fs.statSync(cacheOut).size > 0) {
    fs.copyFileSync(cacheOut, outArchive);
    console.log("[binaries] node ready from cache");
    return;
  }

  const rawTar = path.join(CACHE_DIR, `node-v${VERSIONS.node}-linux-x64.tar.xz`);
  await downloadFile(URLS.node, rawTar);

  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "ou-node-"));
  try {
    await run("tar", [
      "-xJf",
      rawTar,
      "-C",
      stage,
      `node-v${VERSIONS.node}-linux-x64/bin/node`,
    ]);
    const unpackedDir = path.join(stage, `node-v${VERSIONS.node}-linux-x64`);
    const tmpArchive = `${cacheOut}.tmp`;
    await run("tar", ["-czf", tmpArchive, "-C", unpackedDir, "bin/node"]);
    if (process.env.CI) {
      fs.renameSync(tmpArchive, outArchive);
      fs.rmSync(rawTar, { force: true });
    } else {
      fs.renameSync(tmpArchive, cacheOut);
      fs.copyFileSync(cacheOut, outArchive);
    }
    console.log(
      `[binaries] node packed (${(fs.statSync(outArchive).size / 1048576).toFixed(1)} MB)`,
    );
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

// Core system libraries provided by every Linux distro (glibc + libgcc/libstdc++).
// Everything else (libssl.so.3, libcrypto.so.3, libxml2.so.2, libicu*, krb5, lz4, zstd, etc.)
// is bundled into postgres/lib/ so PostgreSQL runs cleanly on rolling distros like Dopame OS
// (which ships OpenSSL 4 / libxml2.so.16 rather than OpenSSL 3 / libxml2.so.2).
const SYSTEM_CORE_LIB_RE =
  /^(linux-vdso\.so|ld-linux.*\.so|libc\.so\.|libm\.so\.|libdl\.so\.|librt\.so\.|libpthread\.so\.|libresolv\.so\.|libgcc_s\.so\.|libstdc\+\+\.so\.)/;

function bundlePostgresSharedLibs(stageDir) {
  if (process.platform !== "linux") return;
  const libDir = path.join(stageDir, "lib");
  fs.mkdirSync(libDir, { recursive: true });

  const bins = ["initdb", "postgres"]
    .map((b) => path.join(stageDir, "bin", b))
    .filter((p) => fs.existsSync(p));

  const copied = new Set();
  const missing = new Set();
  const env = {
    ...process.env,
    LD_LIBRARY_PATH: `${libDir}${process.env.LD_LIBRARY_PATH ? `:${process.env.LD_LIBRARY_PATH}` : ""}`,
  };

  for (const bin of bins) {
    const res = spawnSync("ldd", [bin], { encoding: "utf8", env });
    if (res.status !== 0) {
      throw new Error(`ldd failed on ${bin}: ${res.stderr || res.stdout}`);
    }
    for (const line of res.stdout.split("\n")) {
      const m = line.match(/^\s*(\S+)\s+=>\s+(\S+)/);
      if (!m) continue;
      const [, rawName, resolved] = m;
      // Some distros (e.g. Nix-based Dopame OS) list the loader by absolute path:
      // "/nix/store/.../ld-linux-x86-64.so.2 => ...". Match and copy by basename.
      const soname = path.basename(rawName);
      if (SYSTEM_CORE_LIB_RE.test(soname)) continue;
      if (resolved === "not") {
        missing.add(`${path.basename(bin)}: ${soname}`);
        continue;
      }
      if (!fs.existsSync(resolved)) continue;
      const dest = path.join(libDir, soname);
      // Skip libs already inside stage/lib (e.g. libpq.so.5)
      if (path.resolve(resolved).startsWith(path.resolve(libDir) + path.sep)) continue;
      if (!fs.existsSync(dest)) {
        fs.copyFileSync(fs.realpathSync(resolved), dest);
        fs.chmodSync(dest, 0o755);
        copied.add(soname);
      }
    }
  }

  if (missing.size > 0) {
    throw new Error(
      `Missing shared libraries while bundling PostgreSQL:\n  ${[...missing].join("\n  ")}`,
    );
  }
  console.log(
    `[binaries] bundled ${copied.size} shared libs into postgres/lib: ${[...copied].sort().join(", ")}`,
  );
}

async function preparePostgres() {
  const outArchive = path.join(ARCHIVES_DIR, "postgres-linux-x64.tar.gz");
  const cacheOut = path.join(
    CACHE_DIR,
    `postgres-${VERSIONS.postgres}-selfcontained-linux-x64.tar.gz`,
  );
  if (!process.env.CI && fs.existsSync(cacheOut) && fs.statSync(cacheOut).size > 0) {
    fs.copyFileSync(cacheOut, outArchive);
    console.log("[binaries] postgres ready from cache");
    return;
  }

  const tmpOut = `${cacheOut}.tmp`;

  // Prefer GitHub Releases (theseus-rs/postgresql-binaries, never 429 on GitHub Actions)
  // Always repack as gzip (.tar.gz) with self-contained shared libs so runtime extraction only
  // needs `tar -xzf` (no `xz` binary, no host OpenSSL 3 / libxml2.so.2 required).
  const rawTarGz = path.join(
    CACHE_DIR,
    `postgresql-${VERSIONS.postgres}-x86_64-unknown-linux-gnu.tar.gz`,
  );
  let packed = false;
  try {
    await downloadFile(URLS.postgresTarGz, rawTarGz);
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), "ou-pg-"));
    try {
      await run("tar", ["-xzf", rawTarGz, "--strip-components=1", "-C", stage]);
      bundlePostgresSharedLibs(stage);
      await run("tar", ["-czf", tmpOut, "-C", stage, "."]);
      packed = true;
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
      if (process.env.CI) {
        fs.rmSync(rawTarGz, { force: true });
      }
    }
  } catch (err) {
    console.warn(`[binaries] GitHub Releases Postgres failed (${err.message}), falling back to Maven mirrors...`);
    fs.rmSync(tmpOut, { force: true });
  }

  if (!packed) {
    const rawJar = path.join(
      CACHE_DIR,
      `embedded-postgres-${VERSIONS.postgres}.jar`,
    );
    await downloadFile(URLS.postgresJarFallback, rawJar);
    const tmpTxz = `${tmpOut}.txz`;
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), "ou-pg-jar-"));
    try {
      await run("python3", [
        "-c",
        `
import zipfile, sys
jar_path, out_path = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(jar_path, "r") as z:
    txz = [n for n in z.namelist() if n.endswith(".txz")]
    if not txz:
        raise RuntimeError("No .txz entry found inside embedded-postgres jar: " + str(z.namelist()))
    with z.open(txz[0]) as src, open(out_path, "wb") as dst:
        while True:
            chunk = src.read(1024 * 1024)
            if not chunk:
                break
            dst.write(chunk)
`,
        rawJar,
        tmpTxz,
      ]);
      await run("tar", ["-xJf", tmpTxz, "-C", stage]);
      bundlePostgresSharedLibs(stage);
      await run("tar", ["-czf", tmpOut, "-C", stage, "."]);
    } finally {
      fs.rmSync(tmpTxz, { force: true });
      fs.rmSync(stage, { recursive: true, force: true });
      if (process.env.CI) {
        fs.rmSync(rawJar, { force: true });
      }
    }
  }

  if (process.env.CI) {
    fs.renameSync(tmpOut, outArchive);
  } else {
    fs.renameSync(tmpOut, cacheOut);
    fs.copyFileSync(cacheOut, outArchive);
  }
  console.log(
    `[binaries] postgres packed (${(fs.statSync(outArchive).size / 1048576).toFixed(1)} MB)`,
  );
}

async function prepareRedis() {
  const outArchive = path.join(ARCHIVES_DIR, "redis-linux-x64.tar.gz");
  const cacheOut = path.join(
    CACHE_DIR,
    `redis-${VERSIONS.redis}-linux-x64.tar.gz`,
  );
  if (!process.env.CI && fs.existsSync(cacheOut) && fs.statSync(cacheOut).size > 0) {
    fs.copyFileSync(cacheOut, outArchive);
    console.log("[binaries] redis ready from cache");
    return;
  }

  const rawTar = path.join(CACHE_DIR, `redis-${VERSIONS.redis}.tar.gz`);
  await downloadFile(URLS.redis, rawTar);

  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "ou-redis-"));
  try {
    await run("tar", ["-xzf", rawTar, "-C", stage]);
    const extractedEntries = fs
      .readdirSync(stage, { withFileTypes: true })
      .filter((e) => e.isDirectory());
    const srcDir = extractedEntries.length
      ? path.join(stage, extractedEntries[0].name)
      : path.join(stage, `redis-${VERSIONS.redis}`);
    const jobs = String(Math.max(1, Math.min(os.cpus().length, 8)));
    console.log(`[binaries] compiling redis-server (${jobs} jobs)...`);
    await run(
      "make",
      [
        `-j${jobs}`,
        "-C",
        path.join(srcDir, "src"),
        "MALLOC=libc",
        "BUILD_TLS=no",
        "USE_SYSTEMD=no",
        "redis-server",
        "redis-cli",
      ],
      { quiet: true },
    );
    const binDir = path.join(stage, "out", "bin");
    fs.mkdirSync(binDir, { recursive: true });
    for (const bin of ["redis-server", "redis-cli"]) {
      const target = path.join(binDir, bin);
      fs.copyFileSync(path.join(srcDir, "src", bin), target);
      fs.chmodSync(target, 0o755);
      try {
        await run("strip", [target], { quiet: true });
      } catch {
        // strip is optional
      }
    }
    const tmpArchive = `${cacheOut}.tmp`;
    await run("tar", ["-czf", tmpArchive, "-C", path.join(stage, "out"), "bin"]);
    if (process.env.CI) {
      fs.renameSync(tmpArchive, outArchive);
      fs.rmSync(rawTar, { force: true });
    } else {
      fs.renameSync(tmpArchive, cacheOut);
      fs.copyFileSync(cacheOut, outArchive);
    }
    console.log(
      `[binaries] redis packed (${(fs.statSync(outArchive).size / 1048576).toFixed(1)} MB)`,
    );
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

async function prepareClickHouse() {
  const outArchive = path.join(ARCHIVES_DIR, "clickhouse-linux-x64.tar.gz");
  const cacheOut = path.join(
    CACHE_DIR,
    `clickhouse-${VERSIONS.clickhouseFileVersion}-linux-x64.tar.gz`,
  );
  if (!process.env.CI && fs.existsSync(cacheOut) && fs.statSync(cacheOut).size > 0) {
    fs.copyFileSync(cacheOut, outArchive);
    console.log("[binaries] clickhouse ready from cache");
    return;
  }

  if (process.env.CI) {
    await downloadFile(URLS.clickhouse, outArchive);
  } else {
    await downloadFile(URLS.clickhouse, cacheOut);
    fs.copyFileSync(cacheOut, outArchive);
  }
  console.log(
    `[binaries] clickhouse packed (${(fs.statSync(outArchive).size / 1048576).toFixed(1)} MB)`,
  );
}

export function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

export async function prepareAllBinaries() {
  if (process.platform !== "linux") {
    console.warn(
      `[binaries] Warning: preparing Linux x86_64 binaries on ${process.platform}; Redis compilation requires Linux.`,
    );
  }
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.mkdirSync(ARCHIVES_DIR, { recursive: true });

  await Promise.all([
    prepareNode(),
    preparePostgres(),
    prepareRedis(),
    prepareClickHouse(),
  ]);

  return VERSIONS;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  prepareAllBinaries().catch((err) => {
    console.error("[binaries] failed:", err);
    process.exit(1);
  });
}
