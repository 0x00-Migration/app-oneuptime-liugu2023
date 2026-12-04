import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { getDirSizeBytes, getMountFsType, readRequestBody, runCommand, sendJson } from "./process-utils";
import {
  getTestEndpointSnapshot,
  hitBuiltInTestEndpoint,
  isBuiltInTestEndpointUrl,
  updateTestEndpoint,
} from "./test-endpoint";
import type {
  JsonApiResponse,
  ReportIncidentItem,
  ReportMonitorItem,
  ReportProjectEntry,
  ReportStatusPageItem,
  StackState,
} from "./types";

function extractArray<T>(res: JsonApiResponse): T[] {
  if (res.json && !Array.isArray(res.json) && Array.isArray(res.json.data)) {
    return res.json.data as T[];
  }
  if (Array.isArray(res.json)) {
    return res.json as T[];
  }
  return [];
}

function parseJsonBody<T>(raw: string): T | null {
  try {
    return JSON.parse(raw || "{}") as T;
  } catch {
    return null;
  }
}

export function internalAppRequest(
  state: StackState,
  publicHost: string,
  method: string,
  reqPath: string,
  body: unknown | null,
  headers: Record<string, string>,
): Promise<JsonApiResponse> {
  return new Promise((resolve, reject) => {
    const targetPort = state.appTargetPort;
    if (!targetPort) {
      reject(new Error("OneUptime App is not ready"));
      return;
    }
    const payload = body !== null ? JSON.stringify(body) : null;
    const reqHeaders: Record<string, string | number> = {
      Host: publicHost,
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
        port: targetPort,
        path: reqPath,
        method,
        headers: { ...reqHeaders, Connection: "close" },
        agent: false,
      },
      (res) => {
        let data = "";
        res.on("data", (d: Buffer) => (data += d.toString("utf8")));
        res.on("end", () => {
          let json: JsonApiResponse["json"] = null;
          try {
            json = JSON.parse(data) as JsonApiResponse["json"];
          } catch {
            // non-JSON response
          }
          resolve({ status: res.statusCode || 500, json, text: data });
        });
      },
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function resolveProjectIdForCookie(
  state: StackState,
  publicHost: string,
  cookie: string,
  requestedProjectId?: string,
  autoCreateIfEmpty = false,
): Promise<string> {
  if (requestedProjectId) return requestedProjectId;

  const projRes = await internalAppRequest(
    state,
    publicHost,
    "POST",
    "/api/project/list-user-projects",
    {},
    { Cookie: cookie },
  );
  const projects = extractArray<{ _id?: string }>(projRes);
  if (projects.length > 0 && projects[0]?._id) {
    return projects[0]._id;
  }
  if (!autoCreateIfEmpty) {
    throw new Error("No OneUptime project found for the current user.");
  }

  const created = await internalAppRequest(
    state,
    publicHost,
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

export async function handleSaveExport(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  dataRoot: string,
): Promise<void> {
  try {
    const body = parseJsonBody<{ filename?: string; content?: string }>(
      await readRequestBody(req, 5 * 1024 * 1024),
    );
    if (!body || typeof body.content !== "string") {
      sendJson(res, 400, { error: "Missing export content" });
      return;
    }
    const rawName = (body.filename || "oneuptime-export.txt").trim();
    const safeName = rawName.replace(/[^a-zA-Z0-9._-]/g, "_") || "oneuptime-export.txt";
    const homeDir = process.env.HOME?.trim() || os.homedir();
    const homeFs = getMountFsType(homeDir);

    // Save to ~/ when ~/ is persistent disk; inside bwrap (where ~/ is tmpfs), save to both
    // ~/ (for immediate access) and persistent <dataRoot>/exports/ so files never vanish on close.
    const persistentDir = path.join(dataRoot, "exports");
    fs.mkdirSync(persistentDir, { recursive: true });
    const persistentPath = path.join(persistentDir, safeName);
    fs.writeFileSync(persistentPath, body.content, "utf8");

    let savedDir = homeDir;
    let savedPath = path.join(homeDir, safeName);
    try {
      fs.writeFileSync(savedPath, body.content, "utf8");
    } catch {
      savedDir = persistentDir;
      savedPath = persistentPath;
    }

    sendJson(res, 200, {
      ok: true,
      filename: safeName,
      savedPath: homeFs === "tmpfs" ? persistentPath : savedPath,
      savedDir: homeFs === "tmpfs" ? persistentDir : savedDir,
      homePath: savedPath,
      persistentPath,
      sizeBytes: Buffer.byteLength(body.content, "utf8"),
    });
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
}

export async function handleOpenPath(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  try {
    const body = parseJsonBody<{ path?: string }>(await readRequestBody(req));
    const targetPath = (body?.path || "").trim();
    if (!targetPath || !fs.existsSync(targetPath)) {
      sendJson(res, 404, { error: "Path not found" });
      return;
    }
    const child = spawn("xdg-open", [targetPath], {
      detached: true,
      stdio: "ignore",
    });
    child.on("error", () => {
      // ignore if xdg-open unavailable in sandbox
    });
    child.unref();
    sendJson(res, 200, { ok: true, opened: targetPath });
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
}

export function handleDiagnostics(
  res: http.ServerResponse,
  state: StackState,
  dataRoot: string,
): void {
  const dataBytes = getDirSizeBytes(path.join(dataRoot, "data"));
  sendJson(res, 200, {
    phase: state.phase,
    ready: state.ready,
    services: state.services,
    dataDir: dataRoot,
    dataSizeMb: Number((dataBytes / 1048576).toFixed(2)),
    endpoints: {
      postgres: state.ipc.postgresSocketDir
        ? `unix://${path.join(state.ipc.postgresSocketDir, `.s.PGSQL.${state.ports?.pg || 5432}`)}`
        : null,
      redis: state.ipc.redisSocketPath ? `unix://${state.ipc.redisSocketPath}` : null,
      clickhouse: state.ports ? `http://127.0.0.1:${state.ports.chHttp}` : null,
      app: state.ports ? `http://127.0.0.1:${state.ports.app}` : null,
      probe: state.services.probe === "ready" ? "in-process://local-probe" : null,
      testEndpoint: state.testEndpointPort
        ? `http://127.0.0.1:${state.testEndpointPort}/health`
        : null,
    },
    logs: state.logs.slice(-60),
  });
}

export async function handleTestEndpointProxy(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  state: StackState,
): Promise<void> {
  if (!state.testEndpointPort) {
    sendJson(res, 503, { error: "Test endpoint is starting" });
    return;
  }
  if (req.method === "GET") {
    const snap = getTestEndpointSnapshot();
    if (!snap) {
      sendJson(res, 503, { error: "Test endpoint is starting" });
      return;
    }
    sendJson(res, 200, snap);
    return;
  }
  if (req.method === "POST") {
    try {
      const patch = parseJsonBody<{
        statusCode?: number;
        delayMs?: number;
        resetHits?: boolean;
      }>(await readRequestBody(req));
      if (!patch) {
        sendJson(res, 400, { error: "Invalid JSON body" });
        return;
      }
      const updated = updateTestEndpoint(patch);
      sendJson(res, 200, updated);
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }
  sendJson(res, 405, { error: "Method not allowed" });
}

export async function handleQuickProbe(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const started = Date.now();
  try {
    const body = parseJsonBody<{ url?: string; method?: string }>(
      await readRequestBody(req),
    );
    if (!body) {
      sendJson(res, 400, { error: "Invalid JSON body", durationMs: 0 });
      return;
    }
    const rawUrl = (body.url || "").trim();
    const method = (body.method || "GET").toUpperCase();
    if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
      sendJson(res, 400, {
        error: "URL must start with http:// or https://",
        durationMs: 0,
      });
      return;
    }
    if (isBuiltInTestEndpointUrl(rawUrl)) {
      const r = await hitBuiltInTestEndpoint(method);
      sendJson(res, 200, {
        statusCode: r.statusCode,
        statusText: r.statusText,
        headers: r.headers,
        bodyPreview: r.body,
        durationMs: r.durationMs,
      });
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
      const probeReq = client.request(parsed, { method, timeout: 10_000 }, (probeRes) => {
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
      });
      probeReq.on("timeout", () => probeReq.destroy(new Error("Request timed out after 10s")));
      probeReq.on("error", reject);
      probeReq.end();
    });

    sendJson(res, 200, { ...result, durationMs: Date.now() - started });
  } catch (err) {
    sendJson(res, 200, {
      error: err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - started,
    });
  }
}

export async function handleExportReport(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  state: StackState,
  publicHost: string,
): Promise<void> {
  try {
    const cookie = req.headers.cookie || "";
    if (!cookie) {
      sendJson(res, 401, {
        error: "Please sign in first to export project monitor & incident reports.",
      });
      return;
    }
    const projRes = await internalAppRequest(
      state,
      publicHost,
      "POST",
      "/api/project/list-user-projects",
      {},
      { Cookie: cookie },
    );
    const reqUrlObj = new URL(req.url || "/__acde/export-report", `http://${publicHost}`);
    const filterProjectId = reqUrlObj.searchParams.get("projectId")?.trim() || "";
    const allProjects = extractArray<{ _id: string; name?: string }>(projRes);
    const projects = filterProjectId
      ? allProjects.filter((p) => p._id === filterProjectId)
      : allProjects;

    const reportProjects: ReportProjectEntry[] = [];
    let totalMonitors = 0;
    let totalIncidents = 0;
    let totalStatusPages = 0;
    const mdLines: string[] = [
      "# OneUptime Observability Report",
      "",
      `Generated: ${new Date().toISOString()}`,
      "",
    ];

    for (const proj of projects) {
      const pHeaders = { Cookie: cookie, projectid: proj._id };
      const [monRes, incRes, spRes] = await Promise.all([
        internalAppRequest(
          state,
          publicHost,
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
          state,
          publicHost,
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
          state,
          publicHost,
          "POST",
          "/api/status-page/get-list?limit=50&skip=0",
          { query: {}, select: { _id: true, name: true, isPublicStatusPage: true } },
          pHeaders,
        ),
      ]);

      const monitors = extractArray<ReportMonitorItem>(monRes);
      const incidents = extractArray<ReportIncidentItem>(incRes);
      const statusPages = extractArray<ReportStatusPageItem>(spRes);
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

      mdLines.push(`## Project: ${proj.name || proj._id}`, "");
      mdLines.push(`### Monitors (${monitors.length})`);
      if (monitors.length === 0) {
        mdLines.push("- (none)");
      } else {
        for (const m of monitors) {
          mdLines.push(
            `- **${m.name}** (${m.monitorType || "Monitor"}) — Status: \`${m.currentMonitorStatus?.name || "Unknown"}\``,
          );
        }
      }
      mdLines.push("", `### Incidents (${incidents.length})`);
      if (incidents.length === 0) {
        mdLines.push("- (none)");
      } else {
        for (const inc of incidents) {
          mdLines.push(
            `- **${inc.title}** — State: \`${inc.currentIncidentState?.name || "Unknown"}\``,
          );
        }
      }
      mdLines.push("", `### Status Pages (${statusPages.length})`);
      if (statusPages.length === 0) {
        mdLines.push("- (none)");
      } else {
        for (const sp of statusPages) {
          mdLines.push(`- **${sp.name}** — Path: \`/status-page/${sp._id}\``);
        }
      }
      mdLines.push("");
    }

    sendJson(res, 200, {
      generatedAt: new Date().toISOString(),
      summary: {
        projects: projects.length,
        monitors: totalMonitors,
        incidents: totalIncidents,
        statusPages: totalStatusPages,
      },
      projects: reportProjects,
      markdown: mdLines.join("\n"),
    });
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
}

export async function handleActionCreateHttpMonitor(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  state: StackState,
  publicHost: string,
): Promise<void> {
  try {
    const cookie = req.headers.cookie || "";
    if (!cookie) {
      sendJson(res, 401, { error: "Please sign in to OneUptime first before creating a monitor." });
      return;
    }
    if (!state.runtimeNodeBin || !state.runtimeOneuptimeDir) {
      sendJson(res, 503, { error: "OneUptime runtime is not ready yet." });
      return;
    }

    const body = parseJsonBody<{
      name?: string;
      url?: string;
      method?: string;
      projectId?: string;
      monitoringInterval?: string;
      createIncidentOnFailure?: boolean;
    }>(await readRequestBody(req));
    if (!body) {
      sendJson(res, 400, { error: "Invalid JSON body" });
      return;
    }

    const name = (body.name || "").trim();
    if (!name) {
      sendJson(res, 400, { error: "Missing required field: name" });
      return;
    }

    let targetUrl = (body.url || "").trim();
    if (!targetUrl) {
      if (!state.testEndpointPort) {
        sendJson(res, 400, { error: "Missing url and built-in test endpoint is not ready." });
        return;
      }
      targetUrl = `http://127.0.0.1:${state.testEndpointPort}/health`;
    }
    if (!/^https?:\/\//i.test(targetUrl)) {
      sendJson(res, 400, { error: "url must start with http:// or https://" });
      return;
    }

    const method = (body.method || "GET").toUpperCase();
    const monitoringInterval = (body.monitoringInterval || "* * * * *").trim() || "* * * * *";
    const createIncidentOnFailure = body.createIncidentOnFailure !== false;

    const projectId = await resolveProjectIdForCookie(
      state,
      publicHost,
      cookie,
      body.projectId?.trim(),
      true,
    );
    const authHeaders = { Cookie: cookie, projectid: projectId };

    const [msRes, incSevRes, alertSevRes] = await Promise.all([
      internalAppRequest(
        state,
        publicHost,
        "POST",
        "/api/monitor-status/get-list?limit=20&skip=0",
        {
          query: {},
          select: { name: true, isOperationalState: true, isOfflineState: true, priority: true },
        },
        authHeaders,
      ),
      internalAppRequest(
        state,
        publicHost,
        "POST",
        "/api/incident-severity/get-list?limit=10&skip=0",
        { query: {}, select: { name: true, order: true } },
        authHeaders,
      ),
      internalAppRequest(
        state,
        publicHost,
        "POST",
        "/api/alert-severity/get-list?limit=10&skip=0",
        { query: {}, select: { name: true, order: true } },
        authHeaders,
      ),
    ]);

    const statuses = extractArray<Record<string, unknown>>(msRes);
    const operational = statuses.find((s) => s.isOperationalState === true);
    const offline =
      statuses.find((s) => s.isOfflineState === true) ||
      statuses.find((s) => !s.isOperationalState);
    const incSev = extractArray<Record<string, unknown>>(incSevRes)[0];
    const alertSev = extractArray<Record<string, unknown>>(alertSevRes)[0];

    if (!operational?._id || !offline?._id || !incSev?._id || !alertSev?._id) {
      sendJson(res, 500, { error: "Project monitor statuses or severities are not initialized." });
      return;
    }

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
    const { stdout: stepsJsonStr } = await runCommand(state.runtimeNodeBin, [
      "-e",
      buildStepsScript,
      state.runtimeOneuptimeDir,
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
      state,
      publicHost,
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
      sendJson(res, monRes.status >= 400 ? monRes.status : 500, {
        error: `Failed to create monitor (${monRes.status}): ${monRes.text}`,
      });
      return;
    }

    sendJson(res, 200, {
      projectId,
      monitorId,
      name,
      url: targetUrl,
      createIncidentOnFailure,
    });
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
}

export async function handleActionCreateStatusPage(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  state: StackState,
  publicHost: string,
): Promise<void> {
  try {
    const cookie = req.headers.cookie || "";
    if (!cookie) {
      sendJson(res, 401, {
        error: "Please sign in to OneUptime first before creating a status page.",
      });
      return;
    }

    const body = parseJsonBody<{
      name?: string;
      description?: string;
      projectId?: string;
      monitorIds?: string[];
      isPublic?: boolean;
    }>(await readRequestBody(req));
    if (!body) {
      sendJson(res, 400, { error: "Invalid JSON body" });
      return;
    }

    const name = (body.name || "").trim();
    if (!name) {
      sendJson(res, 400, { error: "Missing required field: name" });
      return;
    }

    const projectId = await resolveProjectIdForCookie(
      state,
      publicHost,
      cookie,
      body.projectId?.trim(),
      true,
    );
    const authHeaders = { Cookie: cookie, projectid: projectId };

    const spRes = await internalAppRequest(
      state,
      publicHost,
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
      sendJson(res, spRes.status >= 400 ? spRes.status : 500, {
        error: `Failed to create status page (${spRes.status}): ${spRes.text}`,
      });
      return;
    }

    const monListRes = await internalAppRequest(
      state,
      publicHost,
      "POST",
      "/api/monitor/get-list?limit=100&skip=0",
      { query: {}, select: { _id: true, name: true } },
      authHeaders,
    );
    const allMonitors = extractArray<{ _id?: string; name?: string }>(monListRes);
    const targetMonitors =
      Array.isArray(body.monitorIds) && body.monitorIds.length > 0
        ? allMonitors.filter((m) => m._id && body.monitorIds!.includes(m._id))
        : allMonitors;

    let attachedMonitorCount = 0;
    for (const m of targetMonitors) {
      if (!m._id) continue;
      const attachRes = await internalAppRequest(
        state,
        publicHost,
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
      if (attachRes.status === 200) attachedMonitorCount++;
    }

    const pagePath = `/status-page/${statusPageId}`;
    sendJson(res, 200, {
      projectId,
      statusPageId,
      name,
      path: pagePath,
      url: `http://${publicHost}${pagePath}`,
      attachedMonitorCount,
    });
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
}
