// Local static ES module served at /acde-actions-bridge.js (.acde/web/acde-actions-bridge.js)
// and loaded on both the startup page and every OneUptime page.
// libacde requires ES modules (<script type="module">) to be local static files under .acde/web/.
import { actions } from "acde:actions";

function isAbortError(err, call) {
  return Boolean(
    (call && call.signal && call.signal.aborted) ||
      (err && (err.name === "AbortError" || err.code === "cancelled")),
  );
}

function errorResult(err, call) {
  if (isAbortError(err, call)) {
    return { error: { code: "cancelled", message: "Action cancelled" } };
  }
  return {
    error: { code: "failed", message: err instanceof Error ? err.message : String(err) },
  };
}

async function waitUntilReady(call) {
  for (let i = 0; i < 600; i++) {
    if (call && call.signal && call.signal.aborted) {
      const err = new Error("Action cancelled");
      err.code = "cancelled";
      throw err;
    }
    try {
      const r = await fetch("/__acde/status", {
        cache: "no-store",
        signal: call && call.signal,
      });
      if (r.ok) {
        const d = await r.json();
        if (d && d.ready) {
          if (call && typeof call.progress === "function") {
            call.progress(0.85, "OneUptime ready, executing action...");
          }
          return;
        }
        if (d && d.phase === "failed") {
          throw new Error(d.error || "OneUptime backend failed to start");
        }
        if (call && typeof call.progress === "function") {
          call.progress(
            Math.min(0.8, 0.1 + i * 0.006),
            d && d.phase ? "Waiting for OneUptime: " + d.phase : "Starting OneUptime...",
          );
        }
      }
    } catch (err) {
      if (isAbortError(err, call)) throw err;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("Timed out waiting for OneUptime services to become ready");
}

async function callBackendJson(path, options, call) {
  const res = await fetch(path, {
    credentials: "same-origin",
    cache: "no-store",
    signal: call && call.signal,
    ...options,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // Non-JSON response
  }
  return { ok: res.ok, status: res.status, json, text };
}

function navigateApp(targetPath) {
  if (typeof window.__ONEUPTIME_NAVIGATE_FRAME__ === "function") {
    window.__ONEUPTIME_NAVIGATE_FRAME__(targetPath);
    return;
  }
  const frame = document.getElementById("ou-frame");
  if (frame && frame.tagName === "IFRAME") {
    frame.src = targetPath;
    return;
  }
  window.location.href = targetPath;
}

if (
  window === window.top &&
  !window.__ONEUPTIME_ACDE_ACTIONS_REGISTERED__ &&
  actions &&
  typeof actions.handle === "function"
) {
  window.__ONEUPTIME_ACDE_ACTIONS_REGISTERED__ = true;
  window.__ONEUPTIME_ACTIVE_ACTIONS__ = 0;

  function withActiveAction(fn) {
    return async (args, call) => {
      window.__ONEUPTIME_ACTIVE_ACTIONS__ = (window.__ONEUPTIME_ACTIVE_ACTIONS__ || 0) + 1;
      try {
        return await fn(args, call);
      } finally {
        window.__ONEUPTIME_ACTIVE_ACTIONS__ = Math.max(
          0,
          (window.__ONEUPTIME_ACTIVE_ACTIONS__ || 1) - 1,
        );
      }
    };
  }

  // 1. register_or_login
  actions.handle("register_or_login", withActiveAction(async (args, call) => {
    if (!args || typeof args !== "object") {
      return { error: { code: "bad_args", message: "Arguments must be an object" } };
    }
    const email = typeof args.email === "string" ? args.email.trim() : "";
    const password = typeof args.password === "string" ? args.password : "";
    const name = typeof args.name === "string" && args.name.trim() ? args.name.trim() : "OneUptime User";
    const companyName =
      typeof args.companyName === "string" && args.companyName.trim()
        ? args.companyName.trim()
        : "OneUptime Local";
    const mode = typeof args.mode === "string" ? args.mode.toLowerCase() : "auto";
    if (!email || !email.includes("@")) {
      return { error: { code: "bad_args", message: "Valid email is required" } };
    }
    if (password.length < 8) {
      return { error: { code: "bad_args", message: "Password must be at least 8 characters" } };
    }
    if (!["auto", "register", "login"].includes(mode)) {
      return { error: { code: "bad_args", message: "mode must be auto, register, or login" } };
    }
    try {
      await waitUntilReady(call);
      let performed = "login";
      if (mode === "register" || mode === "auto") {
        const reg = await callBackendJson(
          "/identity/signup",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              data: {
                email: { _type: "Email", value: email },
                password: { _type: "HashedString", value: password },
                name: { _type: "Name", value: name },
                companyName,
              },
            }),
          },
          call,
        );
        if (reg.ok) {
          performed = "register";
        } else if (mode === "register") {
          return {
            error: {
              code: "failed",
              message: (reg.json && reg.json.message) || reg.text || "Signup failed: HTTP " + reg.status,
            },
          };
        }
      }

      const login = await callBackendJson(
        "/identity/login",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            data: {
              email: { _type: "Email", value: email },
              password: { _type: "HashedString", value: password },
            },
          }),
        },
        call,
      );
      if (!login.ok) {
        return {
          error: {
            code: "unauthorized",
            message: (login.json && login.json.message) || login.text || "Login failed: HTTP " + login.status,
          },
        };
      }
      if (args.navigateToDashboard !== false) {
        window.__ONEUPTIME_ACTION_NAVIGATING__ = true;
        setTimeout(() => {
          navigateApp("/dashboard/");
        }, 80);
      }
      return { ok: true, output: { email, action: performed, loggedIn: true } };
    } catch (err) {
      return errorResult(err, call);
    }
  }));

  // 2. create_http_monitor
  actions.handle("create_http_monitor", withActiveAction(async (args, call) => {
    if (!args || typeof args !== "object") {
      return { error: { code: "bad_args", message: "Arguments must be an object" } };
    }
    const name = typeof args.name === "string" ? args.name.trim() : "";
    if (!name) {
      return { error: { code: "bad_args", message: "Missing required string parameter: name" } };
    }
    if (
      args.url !== undefined &&
      (typeof args.url !== "string" || (args.url.trim() && !/^https?:\/\//i.test(args.url.trim())))
    ) {
      return { error: { code: "bad_args", message: "Parameter url must start with http:// or https://" } };
    }
    if (args.method !== undefined && !["GET", "POST", "HEAD"].includes(String(args.method).toUpperCase())) {
      return { error: { code: "bad_args", message: "Parameter method must be GET, POST, or HEAD" } };
    }
    if (args.createIncidentOnFailure !== undefined && typeof args.createIncidentOnFailure !== "boolean") {
      return { error: { code: "bad_args", message: "Parameter createIncidentOnFailure must be boolean" } };
    }
    try {
      await waitUntilReady(call);
      const r = await callBackendJson(
        "/__acde/actions/create-http-monitor",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name,
            url: typeof args.url === "string" ? args.url.trim() : "",
            method: typeof args.method === "string" ? args.method.toUpperCase() : "GET",
            projectId: typeof args.projectId === "string" ? args.projectId.trim() : undefined,
            monitoringInterval:
              typeof args.monitoringInterval === "string" ? args.monitoringInterval.trim() : undefined,
            createIncidentOnFailure: args.createIncidentOnFailure !== false,
          }),
        },
        call,
      );
      if (!r.ok || !r.json || r.json.error) {
        return {
          error: {
            code: r.status === 401 ? "unauthorized" : "failed",
            message: (r.json && r.json.error) || r.text || "HTTP " + r.status,
          },
        };
      }
      return { ok: true, output: r.json };
    } catch (err) {
      return errorResult(err, call);
    }
  }));

  // 3. create_status_page
  actions.handle("create_status_page", withActiveAction(async (args, call) => {
    if (!args || typeof args !== "object") {
      return { error: { code: "bad_args", message: "Arguments must be an object" } };
    }
    const name = typeof args.name === "string" ? args.name.trim() : "";
    if (!name) {
      return { error: { code: "bad_args", message: "Missing required string parameter: name" } };
    }
    if (
      args.monitorIds !== undefined &&
      (!Array.isArray(args.monitorIds) || args.monitorIds.some((id) => typeof id !== "string"))
    ) {
      return { error: { code: "bad_args", message: "Parameter monitorIds must be an array of strings" } };
    }
    try {
      await waitUntilReady(call);
      const r = await callBackendJson(
        "/__acde/actions/create-status-page",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name,
            description: typeof args.description === "string" ? args.description : "",
            projectId: typeof args.projectId === "string" ? args.projectId.trim() : undefined,
            monitorIds: Array.isArray(args.monitorIds) ? args.monitorIds : undefined,
            isPublic: args.isPublic !== false,
          }),
        },
        call,
      );
      if (!r.ok || !r.json || r.json.error) {
        return {
          error: {
            code: r.status === 401 ? "unauthorized" : "failed",
            message: (r.json && r.json.error) || r.text || "HTTP " + r.status,
          },
        };
      }
      if (args.openInWindow === true && r.json.path) {
        window.__ONEUPTIME_ACTION_NAVIGATING__ = true;
        setTimeout(() => {
          navigateApp(r.json.path);
        }, 80);
      }
      return { ok: true, output: r.json };
    } catch (err) {
      return errorResult(err, call);
    }
  }));

  // 4. set_test_endpoint_mode
  actions.handle("set_test_endpoint_mode", withActiveAction(async (args, call) => {
    if (!args || typeof args !== "object") {
      return { error: { code: "bad_args", message: "Arguments must be an object" } };
    }
    const statusCode = Number(args.statusCode);
    if (!Number.isInteger(statusCode) || statusCode < 100 || statusCode > 599) {
      return { error: { code: "bad_args", message: "statusCode must be an integer between 100 and 599" } };
    }
    const delayMs = args.delayMs !== undefined ? Number(args.delayMs) : 0;
    if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 30000) {
      return { error: { code: "bad_args", message: "delayMs must be an integer between 0 and 30000" } };
    }
    try {
      await waitUntilReady(call);
      const r = await callBackendJson(
        "/__acde/test-endpoint",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            statusCode,
            delayMs,
            resetHits: args.resetHits === true,
          }),
        },
        call,
      );
      if (!r.ok || !r.json || r.json.error) {
        return {
          error: { code: "failed", message: (r.json && r.json.error) || r.text || "HTTP " + r.status },
        };
      }
      return { ok: true, output: r.json };
    } catch (err) {
      return errorResult(err, call);
    }
  }));

  // 5. get_observability_report
  actions.handle("get_observability_report", withActiveAction(async (args, call) => {
    if (args !== undefined && args !== null && typeof args !== "object") {
      return { error: { code: "bad_args", message: "Arguments must be an object" } };
    }
    try {
      await waitUntilReady(call);
      const projectId = args && typeof args.projectId === "string" ? args.projectId.trim() : "";
      const q = projectId ? "?projectId=" + encodeURIComponent(projectId) : "";
      const r = await callBackendJson("/__acde/export-report" + q, { method: "GET" }, call);
      if (!r.ok || !r.json || r.json.error) {
        return {
          error: {
            code: r.status === 401 ? "unauthorized" : "failed",
            message: (r.json && r.json.error) || r.text || "HTTP " + r.status,
          },
        };
      }
      return { ok: true, output: r.json };
    } catch (err) {
      return errorResult(err, call);
    }
  }));

  // 6. run_quick_probe
  actions.handle("run_quick_probe", withActiveAction(async (args, call) => {
    if (args !== undefined && args !== null && typeof args !== "object") {
      return { error: { code: "bad_args", message: "Arguments must be an object" } };
    }
    const method = args && typeof args.method === "string" ? args.method.toUpperCase() : "GET";
    if (!["GET", "HEAD", "POST"].includes(method)) {
      return { error: { code: "bad_args", message: "method must be GET, HEAD, or POST" } };
    }
    try {
      await waitUntilReady(call);
      let url = args && typeof args.url === "string" ? args.url.trim() : "";
      if (!url) {
        const te = await callBackendJson("/__acde/test-endpoint", { method: "GET" }, call);
        url = (te.json && te.json.url) || "";
      }
      if (!url || !/^https?:\/\//i.test(url)) {
        return { error: { code: "bad_args", message: "Valid http:// or https:// url is required" } };
      }
      const r = await callBackendJson(
        "/__acde/quick-probe",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url, method }),
        },
        call,
      );
      if (!r.ok || !r.json || r.json.error) {
        return {
          error: { code: "failed", message: (r.json && r.json.error) || r.text || "HTTP " + r.status },
        };
      }
      return { ok: true, output: { url, ...r.json } };
    } catch (err) {
      return errorResult(err, call);
    }
  }));
}
