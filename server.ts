import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  handleActionCreateHttpMonitor,
  handleActionCreateStatusPage,
  handleDiagnostics,
  handleExportReport,
  handleOpenPath,
  handleQuickProbe,
  handleSaveExport,
  handleTestEndpointProxy,
} from "./adapter/api-handlers";
import { DESKTOP_BAR_JS } from "./adapter/desktop-bar";
import { startInProcessProbe } from "./adapter/local-probe";
import {
  allocateFreePorts,
  loadOrCreateSecrets,
  persistTestEndpointPort,
  pushLog,
  resolveAppDirectories,
  resolveIpcSocketDir,
  sendJson,
  setGatewayLogFile,
  waitForHttpOk,
} from "./adapter/process-utils";
import { proxyHttpRequest, proxyUpgrade, renderLoadingHtml } from "./adapter/proxy";
import {
  ensureRuntimeExtracted,
  shouldRunResidentClickHouse,
  startClickHouse,
  startOneUptimeApp,
  startPostgres,
  startRedis,
  stopAllChildren,
} from "./adapter/services";
import { initTestEndpoint } from "./adapter/test-endpoint";
import type { ServiceName, StackState } from "./adapter/types";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_DIRS = resolveAppDirectories();
const DATA_ROOT = APP_DIRS.dataRoot;
const RUNTIME_ROOT = APP_DIRS.runtimeRoot;
const BUNDLE_DIR = path.resolve(
  [
    path.resolve(__dirname, "runtime-bundle/_oneuptime_bundle"),
    path.resolve(__dirname, "../web/_oneuptime_bundle"),
  ].find((p) => fs.existsSync(path.join(p, "manifest.json"))) ||
    path.resolve(__dirname, "runtime-bundle/_oneuptime_bundle"),
);
const LISTEN_PORT = Number(process.env.PORT || 3000);
const PUBLIC_HOST = process.env.ONEUPTIME_PUBLIC_HOST || "acde.local";

const state: StackState = {
  phase: "initializing",
  ready: false,
  error: null,
  services: {
    postgres: "pending",
    redis: "pending",
    clickhouse: "pending",
    app: "pending",
    probe: "pending",
  },
  ports: null,
  ipc: {
    postgresSocketDir: null,
    redisSocketPath: null,
  },
  logs: [],
  appTargetPort: null,
  testEndpointPort: null,
  runtimeNodeBin: null,
  runtimeOneuptimeDir: null,
};

const children = new Map<ServiceName, ChildProcess>();
let stopLocalProbe: (() => void) | null = null;
let shuttingDown = false;
let appRestartInFlight = false;
let appRestartCount = 0;
const MAX_APP_RESTARTS = 5;
const supervisor = {
  children,
  isShuttingDown: () => shuttingDown,
};

