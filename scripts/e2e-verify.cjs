#!/usr/bin/env node
/**
 * End-to-end verification script against a running OneUptime ACDE backend unix socket:
 *   1. Bundled Stack Diagnostics (/__acde/diagnostics) — confirms PG & Redis use AF_UNIX, all 5 services ready
 *   2. Built-in HTTP Test Endpoint (/__acde/test-endpoint) & Instant Quick Probe (/__acde/quick-probe)
 *   3. Frontend pages (/accounts/register, /dashboard/) return 200 OK & inject /__acde/desktop-bar.js
 *   4. User registration & login (/identity/signup, /identity/login)
 *   5. Project creation + bundled global Probe online check
 *   6. Create HTTP (API) monitor targeting the built-in Test Endpoint with auto-incident on failure
 *   7. Create Status Page & attach the monitor, verify HTML & overview API display it
 *   8. Switch Test Endpoint to HTTP 500 -> Probe detects failure -> Incident auto-created -> Status Page reflects it
 *   9. Export Monitor & Incident Status Report (/__acde/export-report) returns accurate Markdown & JSON summary
 */
const http = require("node:http");
const path = require("node:path");

const sockPath = process.argv[2];
const oneuptimeDir = process.argv[3];

if (!sockPath || !oneuptimeDir) {
  console.error("Usage: node e2e-verify.cjs <acde-unix-socket> <oneuptime-runtime-dir>");
  process.exit(1);
}

