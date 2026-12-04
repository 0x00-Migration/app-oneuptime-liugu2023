import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  attachLogs,
  getEffectiveMemoryLimitMb,
  pushLog,
  runCommand,
  sleep,
  waitForHttpOk,
  waitForUnixSocket,
} from "./process-utils";
import type {
  BundleManifest,
  Ports,
  RuntimePaths,
  Secrets,
  ServiceName,
  StackState,
} from "./types";

export interface ServiceSupervisor {
  children: Map<ServiceName, ChildProcess>;
  isShuttingDown: () => boolean;
}

export async function ensureRuntimeExtracted(
  bundleDir: string,
  runtimeRoot: string,
  state: StackState,
): Promise<RuntimePaths> {
  const manifestPath = path.join(bundleDir, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Bundled runtime manifest not found at ${manifestPath}`);
  }
  const manifest = JSON.parse(
    fs.readFileSync(manifestPath, "utf8"),
  ) as BundleManifest;
  const runtimeDir = path.join(runtimeRoot, manifest.buildId);
  const readyMarker = path.join(runtimeDir, ".extracted");

  const nodeDir = path.join(runtimeDir, "node");
  const pgDir = path.join(runtimeDir, "postgres");
  const redisDir = path.join(runtimeDir, "redis");
  const chDir = path.join(runtimeDir, "clickhouse");
  const oneuptimeDir = path.join(runtimeDir, "oneuptime");

  if (!fs.existsSync(readyMarker)) {
    state.phase = "extracting bundled services (0/5)";
    pushLog(state, "boot", `Extracting bundled runtime (${manifest.buildId}) into ${runtimeRoot}...`);
    fs.mkdirSync(runtimeRoot, { recursive: true });
    for (const dir of [nodeDir, pgDir, redisDir, chDir, oneuptimeDir]) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
    }

    const archivesDir = path.join(bundleDir, "archives");
    const steps: Array<readonly [string, string, string]> = [
      ["Node.js runtime", "node-linux-x64.tar.gz", nodeDir],
      ["PostgreSQL", "postgres-linux-x64.tar.gz", pgDir],
      ["Redis", "redis-linux-x64.tar.gz", redisDir],
      ["ClickHouse", "clickhouse-linux-x64.tar.gz", chDir],
      ["OneUptime core", "oneuptime-linux-x64.tar.gz", oneuptimeDir],
    ];
    // Extract sequentially to keep peak RAM & disk I/O low on 2-core / 2 GB VMs
    // and report live per-archive progress on the startup page.
    for (let i = 0; i < steps.length; i++) {
      const [label, archive, targetDir] = steps[i]!;
      state.phase = `extracting ${label} (${i + 1}/${steps.length})`;
      pushLog(state, "boot", `Extracting ${label} (${i + 1}/${steps.length})...`);
      await runCommand("tar", ["-xzf", path.join(archivesDir, archive), "-C", targetDir]);
    }

    fs.writeFileSync(readyMarker, `${new Date().toISOString()}\n`);

    for (const entry of fs.readdirSync(runtimeRoot)) {
      if (entry !== manifest.buildId) {
        fs.rmSync(path.join(runtimeRoot, entry), { recursive: true, force: true });
      }
    }
    pushLog(state, "boot", "Bundled runtime extracted.");
  } else {
    pushLog(state, "boot", `Using extracted runtime (${manifest.buildId}).`);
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

  return { runtimeDir, nodeBin, pgDir, redisDir, clickhouseBin, oneuptimeDir };
}

/**
 * Built-in controllable local HTTP test endpoint (127.0.0.1 only) so users can
 * exercise HTTP monitoring and simulated HTTP 500/503/latency failures in-app.
 */
export async function startTestEndpoint(
  nodeBin: string,
  port: number,
  state: StackState,
  sup: ServiceSupervisor,
): Promise<void> {
  const script = `
const http = require("node:http");
const cfg = { statusCode: 200, delayMs: 0, hits: 0, lastHitAt: null };
const snapshot = () => ({
  url: "http://127.0.0.1:${port}/health",
  statusCode: cfg.statusCode,
  delayMs: cfg.delayMs,
  hits: cfg.hits,
  lastHitAt: cfg.lastHitAt,
});
http.createServer((req, res) => {
  if (req.url === "/__control" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(snapshot()));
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
        res.end(JSON.stringify(snapshot()));
      } catch (e) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }
  cfg.hits++;
  cfg.lastHitAt = new Date().toISOString();
  const reply = () => {
    res.writeHead(cfg.statusCode, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: cfg.statusCode >= 200 && cfg.statusCode < 400,
      statusCode: cfg.statusCode,
      hits: cfg.hits,
      timestamp: cfg.lastHitAt,
    }));
  };
  if (cfg.delayMs > 0) setTimeout(reply, cfg.delayMs);
  else reply();
}).listen(${port}, "127.0.0.1", () => process.stdout.write("READY\\n"));
`;
  const child = spawn(nodeBin, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] });
  sup.children.set("testEndpoint", child);
  await waitForHttpOk(`http://127.0.0.1:${port}/__control`, 60_000, sup.isShuttingDown);
  state.testEndpointPort = port;
  pushLog(state, "test-endpoint", `Ready at http://127.0.0.1:${port}/health`);
}

