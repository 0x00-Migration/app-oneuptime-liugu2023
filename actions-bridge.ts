// ES module served at /__acde/actions-bridge.mjs and loaded on both the startup page and
// every OneUptime page. Registers Dopame OS acde:actions handlers so the system agent can
// invoke core OneUptime capabilities directly via natural language.

export const ACTIONS_BRIDGE_MJS = `async function waitUntilReady(call) {
  for (let i = 0; i < 180; i++) {
    if (call && call.signal && call.signal.aborted) {
      throw new Error('Action cancelled');
    }
    try {
      const r = await fetch('/__acde/status', { cache: 'no-store', signal: call && call.signal });
      if (r.ok) {
        const d = await r.json();
        if (d && d.ready) return;
        if (d && d.phase === 'failed') {
          throw new Error(d.error || 'OneUptime backend failed to start');
        }
        if (call && typeof call.progress === 'function') {
          call.progress(Math.min(0.8, 0.1 + i * 0.01), d && d.phase ? 'Waiting for OneUptime: ' + d.phase : 'Starting OneUptime...');
        }
      }
    } catch (err) {
      if (call && call.signal && call.signal.aborted) throw err;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('Timed out waiting for OneUptime services to become ready');
}

async function callBackendJson(path, options, call) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    cache: 'no-store',
    signal: call && call.signal,
    ...options,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  return { ok: res.ok, status: res.status, json, text };
}

async function registerActions() {
  if (window.__ONEUPTIME_ACDE_ACTIONS_REGISTERED__) return;
  let mod = null;
  try {
    mod = await import('acde:actions');
  } catch {
    // Running outside Dopame OS / acdev 2.x runtime (e.g. plain browser or acdev 0.1.x).
    return;
  }
  const actions = mod && (mod.actions || mod.default);
  if (!actions || typeof actions.handle !== 'function') return;
  window.__ONEUPTIME_ACDE_ACTIONS_REGISTERED__ = true;

  // 1. create_http_monitor
  actions.handle('create_http_monitor', async (args, call) => {
    if (!args || typeof args !== 'object') {
      return { error: { code: 'bad_args', message: 'Arguments must be an object' } };
    }
    const name = typeof args.name === 'string' ? args.name.trim() : '';
    if (!name) {
      return { error: { code: 'bad_args', message: 'Missing required string parameter: name' } };
    }
    if (args.url !== undefined && (typeof args.url !== 'string' || (args.url.trim() && !/^https?:\\/\\//i.test(args.url.trim())))) {
      return { error: { code: 'bad_args', message: 'Parameter url must start with http:// or https://' } };
    }
    if (args.method !== undefined && !['GET', 'POST', 'HEAD'].includes(String(args.method).toUpperCase())) {
      return { error: { code: 'bad_args', message: 'Parameter method must be GET, POST, or HEAD' } };
    }
    if (args.createIncidentOnFailure !== undefined && typeof args.createIncidentOnFailure !== 'boolean') {
      return { error: { code: 'bad_args', message: 'Parameter createIncidentOnFailure must be boolean' } };
    }
    try {
      await waitUntilReady(call);
      const r = await callBackendJson(
        '/__acde/actions/create-http-monitor',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name,
            url: typeof args.url === 'string' ? args.url.trim() : '',
            method: typeof args.method === 'string' ? args.method.toUpperCase() : 'GET',
            projectId: typeof args.projectId === 'string' ? args.projectId.trim() : undefined,
            monitoringInterval: typeof args.monitoringInterval === 'string' ? args.monitoringInterval.trim() : undefined,
            createIncidentOnFailure: args.createIncidentOnFailure !== false,
          }),
        },
        call,
      );
      if (!r.ok || !r.json || r.json.error) {
        return {
          error: {
            code: r.status === 401 ? 'unauthorized' : 'failed',
            message: (r.json && r.json.error) || r.text || ('HTTP ' + r.status),
          },
        };
      }
      return { ok: true, output: r.json };
    } catch (err) {
      return { error: { code: 'failed', message: err instanceof Error ? err.message : String(err) } };
    }
  });

  // 2. create_status_page
  actions.handle('create_status_page', async (args, call) => {
    if (!args || typeof args !== 'object') {
      return { error: { code: 'bad_args', message: 'Arguments must be an object' } };
    }
    const name = typeof args.name === 'string' ? args.name.trim() : '';
    if (!name) {
      return { error: { code: 'bad_args', message: 'Missing required string parameter: name' } };
    }
    if (args.monitorIds !== undefined && (!Array.isArray(args.monitorIds) || args.monitorIds.some((id) => typeof id !== 'string'))) {
      return { error: { code: 'bad_args', message: 'Parameter monitorIds must be an array of strings' } };
    }
    try {
      await waitUntilReady(call);
      const r = await callBackendJson(
        '/__acde/actions/create-status-page',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name,
            description: typeof args.description === 'string' ? args.description : '',
            projectId: typeof args.projectId === 'string' ? args.projectId.trim() : undefined,
            monitorIds: Array.isArray(args.monitorIds) ? args.monitorIds : undefined,
            isPublic: args.isPublic !== false,
          }),
        },
        call,
      );
      if (!r.ok || !r.json || r.json.error) {
        return {
          error: {
            code: r.status === 401 ? 'unauthorized' : 'failed',
            message: (r.json && r.json.error) || r.text || ('HTTP ' + r.status),
          },
        };
      }
      if (args.openInWindow === true && r.json.path) {
        setTimeout(() => {
          window.location.href = r.json.path;
        }, 50);
      }
      return { ok: true, output: r.json };
    } catch (err) {
      return { error: { code: 'failed', message: err instanceof Error ? err.message : String(err) } };
    }
  });

  // 3. set_test_endpoint_mode
  actions.handle('set_test_endpoint_mode', async (args, call) => {
    if (!args || typeof args !== 'object') {
      return { error: { code: 'bad_args', message: 'Arguments must be an object' } };
    }
    const statusCode = Number(args.statusCode);
    if (!Number.isInteger(statusCode) || statusCode < 100 || statusCode > 599) {
      return { error: { code: 'bad_args', message: 'statusCode must be an integer between 100 and 599' } };
    }
    const delayMs = args.delayMs !== undefined ? Number(args.delayMs) : 0;
    if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 30000) {
      return { error: { code: 'bad_args', message: 'delayMs must be an integer between 0 and 30000' } };
    }
    try {
      await waitUntilReady(call);
      const r = await callBackendJson(
        '/__acde/test-endpoint',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            statusCode,
            delayMs,
            resetHits: args.resetHits === true,
          }),
        },
        call,
      );
      if (!r.ok || !r.json || r.json.error) {
        return { error: { code: 'failed', message: (r.json && r.json.error) || r.text || ('HTTP ' + r.status) } };
      }
      return { ok: true, output: r.json };
    } catch (err) {
      return { error: { code: 'failed', message: err instanceof Error ? err.message : String(err) } };
    }
  });

  // 4. get_observability_report
  actions.handle('get_observability_report', async (args, call) => {
    if (args !== undefined && args !== null && typeof args !== 'object') {
      return { error: { code: 'bad_args', message: 'Arguments must be an object' } };
    }
    try {
      await waitUntilReady(call);
      const projectId = args && typeof args.projectId === 'string' ? args.projectId.trim() : '';
      const q = projectId ? ('?projectId=' + encodeURIComponent(projectId)) : '';
      const r = await callBackendJson('/__acde/export-report' + q, { method: 'GET' }, call);
      if (!r.ok || !r.json || r.json.error) {
        return {
          error: {
            code: r.status === 401 ? 'unauthorized' : 'failed',
            message: (r.json && r.json.error) || r.text || ('HTTP ' + r.status),
          },
        };
      }
      return { ok: true, output: r.json };
    } catch (err) {
      return { error: { code: 'failed', message: err instanceof Error ? err.message : String(err) } };
    }
  });

  // 5. run_quick_probe
  actions.handle('run_quick_probe', async (args, call) => {
    if (args !== undefined && args !== null && typeof args !== 'object') {
      return { error: { code: 'bad_args', message: 'Arguments must be an object' } };
    }
    const method = args && typeof args.method === 'string' ? args.method.toUpperCase() : 'GET';
    if (!['GET', 'HEAD', 'POST'].includes(method)) {
      return { error: { code: 'bad_args', message: 'method must be GET, HEAD, or POST' } };
    }
    try {
      await waitUntilReady(call);
      let url = args && typeof args.url === 'string' ? args.url.trim() : '';
      if (!url) {
        const te = await callBackendJson('/__acde/test-endpoint', { method: 'GET' }, call);
        url = (te.json && te.json.url) || '';
      }
      if (!url || !/^https?:\\/\\//i.test(url)) {
        return { error: { code: 'bad_args', message: 'Valid http:// or https:// url is required' } };
      }
      const r = await callBackendJson(
        '/__acde/quick-probe',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url, method }),
        },
        call,
      );
      if (!r.ok || !r.json || r.json.error) {
        return { error: { code: 'failed', message: (r.json && r.json.error) || r.text || ('HTTP ' + r.status) } };
      }
      return { ok: true, output: { url, ...r.json } };
    } catch (err) {
      return { error: { code: 'failed', message: err instanceof Error ? err.message : String(err) } };
    }
  });
}

void registerActions();
`;
