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
  <style id="ou-shell-style">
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
    (function () {
      const mountedApps = new Map();
      const loadedSingletonScripts = new Set();
      let navInFlight = false;

      function isSingletonScript(src) {
        if (!src) return null;
        if (src.includes('tailwind-3.4.5.js')) return 'tailwind-play-cdn';
        if (src.includes('tailwind-reading-direction.js')) return 'tailwind-reading-direction';
        return null;
      }

      function loadScriptSequential(spec, container) {
        return new Promise((resolve) => {
          const singletonKey = isSingletonScript(spec.src);
          if (singletonKey) {
            if (loadedSingletonScripts.has(singletonKey)) {
              resolve();
              return;
            }
            loadedSingletonScripts.add(singletonKey);
          }

          const s = document.createElement('script');
          if (spec.type) s.type = spec.type;
          if (spec.noModule) s.noModule = true;
          if (spec.crossOrigin) s.crossOrigin = spec.crossOrigin;
          s.setAttribute('data-ou-managed', '1');
          const hostEl = container || document.body;
          if (spec.src) {
            s.src = spec.src;
            s.async = false;
            s.onload = () => resolve();
            s.onerror = () => resolve();
            hostEl.appendChild(s);
          } else {
            const raw = (spec.text || '').trim();
            if (!raw) {
              resolve();
              return;
            }
            // Wrap classic inline scripts in an IIFE so top-level let/const never collide across navigations.
            s.textContent = spec.type === 'module' ? raw : '(function(){\\n' + raw + '\\n})();';
            hostEl.appendChild(s);
            resolve();
          }
        });
      }

      function hideOtherAppContainers(activeArea) {
        mountedApps.forEach((info, area) => {
          if (area !== activeArea) {
            info.container.style.display = 'none';
            const rootEl = info.container.querySelector('#root');
            if (rootEl) rootEl.id = 'root-' + area;
          }
        });
      }

      function showMountedApp(area, targetPath, opts) {
        const info = mountedApps.get(area);
        if (!info) return false;
        hideOtherAppContainers(area);
        const savedRoot = info.container.querySelector('#root-' + area);
        if (savedRoot) savedRoot.id = 'root';
        info.container.style.display = 'block';
        if (info.title) document.title = info.title;
        if (info.bodyClass !== undefined) document.body.className = info.bodyClass;
        currentAppArea = area;
        if (!(opts && opts.fromPopstate)) {
          try {
            if (opts && opts.replace) {
              window.history.replaceState(null, '', targetPath);
            } else {
              window.history.pushState(null, '', targetPath);
            }
          } catch (_) {}
        }
        try {
          window.dispatchEvent(new PopStateEvent('popstate'));
        } catch (_) {}
        if (typeof window.__ONEUPTIME_ENSURE_BAR__ === 'function') {
          window.__ONEUPTIME_ENSURE_BAR__();
        }
        return true;
      }

      async function softNavigate(targetUrl, opts) {
        if (navInFlight) return;
        navInFlight = true;
        try {
          const parsedTarget = new URL(targetUrl || '/accounts/', window.location.origin);
          if (parsedTarget.origin !== window.location.origin) {
            window.location.href = parsedTarget.href;
            return;
          }
          const reqPath = parsedTarget.pathname + parsedTarget.search + parsedTarget.hash;
          const targetArea = appAreaOf(parsedTarget.pathname);

          // If this app area is ALREADY mounted in its persistent container, switch back instantly
          // (0ms, zero white screen, zero duplicate ES module load, zero RAM leak!).
          if (mountedApps.has(targetArea) && !(opts && opts.forceHtml)) {
            showMountedApp(targetArea, reqPath, opts);
            return;
          }

          const res = await fetch(reqPath, {
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { Accept: 'text/html,application/xhtml+xml' },
          });
          if (!res.ok && res.status !== 404) {
            throw new Error('Failed to load ' + reqPath + ' (HTTP ' + res.status + ')');
          }
          const html = await res.text();
          const finalUrl = res.url ? new URL(res.url, window.location.origin) : parsedTarget;
          const finalPath = finalUrl.pathname + finalUrl.search + (parsedTarget.hash || '');
          const finalArea = appAreaOf(finalUrl.pathname);

          // If server redirected to an already-mounted app area (e.g. /accounts -> /dashboard), switch to it!
          if (mountedApps.has(finalArea) && !(opts && opts.forceHtml)) {
            showMountedApp(finalArea, finalPath, opts);
            return;
          }

          currentAppArea = finalArea;
          if (!(opts && opts.fromPopstate)) {
            try {
              if (opts && opts.replace) {
                window.history.replaceState(null, '', finalPath);
              } else {
                window.history.pushState(null, '', finalPath);
              }
            } catch (_) {}
          }

          const doc = new DOMParser().parseFromString(html, 'text/html');
          if (doc.title) document.title = doc.title;

          // Remove initial loading shell card & style once the first real app mounts
          const shellStyle = document.getElementById('ou-shell-style');
          if (shellStyle) shellStyle.remove();
          const loadingCard = document.querySelector('main.card');
          if (loadingCard) loadingCard.remove();

          // Hide any previously mounted app containers (keeping their React roots alive in DOM)
          hideOtherAppContainers(finalArea);

          const scriptSpecs = [];
          const collectNode = (el) => {
            if (el.tagName === 'SCRIPT') {
              const srcAttr = el.getAttribute('src') || '';
              if (srcAttr.includes('acde-actions-bridge.js')) return;
              scriptSpecs.push({
                src: srcAttr,
                type: el.getAttribute('type') || '',
                noModule: el.hasAttribute('nomodule'),
                crossOrigin: el.getAttribute('crossorigin') || '',
                text: el.textContent || '',
              });
              return;
            }
            if (el.tagName === 'LINK') {
              const rel = (el.getAttribute('rel') || '').toLowerCase();
              if (rel === 'apple-touch-startup-image' || rel === 'preload') return;
              const clone = document.importNode(el, true);
              clone.setAttribute('data-ou-area', finalArea);
              document.head.appendChild(clone);
              return;
            }
            if (el.tagName === 'STYLE' || el.tagName === 'META') {
              const clone = document.importNode(el, true);
              clone.setAttribute('data-ou-area', finalArea);
              document.head.appendChild(clone);
            }
          };
          Array.from(doc.head ? doc.head.children : []).forEach(collectNode);

          // Mount this app area inside its own dedicated persistent container
          const container = document.createElement('div');
          container.id = 'ou-app-' + finalArea;
          container.style.minHeight = '100vh';

          const bodyClone = doc.body ? document.importNode(doc.body, true) : null;
          let bodyClass = '';
          if (bodyClone) {
            Array.from(bodyClone.querySelectorAll('script')).forEach((el) => {
              const srcAttr = el.getAttribute('src') || '';
              if (!srcAttr.includes('acde-actions-bridge.js')) {
                scriptSpecs.push({
                  src: srcAttr,
                  type: el.getAttribute('type') || '',
                  noModule: el.hasAttribute('nomodule'),
                  crossOrigin: el.getAttribute('crossorigin') || '',
                  text: el.textContent || '',
                });
              }
              el.remove();
            });
            bodyClass = bodyClone.className || '';
            document.body.className = bodyClass;
            document.body.removeAttribute('style');
            container.innerHTML = bodyClone.innerHTML;
          }
          document.body.appendChild(container);
          mountedApps.set(finalArea, { container, title: doc.title || '', bodyClass });

          await new Promise((r) => setTimeout(r, 0));
          for (const spec of scriptSpecs) {
            await loadScriptSequential(spec, container);
          }
          if (typeof window.__ONEUPTIME_ENSURE_BAR__ === 'function') {
            window.__ONEUPTIME_ENSURE_BAR__();
          }
        } catch (err) {
          const box = document.getElementById('errbox');
          if (box) {
            box.style.display = 'block';
            box.textContent = String(err && err.message ? err.message : err);
          }
        } finally {
          navInFlight = false;
        }
      }

      let currentAppArea = '';
      function appAreaOf(pathname) {
        if (!pathname) return 'other';
        if (pathname.startsWith('/accounts')) return 'accounts';
        if (pathname.startsWith('/dashboard')) return 'dashboard';
        if (pathname.startsWith('/status-page')) return 'status-page';
        return 'other';
      }

      window.addEventListener('popstate', () => {
        const targetArea = appAreaOf(window.location.pathname);
        if (currentAppArea && targetArea !== currentAppArea) {
          void softNavigate(
            window.location.pathname + window.location.search + window.location.hash,
            { replace: true, fromPopstate: true },
          );
        }
      });

      window.__ONEUPTIME_SOFT_NAVIGATE__ = softNavigate;

      async function poll() {
        try {
          const res = await fetch('/__acde/status', { cache: 'no-store' });
          const data = await res.json();
          const phaseEl = document.getElementById('phase');
          if (phaseEl) phaseEl.textContent = data.phase || 'Starting...';
          for (const [k, v] of Object.entries(data.services || {})) {
            const el = document.getElementById('s-' + k);
            if (el) {
              el.textContent = v;
              el.className = 'badge ' + v;
            }
          }
          if (data.error) {
            const box = document.getElementById('errbox');
            if (box) {
              box.style.display = 'block';
              box.textContent = data.error;
            }
          }
          if (Array.isArray(data.logs) && data.logs.length) {
            const logsEl = document.getElementById('logs');
            if (logsEl) {
              const lines = data.logs
                .map((l) => String(l || '').trim())
                .filter(Boolean)
                .slice(-7)
                .map((l) => (l.length > 96 ? l.slice(0, 93) + '...' : l));
              logsEl.textContent = lines.join('\\n');
            }
          }
          if (data.ready) {
            // Soft-mount /accounts/ directly into the top-level document via fetch + history.replaceState
            // so Dopame OS (acdes 1.2.3) never sends SIGTERM on top-level navigation and avoids iframe restrictions.
            await softNavigate('/accounts/', { replace: true });
            return;
          }
        } catch (e) {}
        setTimeout(poll, 1000);
      }
      poll();
    })();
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
