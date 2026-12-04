import http from "node:http";
import net from "node:net";
import { pushLog } from "./process-utils";
import type { StackState } from "./types";

const ROUTE_PREFIX_REWRITES: ReadonlyArray<readonly [string, string]> = [
  ["/status-page-api/", "/api/status-page/"],
  ["/status-page-sso-api/", "/api/identity/status-page-sso/"],
  ["/status-page-oidc-api/", "/api/identity/status-page-oidc/"],
  ["/status-page-identity-api/", "/api/identity/status-page/"],
  ["/public-dashboard-api/", "/api/dashboard/"],
  ["/l/", "/api/short-link/redirect-to-shortlink/"],
];

const ROUTE_SEGMENT_REWRITES: ReadonlyArray<readonly [string, string]> = [
  ["/identity", "/api/identity"],
  ["/notification", "/api/notification"],
  ["/workers", "/api/workers"],
  ["/heartbeat", "/incoming-request"],
];

/**
 * Replicate OneUptime's Nginx route rewrites in-process so no standalone Nginx service is needed.
 */
export function rewritePathForApp(rawUrl: string): string {
  const qIdx = rawUrl.indexOf("?");
  const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
  const query = qIdx === -1 ? "" : rawUrl.slice(qIdx);

  let rewritten = pathname;
  for (const [from, to] of ROUTE_PREFIX_REWRITES) {
    if (pathname.startsWith(from)) {
      rewritten = to + pathname.slice(from.length);
      return rewritten + query;
    }
  }
  for (const [from, to] of ROUTE_SEGMENT_REWRITES) {
    if (pathname === from || pathname.startsWith(`${from}/`)) {
      rewritten = to + pathname.slice(from.length);
      return rewritten + query;
    }
  }
  if (
    (pathname === "/file" || pathname.startsWith("/file/")) &&
    !pathname.startsWith("/files/")
  ) {
    rewritten = `/api/file${pathname.slice("/file".length)}`;
  }

  return rewritten + query;
}

export function renderLoadingHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Starting OneUptime...</title>
  <script type="module" src="/acde-actions-bridge.js"></script>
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
      font-size: 11px; line-height: 1.45; min-height: 84px; max-height: 168px; overflow: hidden;
      white-space: pre-wrap; word-break: break-word;
    }
    body.app-mounted {
      display: block; padding: 0; overflow: hidden; background: #0f172a;
    }
    body.app-mounted .card { display: none; }
    #ou-frame {
      display: none; position: fixed; inset: 0; width: 100vw; height: 100vh;
      border: 0; background: #ffffff;
    }
    body.app-mounted #ou-frame { display: block; }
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
  <iframe id="ou-frame" title="OneUptime Application"></iframe>
  <script>
    let appMounted = false;
    function mountAppFrame(targetUrl) {
      const frame = document.getElementById('ou-frame');
      if (!frame) return;
      if (!appMounted) {
        appMounted = true;
        document.body.classList.add('app-mounted');
        frame.src = targetUrl || '/accounts/';
      } else if (targetUrl) {
        frame.src = targetUrl;
      }
    }
    window.__ONEUPTIME_NAVIGATE_FRAME__ = mountAppFrame;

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
          const lines = data.logs
            .map((l) => String(l || '').trim())
            .filter(Boolean)
            .slice(-7)
            .map((l) => (l.length > 96 ? l.slice(0, 93) + '...' : l));
          logsEl.textContent = lines.join('\\n');
        }
        if (data.ready) {
          // Mount OneUptime inside a full-viewport same-origin iframe instead of navigating
          // the top-level document so Dopame OS (acdes 1.2.3) never sends SIGTERM to restart
          // server.js on page navigation and acde:actions stays permanently registered.
          mountAppFrame('/accounts/');
          return;
        }
      } catch (e) {}
      setTimeout(poll, 1000);
    }
    poll();
  </script>