async function bootStack(): Promise<void> {
  try {
    const logsDir = path.join(DATA_ROOT, "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    setGatewayLogFile(path.join(logsDir, "gateway.log"));
    pushLog(
      state,
      "boot",
      `Storage resolved: data=${DATA_ROOT} (${APP_DIRS.dataFsType}) | runtime=${RUNTIME_ROOT} (${APP_DIRS.runtimeFsType})`,
    );

    const secrets = loadOrCreateSecrets(DATA_ROOT);
    const ipcSockDir = resolveIpcSocketDir(DATA_ROOT);
    const runtime = await ensureRuntimeExtracted(BUNDLE_DIR, RUNTIME_ROOT, state);
    state.runtimeNodeBin = runtime.nodeBin;
    state.runtimeOneuptimeDir = runtime.oneuptimeDir;

    state.phase = "allocating local loopback ports";
    const ports = await allocateFreePorts(runtime.nodeBin, secrets.testEndpointPort);
    persistTestEndpointPort(DATA_ROOT, secrets, ports.testEndpoint);
    state.ports = ports;
    pushLog(state, "boot", `IPC socket dir: ${ipcSockDir} | internal ports: ${JSON.stringify(ports)}`);

    const residentClickHouse = shouldRunResidentClickHouse();
    state.phase = residentClickHouse
      ? "starting PostgreSQL, Redis, and ClickHouse"
      : "starting PostgreSQL and Redis";
    const testUrl = initTestEndpoint(ports.testEndpoint);
    state.testEndpointPort = ports.testEndpoint;
    pushLog(state, "test-endpoint", `In-process Test Endpoint ready at ${testUrl}`);

    const dbStarts: Array<Promise<void>> = [
      startPostgres(
        runtime.pgDir,
        runtime.nodeBin,
        runtime.oneuptimeDir,
        DATA_ROOT,
        ipcSockDir,
        ports.pg,
        secrets,
        logsDir,
        state,
        supervisor,
      ),
      startRedis(runtime.redisDir, DATA_ROOT, ipcSockDir, secrets, logsDir, state, supervisor),
    ];
    if (residentClickHouse) {
      dbStarts.push(
        startClickHouse(runtime.clickhouseBin, DATA_ROOT, ports, secrets, logsDir, state, supervisor),
      );
    } else {
      state.services.clickhouse = "ready";
      pushLog(
        state,
        "clickhouse",
        "Standby mode in <=1.5 GiB sandbox cgroup (CLICKHOUSE_CONNECT_NON_FATAL=true; saves ~645 MB RAM & 113 threads).",
      );
    }
    await Promise.all(dbStarts);

    const handleAppUnexpectedExit = (reason: string): void => {
      if (shuttingDown || appRestartInFlight) return;
      appRestartCount += 1;
      state.ready = false;
      state.appTargetPort = null;
      if (appRestartCount > MAX_APP_RESTARTS) {
        state.phase = "failed";
        state.error = `OneUptime App exited repeatedly (${reason}); exceeded ${MAX_APP_RESTARTS} auto-restart attempts.`;
        pushLog(state, "boot", state.error);
        return;
      }
      appRestartInFlight = true;
      state.phase = `restarting OneUptime App (attempt ${appRestartCount}/${MAX_APP_RESTARTS})`;
      state.services.app = "starting";
      pushLog(
        state,
        "boot",
        `OneUptime App exited unexpectedly (${reason}); auto-restarting (${appRestartCount}/${MAX_APP_RESTARTS})...`,
      );
      void (async () => {
        try {
          await new Promise((r) => setTimeout(r, 2000));
          if (shuttingDown) return;
          await startOneUptimeApp(
            runtime.nodeBin,
            runtime.oneuptimeDir,
            runtime.clickhouseBin,
            DATA_ROOT,
            ports,
            secrets,
            PUBLIC_HOST,
            logsDir,
            state,
            supervisor,
            handleAppUnexpectedExit,
          );
          if (!shuttingDown) {
            state.phase = "ready";
            state.ready = true;
            state.error = null;
            pushLog(state, "boot", "OneUptime App recovered and is ready!");
          }
        } catch (restartErr) {
          const rMsg =
            restartErr instanceof Error ? restartErr.stack || restartErr.message : String(restartErr);
          state.phase = "failed";
          state.error = `OneUptime App auto-restart failed: ${rMsg}`;
          pushLog(state, "boot", state.error);
        } finally {
          appRestartInFlight = false;
        }
      })();
    };

    state.phase = "starting OneUptime App & running migrations";
    await startOneUptimeApp(
      runtime.nodeBin,
      runtime.oneuptimeDir,
      runtime.clickhouseBin,
      DATA_ROOT,
      ports,
      secrets,
      PUBLIC_HOST,
      logsDir,
      state,
      supervisor,
      handleAppUnexpectedExit,
    );

    state.phase = "starting HTTP Monitoring Probe";
    const probeHandle = await startInProcessProbe(
      ports.app,
      secrets,
      state,
      supervisor.isShuttingDown,
    );
    stopLocalProbe = probeHandle.stop;

    state.phase = "warming up web interface";
    // Wait until App serves two fast responses after Probe registers, checking App is still alive.
    let consecutiveFast = 0;
    for (let attempt = 0; attempt < 8 && !supervisor.isShuttingDown(); attempt++) {
      await new Promise((r) => setTimeout(r, attempt === 0 ? 2000 : 1200));
      const t0 = Date.now();
      await waitForHttpOk(
        `http://127.0.0.1:${ports.app}/accounts/env.js`,
        30_000,
        supervisor.isShuttingDown,
        () => {
          const appChild = children.get("app");
          if (appChild && appChild.exitCode !== null) {
            throw new Error(`OneUptime App exited unexpectedly (code=${appChild.exitCode})`);
          }
        },
      );
      if (Date.now() - t0 < 1000) {
        consecutiveFast++;
        if (consecutiveFast >= 2) break;
      } else {
        consecutiveFast = 0;
      }
    }

    state.phase = "ready";
    state.ready = true;
    pushLog(state, "boot", "All OneUptime services are up and ready!");
  } catch (err) {
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    state.phase = "failed";
    state.error = msg;
    pushLog(state, "boot", `Startup failed: ${msg}`);
  }
}

async function shutdownAll(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  pushLog(state, "boot", "Shutting down all bundled services...");
  stopLocalProbe?.();
  stopLocalProbe = null;
  await stopAllChildren(children);
}

function sendJsAsset(res: http.ServerResponse, code: string): void {
  res.writeHead(200, {
    "Content-Type": "application/javascript; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(code);
}

const server = http.createServer((req, res) => {
  const url = req.url || "/";

  if (url === "/__acde/desktop-bar.js") {
    sendJsAsset(res, DESKTOP_BAR_JS);
    return;
  }
  if (url === "/acde-actions-bridge.js" || url === "/__acde/actions-bridge.mjs") {
    const bridgePath = [
      path.resolve(__dirname, "../web/acde-actions-bridge.js"),
      path.resolve(__dirname, "public/acde-actions-bridge.js"),
    ].find((p) => fs.existsSync(p));
    if (bridgePath) {
      sendJsAsset(res, fs.readFileSync(bridgePath, "utf8"));
    } else {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("actions bridge not found");
    }
    return;
  }
  if (url === "/__acde/status" || url.startsWith("/__acde/status?")) {
    sendJson(res, 200, {
      phase: state.phase,
      ready: state.ready,
      error: state.error,
      services: state.services,
      logs: state.logs.slice(-40),
    });
    return;
  }
  if (url === "/__acde/diagnostics") {
    handleDiagnostics(res, state, DATA_ROOT);
    return;
  }
  if (url === "/__acde/test-endpoint") {
    void handleTestEndpointProxy(req, res, state);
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
    void handleExportReport(req, res, state, PUBLIC_HOST);
    return;
  }
  if (url === "/__acde/save-export" && req.method === "POST") {
    void handleSaveExport(req, res, DATA_ROOT);
    return;
  }
  if (url === "/__acde/open-path" && req.method === "POST") {
    void handleOpenPath(req, res);
    return;
  }
  if (url === "/__acde/actions/create-http-monitor" && req.method === "POST") {
    void handleActionCreateHttpMonitor(req, res, state, PUBLIC_HOST);
    return;
  }
  if (url === "/__acde/actions/create-status-page" && req.method === "POST") {
    void handleActionCreateStatusPage(req, res, state, PUBLIC_HOST);
    return;
  }

  if (!state.ready) {
    if (req.headers.accept?.includes("application/json")) {
      sendJson(res, 503, { ready: false, phase: state.phase, error: state.error });
    } else {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(renderLoadingHtml());
    }
    return;
  }

  proxyHttpRequest(req, res, state, PUBLIC_HOST);
});

server.on("upgrade", (req, socket, head) => {
  proxyUpgrade(req, socket as net.Socket, head, state, PUBLIC_HOST);
});

server.listen(LISTEN_PORT, () => {
  pushLog(state, "boot", `OneUptime ACDE gateway listening on port ${LISTEN_PORT}`);
});

for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
  process.on(sig, () => {
    pushLog(state, "boot", `Gateway received signal ${sig}`);
    void shutdownAll().finally(() => {
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 300).unref();
    });
  });
}

process.on("uncaughtException", (err) => {
  pushLog(state, "boot", `Uncaught exception: ${err instanceof Error ? err.stack || err.message : String(err)}`);
});

process.on("unhandledRejection", (reason) => {
  pushLog(
    state,
    "boot",
    `Unhandled rejection: ${reason instanceof Error ? reason.stack || reason.message : String(reason)}`,
  );
});

void bootStack();