export async function startPostgres(
  pgDir: string,
  nodeBin: string,
  oneuptimeDir: string,
  dataRoot: string,
  pgSockDir: string,
  port: number,
  secrets: Secrets,
  logsDir: string,
  state: StackState,
  sup: ServiceSupervisor,
): Promise<void> {
  state.services.postgres = "starting";
  const pgData = path.join(dataRoot, "data", "postgres");
  fs.mkdirSync(pgSockDir, { recursive: true, mode: 0o700 });

  const pgEnv: NodeJS.ProcessEnv = {
    ...process.env,
    LD_LIBRARY_PATH: `${path.join(pgDir, "lib")}${process.env.LD_LIBRARY_PATH ? `:${process.env.LD_LIBRARY_PATH}` : ""}`,
    PGPASSWORD: secrets.pgPassword,
    LC_ALL: "C",
  };

  if (!fs.existsSync(path.join(pgData, "PG_VERSION"))) {
    pushLog(state, "postgres", "Initializing PostgreSQL data directory...");
    // Clear any partial directory left behind if a previous first-run initdb was interrupted.
    fs.rmSync(pgData, { recursive: true, force: true });
    fs.mkdirSync(pgData, { recursive: true, mode: 0o700 });
    const pwFile = path.join(pgSockDir, "pgpass");
    fs.writeFileSync(pwFile, `${secrets.pgPassword}\n`, { mode: 0o600 });
    try {
      await runCommand(
        path.join(pgDir, "bin", "initdb"),
        [
          "-D", pgData,
          "-U", "postgres",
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
        const pid = Number(fs.readFileSync(stalePid, "utf8").split("\n")[0]?.trim());
        if (pid > 0) {
          try {
            process.kill(pid, 0);
          } catch {
            fs.rmSync(stalePid, { force: true });
          }
        }
      } catch {
        // Ignore unreadable pid file
      }
    }
  }

  // Pure AF_UNIX mode: listen_addresses='' (zero TCP ports opened), lean RAM for 1 GiB sandbox cgroup
  const child = spawn(
    path.join(pgDir, "bin", "postgres"),
    [
      "-D", pgData,
      "-h", "",
      "-p", String(port),
      "-k", pgSockDir,
      "-c", "listen_addresses=",
      "-c", "shared_buffers=24MB",
      "-c", "work_mem=2MB",
      "-c", "max_connections=30",
      "-c", "max_worker_processes=4",
      "-c", "max_parallel_workers=2",
      "-c", "logging_collector=off",
    ],
    { env: pgEnv, stdio: ["ignore", "pipe", "pipe"] },
  );
  sup.children.set("postgres", child);
  attachLogs(state, "postgres", child, path.join(logsDir, "postgres.log"));

  let exitedEarly: number | null = null;
  child.on("exit", (code) => {
    exitedEarly = code ?? 1;
    if (!sup.isShuttingDown()) state.services.postgres = "error";
  });

  const pgSockFile = path.join(pgSockDir, `.s.PGSQL.${port}`);
  await waitForUnixSocket(pgSockFile, 120_000, sup.isShuttingDown);
  if (exitedEarly !== null) {
    throw new Error(`PostgreSQL exited prematurely with code ${exitedEarly}`);
  }

  // Ensure database "oneuptimedb" and uuid_generate_v4() exist over AF_UNIX (retries through WAL recovery 57P03)
  const pgModule = JSON.stringify(
    path.join(oneuptimeDir, "packages", "Common", "node_modules", "pg"),
  );
  const ensureDbScript = `
const { Client } = require(${pgModule});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function connectWithRetry(database) {
  const deadline = Date.now() + 90000;
  let lastErr;
  while (Date.now() < deadline) {
    const c = new Client({
      host: ${JSON.stringify(pgSockDir)},
      port: ${port},
      user: "postgres",
      password: process.env.PGPASSWORD,
      database,
    });
    try {
      await c.connect();
      return c;
    } catch (err) {
      lastErr = err;
      try { await c.end(); } catch {}
      await sleep(300);
    }
  }
  throw lastErr || new Error("Timed out connecting to PostgreSQL");
}
(async () => {
  const admin = await connectWithRetry("postgres");
  try {
    const r = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'oneuptimedb'");
    if (r.rowCount === 0) await admin.query("CREATE DATABASE oneuptimedb");
  } finally {
    await admin.end();
  }
  const db = await connectWithRetry("oneuptimedb");
  try {
    try {
      await db.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp"');
    } catch {
      await db.query(
        'CREATE OR REPLACE FUNCTION uuid_generate_v4() RETURNS uuid AS $$ SELECT gen_random_uuid(); $$ LANGUAGE SQL;'
      );
    }
  } finally {
    await db.end();
  }
})();
`;
  await runCommand(nodeBin, ["-e", ensureDbScript], { env: pgEnv });

  state.ipc.postgresSocketDir = pgSockDir;
  state.services.postgres = "ready";
  pushLog(state, "postgres", `Ready via AF_UNIX socket ${pgSockFile}`);
}

export async function startRedis(
  redisDir: string,
  dataRoot: string,
  sockDir: string,
  secrets: Secrets,
  logsDir: string,
  state: StackState,
  sup: ServiceSupervisor,
): Promise<void> {
  state.services.redis = "starting";
  const redisData = path.join(dataRoot, "data", "redis");
  fs.mkdirSync(redisData, { recursive: true });
  const redisSock = path.join(sockDir, "redis.sock");
  fs.rmSync(redisSock, { force: true });

  // Pure AF_UNIX mode: --port 0 disables TCP completely; socket name "redis.sock" (10 bytes <= 30)
  const child = spawn(
    path.join(redisDir, "bin", "redis-server"),
    [
      "--port", "0",
      "--unixsocket", redisSock,
      "--unixsocketperm", "700",
      "--requirepass", secrets.redisPassword,
      "--dir", redisData,
      "--appendonly", "yes",
      "--save", "",
      "--daemonize", "no",
      "--loglevel", "notice",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  sup.children.set("redis", child);
  attachLogs(state, "redis", child, path.join(logsDir, "redis.log"));

  let exitedEarly: number | null = null;
  child.on("exit", (code) => {
    exitedEarly = code ?? 1;
    if (!sup.isShuttingDown()) state.services.redis = "error";
  });

  await waitForUnixSocket(redisSock, 60_000, sup.isShuttingDown);
  if (exitedEarly !== null) {
    throw new Error(`Redis exited prematurely with code ${exitedEarly}`);
  }
  const deadline = Date.now() + 60_000;
  let ponged = false;
  while (Date.now() < deadline) {
    if (sup.isShuttingDown()) {
      throw new Error("Shutting down");
    }
    if (exitedEarly !== null) {
      throw new Error(`Redis exited prematurely with code ${exitedEarly}`);
    }
    try {
      const ping = await runCommand(path.join(redisDir, "bin", "redis-cli"), [
        "-s", redisSock,
        "-a", secrets.redisPassword,
        "--no-auth-warning",
        "PING",
      ]);
      if (ping.stdout.trim() === "PONG") {
        ponged = true;
        break;
      }
    } catch {
      // Redis may still be loading AOF
    }
    await sleep(250);
  }
  if (!ponged) {
    throw new Error(`Timed out waiting for Redis PONG on ${redisSock}`);
  }
  state.ipc.redisSocketPath = redisSock;
  state.services.redis = "ready";
  pushLog(state, "redis", `Ready via AF_UNIX socket ${redisSock}`);
}

function buildClickHouseUsersXml(password: string, maxQueryMemBytes: number): string {
  return `<?xml version="1.0"?>
<clickhouse>
  <profiles>
    <default>
      <max_memory_usage>${maxQueryMemBytes}</max_memory_usage>
      <max_threads>2</max_threads>
      <load_balancing>random</load_balancing>
      <async_insert_busy_timeout_ms>1000</async_insert_busy_timeout_ms>
    </default>
  </profiles>
  <users>
    <default>
      <password>${password}</password>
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
}

function buildClickHouseConfigXml(opts: {
  chData: string;
  chTmp: string;
  chUserFiles: string;
  chFormatSchemas: string;
  chAccess: string;
  chLogDir: string;
  chCoordLog: string;
  chCoordSnap: string;
  usersXmlPath: string;
  ports: Ports;
  password: string;
  memRatio: number;
}): string {
  const { ports } = opts;
  return `<?xml version="1.0"?>
<clickhouse>
  <logger>
    <level>warning</level>
    <console>1</console>
    <log>${path.join(opts.chLogDir, "clickhouse-server.log")}</log>
    <errorlog>${path.join(opts.chLogDir, "clickhouse-server.err.log")}</errorlog>
    <size>20M</size>
    <count>2</count>
  </logger>
  <http_port>${ports.chHttp}</http_port>
  <tcp_port>${ports.chNative}</tcp_port>
  <interserver_http_host>127.0.0.1</interserver_http_host>
  <interserver_http_port>${ports.chInterserver}</interserver_http_port>
  <listen_host>127.0.0.1</listen_host>
  <max_connections>32</max_connections>
  <keep_alive_timeout>10</keep_alive_timeout>
  <max_concurrent_queries>16</max_concurrent_queries>
  <concurrent_threads_soft_limit_num>2</concurrent_threads_soft_limit_num>
  <max_thread_pool_size>160</max_thread_pool_size>
  <max_thread_pool_free_size>4</max_thread_pool_free_size>
  <thread_pool_queue_size>256</thread_pool_queue_size>
  <io_thread_pool_size>2</io_thread_pool_size>
  <max_io_thread_pool_size>4</max_io_thread_pool_size>
  <max_io_thread_pool_free_size>1</max_io_thread_pool_free_size>
  <max_active_parts_loading_thread_pool_size>2</max_active_parts_loading_thread_pool_size>
  <max_outdated_parts_loading_thread_pool_size>2</max_outdated_parts_loading_thread_pool_size>
  <max_unexpected_parts_loading_thread_pool_size>2</max_unexpected_parts_loading_thread_pool_size>
  <max_parts_cleaning_thread_pool_size>2</max_parts_cleaning_thread_pool_size>
  <background_pool_size>2</background_pool_size>
  <background_merges_mutations_concurrency_ratio>2</background_merges_mutations_concurrency_ratio>
  <background_schedule_pool_size>6</background_schedule_pool_size>
  <background_distributed_schedule_pool_size>1</background_distributed_schedule_pool_size>
  <background_message_broker_schedule_pool_size>1</background_message_broker_schedule_pool_size>
  <background_buffer_flush_schedule_pool_size>1</background_buffer_flush_schedule_pool_size>
  <background_fetches_pool_size>1</background_fetches_pool_size>
  <background_move_pool_size>1</background_move_pool_size>
  <background_common_pool_size>1</background_common_pool_size>
  <tables_loader_foreground_pool_size>2</tables_loader_foreground_pool_size>
  <tables_loader_background_pool_size>2</tables_loader_background_pool_size>
  <asynchronous_metrics_update_period_s>60</asynchronous_metrics_update_period_s>
  <merge_tree>
    <number_of_free_entries_in_pool_to_lower_max_size_of_merge>1</number_of_free_entries_in_pool_to_lower_max_size_of_merge>
    <number_of_free_entries_in_pool_to_execute_mutation>1</number_of_free_entries_in_pool_to_execute_mutation>
    <number_of_free_entries_in_pool_to_execute_optimize_entire_partition>1</number_of_free_entries_in_pool_to_execute_optimize_entire_partition>
    <max_part_loading_threads>1</max_part_loading_threads>
    <max_part_removal_threads>1</max_part_removal_threads>
  </merge_tree>
  <max_server_memory_usage>167772160</max_server_memory_usage>
  <max_server_memory_usage_to_ram_ratio>${opts.memRatio}</max_server_memory_usage_to_ram_ratio>
  <mark_cache_size>2097152</mark_cache_size>
  <uncompressed_cache_size>0</uncompressed_cache_size>
  <path>${opts.chData}/</path>
  <tmp_path>${opts.chTmp}/</tmp_path>
  <user_files_path>${opts.chUserFiles}/</user_files_path>
  <format_schema_path>${opts.chFormatSchemas}/</format_schema_path>
  <users_config>${opts.usersXmlPath}</users_config>
  <default_profile>default</default_profile>
  <default_database>default</default_database>
  <timezone>UTC</timezone>
  <mlock_executable>false</mlock_executable>
  <keeper_server>
    <tcp_port>${ports.chKeeper}</tcp_port>
    <listen_host>127.0.0.1</listen_host>
    <server_id>1</server_id>
    <log_storage_path>${opts.chCoordLog}</log_storage_path>
    <snapshot_storage_path>${opts.chCoordSnap}</snapshot_storage_path>
    <coordination_settings>
      <operation_timeout_ms>10000</operation_timeout_ms>
      <session_timeout_ms>30000</session_timeout_ms>
      <raft_logs_level>warning</raft_logs_level>
    </coordination_settings>
    <raft_configuration>
      <server>
        <id>1</id>
        <hostname>127.0.0.1</hostname>
        <port>${ports.chRaft}</port>
      </server>
    </raft_configuration>
  </keeper_server>
  <zookeeper>
    <node>
      <host>127.0.0.1</host>
      <port>${ports.chKeeper}</port>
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
          <port>${ports.chNative}</port>
          <user>default</user>
          <password>${opts.password}</password>
        </replica>
      </shard>
    </oneuptime>
  </remote_servers>
  <user_directories>
    <users_xml>
      <path>${opts.usersXmlPath}</path>
    </users_xml>
    <local_directory>
      <path>${opts.chAccess}/</path>
    </local_directory>
  </user_directories>
</clickhouse>
`;
}

export async function startClickHouse(
  clickhouseBin: string,
  dataRoot: string,
  ports: Ports,
  secrets: Secrets,
  logsDir: string,
  state: StackState,
  sup: ServiceSupervisor,
): Promise<void> {
  state.services.clickhouse = "starting";
  const chData = path.join(dataRoot, "data", "clickhouse");
  const dirs = {
    chData,
    chTmp: path.join(chData, "tmp"),
    chUserFiles: path.join(chData, "user_files"),
    chFormatSchemas: path.join(chData, "format_schemas"),
    chAccess: path.join(chData, "access"),
    chLogDir: path.join(chData, "log"),
    chCoordLog: path.join(chData, "coordination", "log"),
    chCoordSnap: path.join(chData, "coordination", "snapshots"),
  };
  for (const dir of Object.values(dirs)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const effectiveMemMb = getEffectiveMemoryLimitMb();
  const maxQueryMemBytes = 100663296;
  const memRatio = effectiveMemMb <= 4096 ? 0.16 : 0.25;
  const usersXmlPath = path.join(chData, "users.xml");
  const configXmlPath = path.join(chData, "config.xml");
  fs.writeFileSync(usersXmlPath, buildClickHouseUsersXml(secrets.chPassword, maxQueryMemBytes), { mode: 0o600 });
  fs.writeFileSync(
    configXmlPath,
    buildClickHouseConfigXml({ ...dirs, usersXmlPath, ports, password: secrets.chPassword, memRatio }),
    { mode: 0o600 },
  );

  const child = spawn(
    clickhouseBin,
    ["server", `--config-file=${configXmlPath}`],
    {
      env: { ...process.env, CLICKHOUSE_WATCHDOG_ENABLE: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  sup.children.set("clickhouse", child);
  attachLogs(state, "clickhouse", child, path.join(logsDir, "clickhouse.log"));

  let exitedEarly: string | null = null;
  child.on("exit", (code, signal) => {
    exitedEarly = signal ? `signal ${signal}` : `code ${code ?? 1}`;
    if (!sup.isShuttingDown()) state.services.clickhouse = "error";
  });

  await waitForHttpOk(
    `http://127.0.0.1:${ports.chHttp}/ping`,
    180_000,
    sup.isShuttingDown,
    () => {
      if (exitedEarly !== null) {
        throw new Error(`ClickHouse exited prematurely with ${exitedEarly}`);
      }
    },
  );

  await new Promise<void>((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: ports.chHttp,
        path: `/?query=${encodeURIComponent("CREATE DATABASE IF NOT EXISTS oneuptime")}`,
        method: "POST",
        headers: {
          "X-ClickHouse-User": "default",
          "X-ClickHouse-Key": secrets.chPassword,
        },
      },
      (res) => {
        let body = "";
        res.on("data", (d: Buffer) => (body += d.toString("utf8")));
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
  pushLog(state, "clickhouse", `Ready on 127.0.0.1:${ports.chHttp}`);
}

export function shouldRunResidentClickHouse(): boolean {
  if (process.env.ENABLE_CLICKHOUSE === "true") return true;
  if (process.env.ENABLE_CLICKHOUSE === "false") return false;
  // ClickHouse static binary (~645 MB RSS / 113 threads) + OneUptime App (~465 MB) + WebView (~280 MB)
  // exceeds Dopame OS's 1024 MiB cgroup memory.high and freezes both App and GUI.
  // Inside <= 1536 MiB cgroups, run ClickHouse only during first-run Migrate.js and keep App running
  // with OneUptime's built-in CLICKHOUSE_CONNECT_NON_FATAL=true (all core monitoring, incidents, and
  // status pages run on PostgreSQL + Redis).
  return getEffectiveMemoryLimitMb() > 1536;
}

export async function stopService(
  name: ServiceName,
  children: Map<ServiceName, ChildProcess>,
): Promise<void> {
  const child = children.get(name);
  if (!child || child.exitCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {
    // ignore
  }
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && child.exitCode === null) {
    await sleep(50);
  }
  if (child.exitCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
  children.delete(name);
}

export async function startOneUptimeApp(
  nodeBin: string,
  oneuptimeDir: string,
  clickhouseBin: string,
  dataRoot: string,
  ports: Ports,
  secrets: Secrets,
  publicHost: string,
  logsDir: string,
  state: StackState,
  sup: ServiceSupervisor,
  onUnexpectedExit?: (reason: string) => void,
): Promise<void> {
  state.services.app = "starting";
  const appDir = path.join(oneuptimeDir, "packages", "App");
  const existingNoProxy = process.env.NO_PROXY || process.env.no_proxy || "127.0.0.1,localhost,::1";
  const mergedNoProxy = existingNoProxy.includes("acde.local")
    ? existingNoProxy
    : `${existingNoProxy},acde.local`;

  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    NO_PROXY: mergedNoProxy,
    no_proxy: mergedNoProxy,
    NODE_ENV: "production",
    PRODUCTION: "true",
    ENVIRONMENT: "production",
    ONEUPTIME_EDITION: "community",
    IS_ENTERPRISE_EDITION: "false",
    BILLING_ENABLED: "false",
    APP_ROLE: "all",
    ENABLED_FEATURES: "identity,notification,base-api,frontend,telemetry",
    BIND_HOST: "127.0.0.1",
    APP_PORT: String(ports.app),
    PORT: String(ports.app),
    HOST: publicHost,
    HTTP_PROTOCOL: "http",
    SERVER_APP_HOSTNAME: "127.0.0.1",
    DATABASE_HOST: "127.0.0.1",
    DATABASE_UNIX_SOCKET_DIR: state.ipc.postgresSocketDir || "",
    DATABASE_PORT: String(ports.pg),
    DATABASE_USERNAME: "postgres",
    DATABASE_PASSWORD: secrets.pgPassword,
    DATABASE_NAME: "oneuptimedb",
    DATABASE_MAX_OPEN_CONNECTIONS: "16",
    DATABASE_MAX_QUEUE_JOB_CONNECTIONS: "4",
    TELEMETRY_CONCURRENCY: "4",
    MONITOR_INGEST_CONCURRENCY: "4",
    TELEMETRY_MONITOR_EVALUATION_CONCURRENCY: "2",
    SESSION_REPLAY_WORKER_CONCURRENCY: "2",
    VALKEY_HOST: "127.0.0.1",
    VALKEY_PORT: String(ports.redis),
    VALKEY_PASSWORD: secrets.redisPassword,
    VALKEY_DB: "0",
    REDIS_HOST: "127.0.0.1",
    REDIS_PORT: String(ports.redis),
    REDIS_UNIX_SOCKET: state.ipc.redisSocketPath || "",
    REDIS_PASSWORD: secrets.redisPassword,
    REDIS_DB: "0",
    CLICKHOUSE_HOST: "127.0.0.1",
    CLICKHOUSE_PORT: String(ports.chHttp),
    CLICKHOUSE_USER: "default",
    CLICKHOUSE_PASSWORD: secrets.chPassword,
    CLICKHOUSE_DATABASE: "oneuptime",
    CLICKHOUSE_IS_HOST_HTTPS: "false",
    CLICKHOUSE_CONNECT_NON_FATAL: "true",
    ONEUPTIME_SECRET: secrets.oneuptimeSecret,
    ENCRYPTION_SECRET: secrets.encryptionSecret,
    REGISTER_PROBE_KEY: secrets.registerProbeKey,
    DISABLE_TELEMETRY: "true",
    DISABLE_TELEMETRY_INGESTION: "false",
    DISABLE_UPDATE_CHECK: "true",
    DISABLE_OPENAPI_PREWARM: "true",
    DISABLE_GRPC_SERVER: "true",
    MQTT_INGEST_ENABLED: "false",
    CAPTCHA_ENABLED: "false",
    ALLOW_PRIVATE_NETWORK_WEBHOOKS: "true",
    DATA_SOURCE_BLOCK_PRIVATE_ADDRESSES: "false",
    LOG_LEVEL: "INFO",
    UV_THREADPOOL_SIZE: "2",
  };
  // Strip Dopame OS bwrap's env proxy vars so axios / Node 24 NODE_USE_ENV_PROXY never
  // hijack internal 127.0.0.1 loopback traffic (ClickHouse / App) through 127.0.0.1:3128.
  for (const k of [
    "HTTP_PROXY",
    "http_proxy",
    "HTTPS_PROXY",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
    "NODE_USE_ENV_PROXY",
  ]) {
    delete baseEnv[k];
  }

  // Run one-shot Migrate.js before App starts whenever Postgres or ClickHouse hasn't been
  // migrated yet. Running migrations in a short-lived process frees ~160 MB of migration
  // modules from V8's require cache so the resident App fits cleanly inside Dopame OS's 1 GiB cgroup.
  const pgMigMarker = path.join(dataRoot, "data", "postgres", ".oneuptime-migrated");
  const chMigMarker = path.join(dataRoot, "data", "clickhouse", ".oneuptime-migrated");
  const migScript = path.join(appDir, "Migrate.js");
  const needsMigration =
    fs.existsSync(migScript) &&
    (!fs.existsSync(pgMigMarker) || (shouldRunResidentClickHouse() && !fs.existsSync(chMigMarker)));
  if (needsMigration) {
    let startedTempClickHouse = false;
    if (!sup.children.has("clickhouse")) {
      await startClickHouse(clickhouseBin, dataRoot, ports, secrets, logsDir, state, sup);
      startedTempClickHouse = true;
    }
    state.phase = "running database migrations (first launch)";
    pushLog(state, "app", "Running one-shot database & ClickHouse migrations...");
    const migEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      RUN_DATABASE_MIGRATIONS_ON_BOOT: "true",
      DATABASE_MAX_OPEN_CONNECTIONS: "8",
    };
    try {
      await new Promise<void>((resolve, reject) => {
        const migChild = spawn(
          nodeBin,
          [
            "--no-node-snapshot",
            "--max-old-space-size=512",
            "--v8-pool-size=2",
            "Migrate.js",
          ],
          { cwd: appDir, env: migEnv, stdio: ["ignore", "pipe", "pipe"] },
        );
        sup.children.set("app", migChild);
        attachLogs(state, "migrate", migChild, path.join(logsDir, "app.log"));
        const timer = setTimeout(() => {
          try {
            migChild.kill("SIGTERM");
          } catch {
            // ignore
          }
          reject(new Error("OneUptime database migration timed out after 600s"));
        }, 600_000);
        migChild.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        migChild.on("exit", (code, signal) => {
          clearTimeout(timer);
          sup.children.delete("app");
          if (code === 0) {
            resolve();
          } else {
            reject(
              new Error(
                `OneUptime Migrate exited prematurely with ${signal ? `signal ${signal}` : `code ${code ?? 1}`}`,
              ),
            );
          }
        });
      });
      fs.writeFileSync(pgMigMarker, `${new Date().toISOString()}\n`);
      fs.writeFileSync(chMigMarker, `${new Date().toISOString()}\n`);
      pushLog(state, "app", "Database & ClickHouse migrations complete.");
    } finally {
      if (startedTempClickHouse && !shouldRunResidentClickHouse()) {
        pushLog(state, "clickhouse", "Stopping one-shot migration ClickHouse to free ~645 MB RAM for 1 GiB sandbox...");
        await stopService("clickhouse", sup.children);
        state.services.clickhouse = "ready";
      }
    }
  }

  state.phase = "starting OneUptime App";
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    RUN_DATABASE_MIGRATIONS_ON_BOOT: "false",
  };

  const child = spawn(
    nodeBin,
    [
      "--no-node-snapshot",
      "--optimize-for-size",
      "--max-old-space-size=512",
      "--max-semi-space-size=4",
      "--v8-pool-size=2",
      "Index.js",
    ],
    { cwd: appDir, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  sup.children.set("app", child);
  attachLogs(state, "app", child, path.join(logsDir, "app.log"));

  let becameReady = false;
  let exitedEarly: string | null = null;
  child.on("exit", (code, signal) => {
    const reason = signal ? `signal ${signal}` : `code ${code ?? 1}`;
    exitedEarly = reason;
    if (!sup.isShuttingDown()) {
      state.services.app = "error";
      if (becameReady) {
        state.appTargetPort = null;
        onUnexpectedExit?.(reason);
      }
    }
  });

  await waitForHttpOk(
    `http://127.0.0.1:${ports.app}/status/ready`,
    600_000,
    sup.isShuttingDown,
    () => {
      if (exitedEarly !== null) {
        throw new Error(`OneUptime App exited prematurely with ${exitedEarly}`);
      }
    },
  );

  // Warm-check that OneUptime App is actively serving frontend assets (not stalled by initial worker boot burst)
  await waitForHttpOk(
    `http://127.0.0.1:${ports.app}/accounts/env.js`,
    120_000,
    sup.isShuttingDown,
    () => {
      if (exitedEarly !== null) {
        throw new Error(`OneUptime App exited prematurely with ${exitedEarly}`);
      }
    },
  );

  becameReady = true;
  state.appTargetPort = ports.app;
  state.services.app = "ready";
  pushLog(state, "app", `Ready on 127.0.0.1:${ports.app}`);
}

export async function startOneUptimeProbe(
  nodeBin: string,
  oneuptimeDir: string,
  ports: Ports,
  secrets: Secrets,
  logsDir: string,
  state: StackState,
  sup: ServiceSupervisor,
): Promise<void> {
  state.services.probe = "starting";
  const probeDir = path.join(oneuptimeDir, "packages", "Probe");
  const existingNoProxy = process.env.NO_PROXY || process.env.no_proxy || "127.0.0.1,localhost,::1";
  const mergedNoProxy = existingNoProxy.includes("acde.local")
    ? existingNoProxy
    : `${existingNoProxy},acde.local`;

  const upstreamHttpProxy = process.env.HTTP_PROXY || process.env.http_proxy || "";
  const upstreamHttpsProxy = process.env.HTTPS_PROXY || process.env.https_proxy || "";

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NO_PROXY: mergedNoProxy,
    no_proxy: mergedNoProxy,
    ...(upstreamHttpProxy ? { HTTP_PROXY_URL: upstreamHttpProxy } : {}),
    ...(upstreamHttpsProxy ? { HTTPS_PROXY_URL: upstreamHttpsProxy } : {}),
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
    PROBE_MONITORING_WORKERS: "1",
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
    UV_THREADPOOL_SIZE: "2",
  };
  // Pass external proxy solely through OneUptime's own HTTP_PROXY_URL / HTTPS_PROXY_URL
  // (which honors NO_PROXY for 127.0.0.1) and strip standard env proxy vars so axios &
  // Node 24 NODE_USE_ENV_PROXY never route localhost /probe-ingest/register via 127.0.0.1:3128.
  for (const k of [
    "HTTP_PROXY",
    "http_proxy",
    "HTTPS_PROXY",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
    "NODE_USE_ENV_PROXY",
  ]) {
    delete env[k];
  }

  const child = spawn(
    nodeBin,
    [
      "--no-node-snapshot",
      "--optimize-for-size",
      "--max-old-space-size=128",
      "--max-semi-space-size=2",
      "--v8-pool-size=2",
      "Index.js",
    ],
    { cwd: probeDir, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  sup.children.set("probe", child);
  attachLogs(state, "probe", child, path.join(logsDir, "probe.log"));

  let exitedEarly: string | null = null;
  child.on("exit", (code, signal) => {
    exitedEarly = signal ? `signal ${signal}` : `code ${code ?? 1}`;
    if (!sup.isShuttingDown()) state.services.probe = "error";
  });

  await waitForHttpOk(
    `http://127.0.0.1:${ports.probe}/status/ready`,
    300_000,
    sup.isShuttingDown,
    () => {
      if (exitedEarly !== null) {
        throw new Error(`OneUptime Probe exited prematurely with ${exitedEarly}`);
      }
    },
  );

  state.services.probe = "ready";
  pushLog(state, "probe", `Ready on 127.0.0.1:${ports.probe}`);
}

export async function stopAllChildren(
  children: Map<ServiceName, ChildProcess>,
): Promise<void> {
  // Phase 1: stop app-level processes first so DB clients disconnect cleanly
  const appServices: ServiceName[] = ["testEndpoint", "probe", "app"];
  for (const name of appServices) {
    const child = children.get(name);
    if (!child || child.exitCode !== null) continue;
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
  }

  const appDeadline = Date.now() + 700;
  while (Date.now() < appDeadline) {
    if (
      appServices.every((name) => {
        const c = children.get(name);
        return !c || c.exitCode !== null;
      })
    ) {
      break;
    }
    await sleep(50);
  }

  // Phase 2: stop databases (SIGINT triggers PostgreSQL Fast Shutdown so it exits cleanly in <500ms)
  const dbServices: ServiceName[] = ["clickhouse", "redis", "postgres"];
  for (const name of dbServices) {
    const child = children.get(name);
    if (!child || child.exitCode !== null) continue;
    try {
      child.kill(name === "postgres" ? "SIGINT" : "SIGTERM");
    } catch {
      // ignore
    }
  }

  const deadline = Date.now() + 1700;
  while (Date.now() < deadline) {
    if ([...children.values()].every((c) => c.exitCode !== null)) break;
    await sleep(50);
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