</body>
</html>`;
}

export function proxyHttpRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  state: StackState,
  publicHost: string,
): void {
  const rawUrl = req.url || "/";
  if (rawUrl === "/" || rawUrl === "/index.html") {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(renderLoadingHtml());
    return;
  }

  const targetPort = state.appTargetPort;
  if (!targetPort) {
    res.writeHead(503, { "Content-Type": "text/plain" });
    res.end("OneUptime is starting...");
    return;
  }

  const targetPath = rewritePathForApp(rawUrl);
  const headers: http.OutgoingHttpHeaders = { ...req.headers };
  delete headers["connection"];
  delete headers["keep-alive"];
  delete headers["proxy-connection"];
  headers.connection = "close";
  headers.host = publicHost;
  headers["x-forwarded-host"] = publicHost;
  headers["x-forwarded-proto"] = "http";
  headers["x-real-ip"] = req.socket.remoteAddress || "127.0.0.1";

  const noBody =
    req.method === "GET" ||
    req.method === "HEAD" ||
    req.readableEnded ||
    (req.headers["content-length"] === "0" && !req.headers["transfer-encoding"]);
  if (noBody) {
    delete headers["content-length"];
    delete headers["transfer-encoding"];
  }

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
      agent: false,
      timeout: 90_000,
    },
    (proxyRes) => {
      const respHeaders: http.IncomingHttpHeaders = { ...proxyRes.headers };
      delete respHeaders["connection"];
      delete respHeaders["keep-alive"];
      delete respHeaders["x-frame-options"];
      if (typeof respHeaders["content-security-policy"] === "string") {
        respHeaders["content-security-policy"] = respHeaders["content-security-policy"].replace(
          /frame-ancestors[^;]*(;|$)/gi,
          "frame-ancestors 'self'$1",
        );
      }
      if (typeof respHeaders.location === "string") {
        respHeaders.location = respHeaders.location.replace(
          new RegExp(`^http://127\\.0\\.0\\.1:${targetPort}(?=/|$)`),
          `http://${publicHost}`,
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
        proxyRes.on("error", () => {
          if (!res.headersSent) {
            res.writeHead(502, { "Content-Type": "text/plain" });
          }
          res.end("Bad Gateway");
        });
        proxyRes.on("end", () => {
          let html = Buffer.concat(chunks).toString("utf8");
          const actionsTag = '<script type="module" src="/acde-actions-bridge.js"></script>';
          const barTag = '<script src="/__acde/desktop-bar.js" defer></script>';
          // Inject acde:actions bridge at the VERY TOP of <head> (served locally from .acde/web/ by libacde)
          // so action handlers register immediately without being blocked by upstream <script src=".../env.js"> tags.
          if (/<head[^>]*>/i.test(html)) {
            html = html.replace(/<head[^>]*>/i, (m) => `${m}\n  ${actionsTag}`);
          } else if (html.includes("</head>")) {
            html = html.replace("</head>", `${actionsTag}</head>`);
          } else {
            html = actionsTag + html;
          }
          html = html.includes("</body>")
            ? html.replace("</body>", `${barTag}</body>`)
            : html + barTag;
          const outBuf = Buffer.from(html, "utf8");
          delete respHeaders["content-length"];
          delete respHeaders["transfer-encoding"];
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

  proxyReq.on("timeout", () => {
    proxyReq.destroy(new Error(`Upstream timeout for ${rawUrl}`));
  });
  proxyReq.on("error", (err) => {
    pushLog(state, "proxy", `HTTP proxy error for ${rawUrl}: ${err.message}`);
    if (!res.headersSent) {
      if (wantsHtml) {
        res.writeHead(503, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Retry-After": "3",
        });
        res.end(
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="3"><title>Reconnecting to OneUptime...</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0f172a;color:#e2e8f0;font-family:system-ui,sans-serif}.box{max-width:460px;padding:24px;border-radius:12px;background:#1e293b;border:1px solid #334155}h2{margin:0 0 8px;font-size:18px}p{margin:0;color:#94a3b8;font-size:13px;line-height:1.5}</style></head><body><div class="box"><h2>Reconnecting to OneUptime...</h2><p>The local OneUptime backend is temporarily busy or restarting. This page will refresh automatically in 3 seconds.</p></div></body></html>`,
        );
        return;
      }
      res.writeHead(502, { "Content-Type": "text/plain" });
    }
    res.end("Bad Gateway");
  });

  req.on("aborted", () => proxyReq.destroy());
  if (noBody) {
    proxyReq.end();
  } else {
    req.pipe(proxyReq);
  }
}

export function proxyUpgrade(
  req: http.IncomingMessage,
  socket: net.Socket,
  head: Buffer,
  state: StackState,
  publicHost: string,
): void {
  const targetPort = state.appTargetPort;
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
      rawHeaders.push(k.toLowerCase() === "host" ? `Host: ${publicHost}` : `${k}: ${v}`);
    }
    rawHeaders.push(`X-Forwarded-Host: ${publicHost}`);
    rawHeaders.push("X-Forwarded-Proto: http");
    const handshake =
      `${req.method || "GET"} ${targetPath} HTTP/${req.httpVersion}\r\n` +
      `${rawHeaders.join("\r\n")}\r\n\r\n`;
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