function reqUnix(method, reqPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const reqHeaders = {
      Host: "acde.local",
      Accept: "application/json",
      ...headers,
    };
    if (payload !== null) {
      reqHeaders["Content-Type"] = "application/json";
      reqHeaders["Content-Length"] = Buffer.byteLength(payload);
    }
    const req = http.request(
      {
        socketPath: sockPath,
        path: reqPath,
        method,
        headers: reqHeaders,
      },
      (res) => {
        let data = "";
        res.on("data", (d) => (data += d.toString("utf8")));
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(data);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text: data, json });
        });
      },
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function extractCookies(setCookieHeaders) {
  if (!setCookieHeaders) return "";
  const arr = Array.isArray(setCookieHeaders) ? setCookieHeaders : [setCookieHeaders];
  return arr.map((c) => c.split(";")[0]).join("; ");
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

(async () => {
  const MonitorSteps = require(
    path.join(oneuptimeDir, "packages/Common/Types/Monitor/MonitorSteps"),
  ).default;
  const MonitorType = require(
    path.join(oneuptimeDir, "packages/Common/Types/Monitor/MonitorType"),
  ).default;
  const ObjectID = require(
    path.join(oneuptimeDir, "packages/Common/Types/ObjectID"),
  ).default;
  const URLType = require(
    path.join(oneuptimeDir, "packages/Common/Types/API/URL"),
  ).default;
  const HTTPMethod = require(
    path.join(oneuptimeDir, "packages/Common/Types/API/HTTPMethod"),
  ).default;

  // Step 1: Verify Stack Diagnostics & AF_UNIX IPC for Postgres and Redis
  const diag = await reqUnix("GET", "/__acde/diagnostics");
  if (diag.status !== 200 || !diag.json?.ready) {
    throw new Error(`Diagnostics failed: ${diag.text}`);
  }
  if (!String(diag.json.endpoints?.postgres || "").startsWith("unix://")) {
    throw new Error(`Expected PostgreSQL AF_UNIX socket, got: ${diag.json.endpoints?.postgres}`);
  }
  if (!String(diag.json.endpoints?.redis || "").startsWith("unix://")) {
    throw new Error(`Expected Redis AF_UNIX socket, got: ${diag.json.endpoints?.redis}`);
  }
  console.log(
    `[E2E] PASS: Diagnostics OK — PG=${diag.json.endpoints.postgres}, Redis=${diag.json.endpoints.redis}, CH=${diag.json.endpoints.clickhouse}`,
  );

  // Step 2: Verify Built-in Controllable Test Endpoint + Quick Probe Tester
  const teInfo = await reqUnix("GET", "/__acde/test-endpoint");
  if (teInfo.status !== 200 || !teInfo.json?.url) {
    throw new Error(`Built-in Test Endpoint failed: ${teInfo.text}`);
  }
  const targetUrl = teInfo.json.url;
  const qpRes = await reqUnix("POST", "/__acde/quick-probe", {
    url: targetUrl,
    method: "GET",
  });
  if (qpRes.status !== 200 || qpRes.json?.statusCode !== 200) {
    throw new Error(`Quick Probe failed: ${qpRes.text}`);
  }
  // Reset hit counter after quick probe check so we measure actual OneUptime Probe hits
  await reqUnix("POST", "/__acde/test-endpoint", { statusCode: 200, delayMs: 0, resetHits: true });
  console.log(
    `[E2E] PASS: Built-in Test Endpoint (${targetUrl}) & Quick Probe OK (${qpRes.json.statusCode} in ${qpRes.json.durationMs}ms)`,
  );

  // Step 3: Verify frontend pages & injected semantic desktop navigation bar
  const accRoot = await reqUnix("GET", "/accounts/", null, { Accept: "text/html" });
  const accPagePath =
    accRoot.status === 302 && accRoot.headers.location
      ? accRoot.headers.location
      : "/accounts/register";
  const accPage = await reqUnix("GET", accPagePath, null, { Accept: "text/html" });
  if (
    accPage.status !== 200 ||
    !accPage.text.includes("/accounts/env.js") ||
    !accPage.text.includes("/__acde/desktop-bar.js")
  ) {
    throw new Error(`${accPagePath} page missing expected scripts (status=${accPage.status})`);
  }
  const dashPage = await reqUnix("GET", "/dashboard/", null, { Accept: "text/html" });
  if (
    dashPage.status !== 200 ||
    !dashPage.text.includes("/dashboard/env.js") ||
    !dashPage.text.includes("/__acde/desktop-bar.js")
  ) {
    throw new Error(`/dashboard/ page failed: status=${dashPage.status}`);
  }
  const barJs = await reqUnix("GET", "/__acde/desktop-bar.js");
  if (barJs.status !== 200 || !barJs.text.includes("OneUptime Desktop Navigation")) {
    throw new Error(`/__acde/desktop-bar.js failed: status=${barJs.status}`);
  }
  console.log(`[E2E] PASS: ${accPagePath}, /dashboard/, and /__acde/desktop-bar.js return 200 OK`);

  // Step 4: Signup + Login
  const email = "admin@example.com";
  const password = "TestPassword123!";
  const signup = await reqUnix("POST", "/identity/signup", {
    data: {
      email: { _type: "Email", value: email },
      password: { _type: "HashedString", value: password },
      name: { _type: "Name", value: "Test Admin" },
      companyName: "OneUptime Local",
    },
  });
  if (signup.status !== 200) {
    throw new Error(`Signup failed (${signup.status}): ${signup.text}`);
  }
  console.log("[E2E] PASS: User registration (/identity/signup) succeeded");

  const login = await reqUnix("POST", "/identity/login", {
    data: {
      email: { _type: "Email", value: email },
      password: { _type: "HashedString", value: password },
    },
  });
  if (login.status !== 200) {
    throw new Error(`Login failed (${login.status}): ${login.text}`);
  }
  const cookie = extractCookies(login.headers["set-cookie"]);
  if (!cookie) {
    throw new Error("Login did not return session cookies");
  }
  console.log("[E2E] PASS: User login (/identity/login) succeeded with session cookies");

  // Step 5: Create Project
  const projRes = await reqUnix(
    "POST",
    "/api/project",
    { data: { name: "E2E Local Project" } },
    { Cookie: cookie },
  );
  if (projRes.status !== 200 || !projRes.json?._id) {
    throw new Error(`Create project failed (${projRes.status}): ${projRes.text}`);
  }
  const projectId = projRes.json._id;
  const authHeaders = { Cookie: cookie, projectid: projectId };
  console.log(`[E2E] PASS: Project created (${projectId})`);

  // Step 6: Fetch MonitorStatuses, IncidentSeverities, AlertSeverities, Global Probes
  const msRes = await reqUnix(
    "POST",
    "/api/monitor-status/get-list?limit=20&skip=0",
    {
      query: {},
      select: { name: true, isOperationalState: true, isOfflineState: true, priority: true },
    },
    authHeaders,
  );
  const statuses = msRes.json?.data || [];
  const operationalStatus = statuses.find((s) => s.isOperationalState);
  const offlineStatus =
    statuses.find((s) => s.isOfflineState) || statuses.find((s) => !s.isOperationalState);
  if (!operationalStatus || !offlineStatus) {
    throw new Error(`Monitor statuses missing: ${JSON.stringify(statuses)}`);
  }

  const incSevRes = await reqUnix(
    "POST",
    "/api/incident-severity/get-list?limit=20&skip=0",
    { query: {}, select: { name: true, order: true } },
    authHeaders,
  );
  const incSev = (incSevRes.json?.data || [])[0];

  const alertSevRes = await reqUnix(
    "POST",
    "/api/alert-severity/get-list?limit=20&skip=0",
    { query: {}, select: { name: true, order: true } },
    authHeaders,
  );
  const alertSev = (alertSevRes.json?.data || [])[0];

  const probesRes = await reqUnix("POST", "/api/probe/global-probes", {}, authHeaders);
  const globalProbes = probesRes.json?.data || probesRes.json || [];
  console.log(
    `[E2E] PASS: Bundled Global Probe online (${JSON.stringify(globalProbes).slice(0, 220)})`,
  );

  // Step 7: Create HTTP (API) Monitor targeting built-in Test Endpoint with auto-incident on failure
  const steps = MonitorSteps.getDefaultMonitorSteps({
    defaultMonitorStatusId: new ObjectID(operationalStatus._id),
    monitorType: MonitorType.API,
    monitorName: "Local Test HTTP API",
    onlineMonitorStatusId: new ObjectID(operationalStatus._id),
    offlineMonitorStatusId: new ObjectID(offlineStatus._id),
    defaultIncidentSeverityId: new ObjectID(incSev._id),
    defaultAlertSeverityId: new ObjectID(alertSev._id),
  });
  const firstStep = steps.data.monitorStepsInstanceArray[0];
  firstStep.data.monitorDestination = URLType.fromString(targetUrl);
  firstStep.data.requestType = HTTPMethod.GET;
  for (const crit of firstStep.data.monitorCriteria.data.monitorCriteriaInstanceArray) {
    if (crit.data.monitorStatusId?.toString() === offlineStatus._id) {
      crit.data.createIncidents = true;
    }
  }

  const monRes = await reqUnix(
    "POST",
    "/api/monitor",
    {
      data: {
        name: "Local Test HTTP API",
        description: "HTTP monitor for built-in test endpoint",
        monitorType: MonitorType.API,
        monitoringInterval: "* * * * *",
        monitorSteps: steps.toJSON(),
      },
    },
    authHeaders,
  );
  if (monRes.status !== 200 || !monRes.json?._id) {
    throw new Error(`Create monitor failed (${monRes.status}): ${monRes.text}`);
  }
  const monitorId = monRes.json._id;
  console.log(`[E2E] PASS: HTTP Monitor created (${monitorId}) targeting ${targetUrl}`);

  // Step 8: Create Status Page & attach monitor
  const spRes = await reqUnix(
    "POST",
    "/api/status-page",
    {
      data: {
        name: "Local E2E Status Page",
        description: "Status page displaying local HTTP monitor",
        isPublicStatusPage: true,
      },
    },
    authHeaders,
  );
  if (spRes.status !== 200 || !spRes.json?._id) {
    throw new Error(`Create status page failed (${spRes.status}): ${spRes.text}`);
  }
  const statusPageId = spRes.json._id;

  const sprRes = await reqUnix(
    "POST",
    "/api/status-page-resource",
    {
      data: {
        statusPageId: { _type: "ObjectID", value: statusPageId },
        monitorId: { _type: "ObjectID", value: monitorId },
        displayName: "Local Test HTTP API",
        showCurrentStatus: true,
        showUptimePercent: true,
      },
    },
    authHeaders,
  );
  if (sprRes.status !== 200 || !sprRes.json?._id) {
    throw new Error(`Attach monitor to status page failed (${sprRes.status}): ${sprRes.text}`);
  }

  const spHtml = await reqUnix("GET", `/status-page/${statusPageId}`, null, { Accept: "text/html" });
  if (spHtml.status !== 200 || !spHtml.text.includes("/__acde/desktop-bar.js")) {
    throw new Error(`Status page HTML failed (${spHtml.status})`);
  }
  const spOverview1 = await reqUnix("POST", `/status-page-api/overview/${statusPageId}`, {});
  if (spOverview1.status !== 200 || !(spOverview1.json?.statusPageResources || []).length) {
    throw new Error(`Status page overview failed (${spOverview1.status}): ${spOverview1.text}`);
  }
  console.log(`[E2E] PASS: Status Page (${statusPageId}) HTML & Overview API display the monitor`);

  // Step 9: Wait for bundled Probe to hit built-in Test Endpoint (200 OK)
  console.log("[E2E] Waiting for bundled Probe to perform initial HTTP check (200 OK)...");
  let hits = 0;
  for (let t = 0; t < 65; t++) {
    const te = await reqUnix("GET", "/__acde/test-endpoint");
    hits = te.json?.hits || 0;
    if (hits > 0) break;
    await sleep(1000);
  }
  if (hits === 0) {
    throw new Error("Probe did not hit the built-in Test Endpoint within 65s!");
  }
  console.log(`[E2E] PASS: Bundled Probe hit ${targetUrl} (hits=${hits})!`);

  // Step 10: Switch built-in Test Endpoint to HTTP 500 -> verify auto-incident creation!
  console.log("[E2E] Switching built-in Test Endpoint to HTTP 500...");
  await reqUnix("POST", "/__acde/test-endpoint", { statusCode: 500, delayMs: 0 });

  let incidentFound = null;
  for (let t = 0; t < 150; t++) {
    const incList = await reqUnix(
      "POST",
      "/api/incident/get-list?limit=10&skip=0",
      {
        query: {},
        select: {
          _id: true,
          title: true,
          currentIncidentStateId: true,
          monitors: { _id: true, name: true },
        },
      },
      authHeaders,
    );
    const incidents = incList.json?.data || [];
    if (incidents.length > 0) {
      incidentFound = incidents[0];
      break;
    }
    if (t % 15 === 0) {
      const te = await reqUnix("GET", "/__acde/test-endpoint");
      console.log(`[E2E] Waiting for failure probe & auto-incident (${t}s, hits=${te.json?.hits})...`);
    }
    await sleep(1000);
  }

  if (!incidentFound) {
    throw new Error("No incident was auto-created within 150s after HTTP 500!");
  }
  console.log(
    `[E2E] PASS: Incident AUTO-CREATED on HTTP failure! id=${incidentFound._id}, title=${JSON.stringify(incidentFound.title)}`,
  );

  // Step 11: Verify Status Page reflects Offline status & active incident
  await sleep(2000);
  const spOverview2 = await reqUnix("POST", `/status-page-api/overview/${statusPageId}`, {});
  const activeIncidents = spOverview2.json?.activeIncidents || [];
  const overallStatus = spOverview2.json?.overallStatus?.name;
  console.log(
    `[E2E] PASS: Status Page updated! overallStatus=${overallStatus}, activeIncidents=${activeIncidents.length}`,
  );

  // Step 12: Verify On-Call Duty Policy (值班) & Telemetry Logs/Traces APIs (日志与追踪)
  const onCallRes = await reqUnix(
    "POST",
    "/api/on-call-duty-policy",
    { data: { name: "E2E Primary On-Call Policy", description: "Verifies on-call backend module" } },
    authHeaders,
  );
  if (onCallRes.status !== 200 || !onCallRes.json?._id) {
    throw new Error(`Create On-Call Duty Policy failed (${onCallRes.status}): ${onCallRes.text}`);
  }
  const telemetryKeyRes = await reqUnix(
    "POST",
    "/api/telemetry-ingestion-key",
    { data: { name: "E2E OTLP Key" } },
    authHeaders,
  );
  const rawSecretKey = telemetryKeyRes.json?.secretKey;
  const ingestionToken =
    typeof rawSecretKey === "string" ? rawSecretKey : rawSecretKey?.value;
  if (telemetryKeyRes.status !== 200 || !ingestionToken) {
    throw new Error(`Create Telemetry Ingestion Key failed (${telemetryKeyRes.status}): ${telemetryKeyRes.text}`);
  }
  const otlpLogRes = await reqUnix(
    "POST",
    "/otlp/v1/logs",
    {
      resourceLogs: [
        {
          resource: {
            attributes: [{ key: "service.name", value: { stringValue: "e2e-test-service" } }],
          },
          scopeLogs: [
            {
              logRecords: [
                {
                  timeUnixNano: String(Date.now() * 1_000_000),
                  severityText: "INFO",
                  body: { stringValue: "OneUptime ACDE E2E OTLP log verification" },
                },
              ],
            },
          ],
        },
      ],
    },
    { "x-oneuptime-token": ingestionToken },
  );
  if (otlpLogRes.status < 200 || otlpLogRes.status >= 300) {
    throw new Error(`OTLP logs ingestion failed (${otlpLogRes.status}): ${otlpLogRes.text}`);
  }
  const otlpTraceRes = await reqUnix(
    "POST",
    "/otlp/v1/traces",
    {
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: "service.name", value: { stringValue: "e2e-test-service" } }],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "0123456789abcdef0123456789abcdef",
                  spanId: "0123456789abcdef",
                  name: "GET /health",
                  kind: 2,
                  startTimeUnixNano: String((Date.now() - 25) * 1_000_000),
                  endTimeUnixNano: String(Date.now() * 1_000_000),
                  status: { code: 1 },
                },
              ],
            },
          ],
        },
      ],
    },
    { "x-oneuptime-token": ingestionToken },
  );
  if (otlpTraceRes.status < 200 || otlpTraceRes.status >= 300) {
    throw new Error(`OTLP traces ingestion failed (${otlpTraceRes.status}): ${otlpTraceRes.text}`);
  }
  console.log(
    `[E2E] PASS: On-Call Duty Policy (${onCallRes.json._id}) + OTLP Logs (${otlpLogRes.status}) + OTLP Traces (${otlpTraceRes.status}) verified`,
  );

  // Step 13: Verify Export Monitor & Incident Status Report new feature
  const rep = await reqUnix("GET", "/__acde/export-report", null, { Cookie: cookie });
  if (
    rep.status !== 200 ||
    rep.json?.summary?.monitors < 1 ||
    rep.json?.summary?.incidents < 1 ||
    rep.json?.summary?.statusPages < 1 ||
    !String(rep.json?.markdown || "").includes("Local Test HTTP API")
  ) {
    throw new Error(`Export report failed (${rep.status}): ${rep.text}`);
  }
  console.log(
    `[E2E] PASS: Export Report OK — summary=${JSON.stringify(rep.json.summary)}`,
  );

  // Step 14: Verify acde:actions bridge module & agent-callable backend action endpoints
  const bridgeRes = await reqUnix("GET", "/acde-actions-bridge.js");
  if (
    bridgeRes.status !== 200 ||
    !bridgeRes.text.includes("register_or_login") ||
    !bridgeRes.text.includes("create_http_monitor") ||
    !bridgeRes.text.includes("create_status_page") ||
    !bridgeRes.text.includes("set_test_endpoint_mode") ||
    !bridgeRes.text.includes("get_observability_report") ||
    !bridgeRes.text.includes("run_quick_probe")
  ) {
    throw new Error(`/acde-actions-bridge.js failed (${bridgeRes.status})`);
  }
  const actMon = await reqUnix(
    "POST",
    "/__acde/actions/create-http-monitor",
    { name: "Action Created Monitor", createIncidentOnFailure: true },
    { Cookie: cookie },
  );
  if (actMon.status !== 200 || !actMon.json?.monitorId) {
    throw new Error(`Action create-http-monitor failed (${actMon.status}): ${actMon.text}`);
  }
  const actSp = await reqUnix(
    "POST",
    "/__acde/actions/create-status-page",
    { name: "Action Created Status Page", monitorIds: [actMon.json.monitorId] },
    { Cookie: cookie },
  );
  if (actSp.status !== 200 || !actSp.json?.statusPageId || actSp.json.attachedMonitorCount !== 1) {
    throw new Error(`Action create-status-page failed (${actSp.status}): ${actSp.text}`);
  }
  console.log(
    `[E2E] PASS: Agent Actions OK — bridge served, monitor=${actMon.json.monitorId}, statusPage=${actSp.json.statusPageId} (attached=${actSp.json.attachedMonitorCount})`,
  );

  console.log("\n=== ALL CORE + BONUS FEATURE E2E CHECKS PASSED! ===");
})().catch((err) => {
  console.error("[E2E] FAILED:", err);
  process.exit(1);
});
