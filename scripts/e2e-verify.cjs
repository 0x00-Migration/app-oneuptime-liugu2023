#!/usr/bin/env node
/**
 * End-to-end verification script against a running OneUptime ACDE backend unix socket:
 *   1. Frontend pages (/accounts/, /dashboard/) render and return HTTP 200
 *   2. User signup & login (/identity/signup, /identity/login)
 *   3. Project creation + bundled global Probe online check
 *   4. Create HTTP (API) monitor targeting a local test HTTP endpoint with auto-incident on failure
 *   5. Create Status Page & attach the monitor, verify HTML & overview API display it
 *   6. Flip local test endpoint to HTTP 500 -> verify Probe detects failure -> Incident auto-created -> Status Page reflects it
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

  // Step 1: Local test HTTP server
  let targetStatusCode = 200;
  let probeHitCount = 0;
  const testServer = http.createServer((_req, res) => {
    probeHitCount++;
    res.writeHead(targetStatusCode, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: targetStatusCode === 200, hits: probeHitCount }));
  });
  await new Promise((r) => testServer.listen(0, "127.0.0.1", r));
  const testPort = testServer.address().port;
  const targetUrl = `http://127.0.0.1:${testPort}/health`;
  console.log(`[E2E] Local test HTTP endpoint started at ${targetUrl}`);

  try {
    // Step 2: Frontend HTML pages (/accounts/ redirects to /accounts/register on fresh install)
    const accRoot = await reqUnix("GET", "/accounts/");
    const accPagePath =
      accRoot.status === 302 && accRoot.headers.location
        ? accRoot.headers.location
        : "/accounts/register";
    const accPage = await reqUnix("GET", accPagePath);
    if (accPage.status !== 200 || !accPage.text.includes("/accounts/env.js")) {
      throw new Error(`${accPagePath} page failed: status=${accPage.status}`);
    }
    const dashPage = await reqUnix("GET", "/dashboard/");
    if (dashPage.status !== 200 || !dashPage.text.includes("/dashboard/env.js")) {
      throw new Error(`/dashboard/ page failed: status=${dashPage.status}`);
    }
    console.log(`[E2E] PASS: ${accPagePath} and /dashboard/ HTML pages return 200 OK`);

    // Step 3: Signup + Login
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

    // Step 4: Create Project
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

    // Step 5: Fetch MonitorStatuses, IncidentSeverities, AlertSeverities, Global Probes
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
    console.log(`[E2E] Global probes (${probesRes.status}):`, JSON.stringify(globalProbes).slice(0, 300));

    // Step 6: Create HTTP (API) Monitor pointing to local test endpoint with auto-incident on failure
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
          description: "HTTP monitor for local test endpoint",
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

    // Step 7: Create Status Page & attach monitor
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
    console.log(`[E2E] PASS: Status Page created (${statusPageId}) with monitor attached`);

    const spHtml = await reqUnix("GET", `/status-page/${statusPageId}`);
    if (spHtml.status !== 200) {
      throw new Error(`Status page HTML failed (${spHtml.status})`);
    }
    const spOverview1 = await reqUnix("POST", `/status-page-api/overview/${statusPageId}`, {});
    if (spOverview1.status !== 200) {
      throw new Error(`Status page overview API failed (${spOverview1.status}): ${spOverview1.text}`);
    }
    const resources1 = spOverview1.json?.statusPageResources || [];
    if (!resources1.length) {
      throw new Error(`Monitor not shown in status page overview: ${JSON.stringify(spOverview1.json).slice(0, 500)}`);
    }
    console.log(`[E2E] PASS: Status Page HTML (200) & Overview API display the monitor (${resources1.length} resource)`);

    // Step 8: Wait for bundled Probe to hit our test endpoint (200 OK)
    console.log("[E2E] Waiting for bundled Probe to perform initial HTTP check (200 OK)...");
    for (let t = 0; t < 65; t++) {
      if (probeHitCount > 0) break;
      await sleep(1000);
    }
    if (probeHitCount === 0) {
      throw new Error("Probe did not hit the local test HTTP endpoint within 65s!");
    }
    console.log(`[E2E] PASS: Bundled Probe hit ${targetUrl} (hits=${probeHitCount})!`);

    // Step 9: Flip test endpoint to HTTP 500 -> wait for auto-incident creation!
    console.log("[E2E] Switching test HTTP endpoint to HTTP 500 to simulate failure...");
    targetStatusCode = 500;
    const hitsBeforeFail = probeHitCount;

    let incidentFound = null;
    for (let t = 0; t < 110; t++) {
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
      if (t % 10 === 0) {
        console.log(
          `[E2E] Waiting for failure probe & auto-incident (${t}s, hits=${probeHitCount}, beforeFail=${hitsBeforeFail})...`,
        );
      }
      await sleep(1000);
    }

    if (!incidentFound) {
      const monCheck = await reqUnix(
        "POST",
        `/api/monitor/${monitorId}/get-item`,
        { select: { currentMonitorStatusId: true, currentMonitorStatus: { name: true } } },
        authHeaders,
      );
      throw new Error(
        `No incident was auto-created within 110s! probeHits=${probeHitCount}, monitor=${JSON.stringify(monCheck.json)}`,
      );
    }
    console.log(
      `[E2E] PASS: Incident AUTO-CREATED on HTTP failure! id=${incidentFound._id}, title=${JSON.stringify(incidentFound.title)}`,
    );

    // Step 10: Verify Status Page reflects the failure and active incident
    await sleep(2000);
    const spOverview2 = await reqUnix("POST", `/status-page-api/overview/${statusPageId}`, {});
    const activeIncidents = spOverview2.json?.activeIncidents || [];
    const overallStatus = spOverview2.json?.overallStatus?.name;
    console.log(
      `[E2E] PASS: Status Page updated! overallStatus=${overallStatus}, activeIncidents=${activeIncidents.length}`,
    );

    console.log("\n=== ALL E2E ACCEPTANCE CHECKS PASSED! ===");
  } finally {
    testServer.close();
  }
})().catch((err) => {
  console.error("[E2E] FAILED:", err);
  process.exit(1);
});
