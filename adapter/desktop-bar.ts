// Client-side desktop navigation bar & built-in tools injected into OneUptime HTML pages.
// Uses native semantic elements (header, nav, button, input, label, dialog/role="dialog", aria-live)
// so both human users and Dopame OS AI agents can operate every control by role and name without coordinates.

export const DESKTOP_BAR_JS = `(function () {
  function navigateInternal(path) {
    if (typeof window.__ONEUPTIME_SOFT_NAVIGATE__ === 'function') {
      window.__ONEUPTIME_SOFT_NAVIGATE__(path);
    } else {
      window.location.href = path;
    }
  }

  function isCrossAppPath(pathname) {
    var cur = window.location.pathname || '/';
    var appOf = function (p) {
      if (p.indexOf('/accounts') === 0) return 'accounts';
      if (p.indexOf('/dashboard') === 0) return 'dashboard';
      if (p.indexOf('/status-page') === 0) return 'status-page';
      return 'other';
    };
    return appOf(pathname) !== appOf(cur);
  }

  if (!window.__ONEUPTIME_NAV_HOOKS_INSTALLED__) {
    window.__ONEUPTIME_NAV_HOOKS_INSTALLED__ = true;

    // Keep same-origin status-page / dashboard / accounts links inside the app window without triggering acdes SIGTERM.
    document.addEventListener('click', function (ev) {
      var target = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
      if (!target) return;
      var href = target.getAttribute('href');
      if (!href || href.indexOf('#') === 0 || href.indexOf('javascript:') === 0) return;
      try {
        var parsed = new URL(href, window.location.origin);
        if (
          parsed.origin === window.location.origin &&
          (target.getAttribute('target') === '_blank' || isCrossAppPath(parsed.pathname))
        ) {
          ev.preventDefault();
          navigateInternal(parsed.pathname + parsed.search + parsed.hash);
        }
      } catch (_) {}
    }, true);

    // Also intercept OneUptime's Navigation.navigate(..., { openInNewTab: true }) -> window.open(url, '_blank')
    // for same-origin links (such as "View Status Page" in Dashboard) so they open cleanly inside the app window.
    if (typeof window.open === 'function') {
      var origOpen = window.open.bind(window);
      window.open = function (url, target, features) {
        if (typeof url === 'string' && url.trim()) {
          try {
            var parsed = new URL(url, window.location.origin);
            if (parsed.origin === window.location.origin) {
              navigateInternal(parsed.pathname + parsed.search + parsed.hash);
              return window;
            }
          } catch (_) {}
        }
        return origOpen(url, target, features);
      };
    }
  }

  if (window.__ONEUPTIME_ACDE_BAR_LOADED__ && document.getElementById('acde-oneuptime-bar')) return;
  window.__ONEUPTIME_ACDE_BAR_LOADED__ = true;

  // Enhance unlabeled icon buttons and form inputs so accessibility tree always exposes readable names.
  function ensureAccessibleLabels(root) {
    if (!root || !root.querySelectorAll) return;
    var buttons = root.querySelectorAll('button, [role="button"]');
    for (var i = 0; i < buttons.length; i++) {
      var btn = buttons[i];
      if (btn.getAttribute('aria-label') || btn.getAttribute('aria-labelledby')) continue;
      var text = (btn.textContent || '').trim();
      if (text) continue;
      var hint = btn.getAttribute('title') || btn.getAttribute('data-testid') || btn.getAttribute('name') || '';
      if (!hint) {
        var svgTitle = btn.querySelector('svg title');
        if (svgTitle && svgTitle.textContent) hint = svgTitle.textContent.trim();
      }
      if (hint) btn.setAttribute('aria-label', hint);
    }
    var fields = root.querySelectorAll('input:not([type="hidden"]), textarea, select');
    for (var j = 0; j < fields.length; j++) {
      var field = fields[j];
      if (field.getAttribute('aria-label') || field.getAttribute('aria-labelledby')) continue;
      if (field.id && document.querySelector('label[for="' + field.id.replace(/"/g, '') + '"]')) continue;
      if (field.closest && field.closest('label')) continue;
      var fHint = field.getAttribute('placeholder') || field.getAttribute('title') || field.getAttribute('name') || '';
      if (fHint) field.setAttribute('aria-label', fHint);
    }
  }

  function injectBar() {
    if (document.getElementById('acde-oneuptime-bar')) return;

    var style = document.createElement('style');
    style.textContent = [
      'body { padding-top: 40px !important; }',
      '#acde-oneuptime-bar { position: fixed; top: 0; left: 0; right: 0; height: 40px; z-index: 2147483600; display: flex; align-items: center; gap: 6px; padding: 0 12px; background: #0f172a; color: #f8fafc; border-bottom: 1px solid #334155; font: 13px/1.2 system-ui, -apple-system, Segoe UI, Roboto, sans-serif; box-sizing: border-box; }',
      '#acde-oneuptime-bar .ou-brand { font-weight: 700; color: #38bdf8; margin-right: 8px; letter-spacing: 0.02em; }',
      '#acde-oneuptime-bar button, #acde-oneuptime-bar a { appearance: none; border: 1px solid #334155; background: #1e293b; color: #e2e8f0; border-radius: 6px; padding: 5px 10px; font-size: 12px; font-weight: 500; cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }',
      '#acde-oneuptime-bar button:hover, #acde-oneuptime-bar a:hover { background: #334155; color: #ffffff; }',
      '#acde-oneuptime-bar button:focus-visible, #acde-oneuptime-bar a:focus-visible { outline: 2px solid #38bdf8; outline-offset: 1px; }',
      '#acde-oneuptime-bar .ou-spacer { flex: 1; }',
      '#acde-oneuptime-bar .ou-pill { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: #14532d; color: #bbf7d0; border: 1px solid #166534; }',
      '#acde-oneuptime-bar .ou-pill.err { background: #7f1d1d; color: #fecaca; border-color: #991b1b; }',
      '#acde-oneuptime-modal-backdrop { position: fixed; inset: 0; z-index: 2147483640; background: rgba(2, 6, 23, 0.72); display: none; align-items: center; justify-content: center; padding: 20px; }',
      '#acde-oneuptime-modal-backdrop.open { display: flex; }',
      '#acde-oneuptime-modal { width: 100%; max-width: 680px; max-height: 85vh; overflow: auto; background: #0f172a; color: #e2e8f0; border: 1px solid #334155; border-radius: 12px; padding: 20px; box-shadow: 0 24px 60px rgba(0,0,0,0.5); font: 13px/1.5 system-ui, -apple-system, Segoe UI, Roboto, sans-serif; }',
      '#acde-oneuptime-modal h2 { margin: 0 0 12px; font-size: 17px; color: #f8fafc; display: flex; align-items: center; justify-content: space-between; }',
      '#acde-oneuptime-modal label { display: block; font-size: 12px; color: #94a3b8; margin: 10px 0 4px; }',
      '#acde-oneuptime-modal input, #acde-oneuptime-modal textarea { width: 100%; box-sizing: border-box; padding: 8px 10px; border-radius: 6px; border: 1px solid #334155; background: #020617; color: #f8fafc; font: 13px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; }',
      '#acde-oneuptime-modal select, #acde-oneuptime-modal select option { width: 100%; box-sizing: border-box; padding: 8px 10px; border-radius: 6px; border: 1px solid #334155; background: #ffffff !important; color: #0f172a !important; font: 13px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; }',
      '#acde-oneuptime-modal .ou-row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; align-items: center; }',
      '#acde-oneuptime-modal button { border: 1px solid #334155; background: #1e293b; color: #f8fafc; border-radius: 6px; padding: 7px 12px; font-size: 12px; font-weight: 500; cursor: pointer; }',
      '#acde-oneuptime-modal button.primary { background: #0284c7; border-color: #0369a1; }',
      '#acde-oneuptime-modal button.danger { background: #b91c1c; border-color: #991b1b; }',
      '#acde-oneuptime-modal button.ok { background: #15803d; border-color: #166534; }',
      '#acde-oneuptime-modal button.active-mode { outline: 2px solid #38bdf8; outline-offset: 2px; box-shadow: 0 0 0 3px rgba(56,189,248,0.25); }',
      '#acde-oneuptime-modal .ou-toast { margin-top: 10px; padding: 8px 12px; border-radius: 6px; font-size: 12px; display: none; border: 1px solid #334155; background: #1e293b; color: #e2e8f0; }',
      '#acde-oneuptime-modal .ou-toast.show { display: block; }',
      '#acde-oneuptime-modal .ou-toast.ok { background: #052e16; border-color: #166534; color: #bbf7d0; }',
      '#acde-oneuptime-modal .ou-toast.err { background: #450a0a; border-color: #991b1b; color: #fecaca; }',
      '#acde-oneuptime-modal pre { margin: 12px 0 0; padding: 12px; border-radius: 8px; background: #020617; border: 1px solid #1e293b; color: #cbd5e1; font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; max-height: 280px; overflow: auto; white-space: pre-wrap; word-break: break-word; }',
      '#acde-oneuptime-modal .ou-status { margin-top: 10px; padding: 8px 10px; border-radius: 6px; background: #1e293b; font-size: 12px; }',
      'html:has([data-testid="navbar-menu-panel"]), body:has([data-testid="navbar-menu-panel"]), html.ou-modal-lock, body.ou-modal-lock { overflow: hidden !important; height: 100vh !important; }',
      'div[role="dialog"][aria-modal="true"]:not(#acde-oneuptime-modal) { position: fixed !important; inset: 0 !important; z-index: 2147483500 !important; overflow: hidden !important; }',
      '[data-testid="navbar-menu-backdrop"] { display: none !important; }',
      'div[role="dialog"][aria-modal="true"]:not(#acde-oneuptime-modal) > div:last-child { position: fixed !important; inset: 0 !important; background: rgba(15, 23, 42, 0.55) !important; overflow: hidden !important; padding: 52px 24px 24px !important; }',
      'div[role="dialog"][aria-modal="true"]:not(#acde-oneuptime-modal) > div:last-child > div { display: block !important; min-height: auto !important; padding: 0 !important; }',
      '[data-testid="navbar-menu-panel"] { position: relative !important; top: auto !important; left: auto !important; right: auto !important; margin: 0 auto !important; width: 100% !important; max-width: 860px !important; max-height: calc(100vh - 84px) !important; background: #ffffff !important; color: #111827 !important; border: 1px solid #cbd5e1 !important; border-radius: 12px !important; overflow-y: auto !important; opacity: 1 !important; transform: none !important; transition: none !important; visibility: visible !important; }',
      '.ou-save-card { margin-top: 10px; padding: 10px 12px; border-radius: 8px; background: #052e16; border: 1px solid #166534; color: #dcfce7; font-size: 12px; }',
      '.ou-save-card .ou-save-actions { display: flex; gap: 8px; margin-top: 8px; }'
    ].join('\\n');
    document.head.appendChild(style);

    var header = document.createElement('header');
    header.id = 'acde-oneuptime-bar';
    header.setAttribute('role', 'banner');
    header.setAttribute('aria-label', 'OneUptime Desktop Navigation');
    header.innerHTML = [
      '<span class="ou-brand">OneUptime</span>',
      '<button type="button" id="ou-btn-back" aria-label="Go Back">Back</button>',
      '<button type="button" id="ou-btn-refresh" aria-label="Refresh Current View">Refresh</button>',
      '<a href="/dashboard" id="ou-link-dashboard" aria-label="Open Dashboard">Dashboard</a>',
      '<button type="button" id="ou-btn-open-link" aria-label="Open Internal or Shared Link">Open Link</button>',
      '<span class="ou-spacer"></span>',
      '<button type="button" id="ou-btn-test-endpoint" aria-label="Manage Built-in HTTP Test Endpoint">Test Endpoint <span class="ou-pill" id="ou-te-badge">200</span></button>',
      '<button type="button" id="ou-btn-quick-probe" aria-label="Run Instant HTTP Probe Check">Quick Probe</button>',
      '<button type="button" id="ou-btn-stack-health" aria-label="Inspect Bundled Services Health">Stack Health</button>',
      '<button type="button" id="ou-btn-export-report" aria-label="Export Monitor and Incident Report">Export Report</button>'
    ].join('');
    document.body.insertBefore(header, document.body.firstChild);

    var backdrop = document.createElement('div');
    backdrop.id = 'acde-oneuptime-modal-backdrop';
    backdrop.innerHTML = '<div id="acde-oneuptime-modal" role="dialog" aria-modal="true" aria-labelledby="ou-modal-title"></div>';
    document.body.appendChild(backdrop);

    var modal = document.getElementById('acde-oneuptime-modal');

    function closeModal() {
      backdrop.classList.remove('open');
      modal.innerHTML = '';
      document.documentElement.classList.remove('ou-modal-lock');
      document.body.classList.remove('ou-modal-lock');
    }

    backdrop.addEventListener('click', function (ev) {
      if (ev.target === backdrop) closeModal();
    });
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && backdrop.classList.contains('open')) closeModal();
    });

    function openModal(title, bodyHtml) {
      modal.innerHTML =
        '<h2><span id="ou-modal-title">' + title + '</span><button type="button" id="ou-modal-close" aria-label="Close Dialog">Close</button></h2>' +
        bodyHtml;
      backdrop.classList.add('open');
      document.documentElement.classList.add('ou-modal-lock');
      document.body.classList.add('ou-modal-lock');
      var closeBtn = document.getElementById('ou-modal-close');
      if (closeBtn) closeBtn.onclick = closeModal;
    }

    function escapeHtml(s) {
      return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
      });
    }

    async function openLocalPath(targetPath, feedbackEl) {
      try {
        var r = await fetch('/__acde/open-path', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: targetPath })
        });
        if (!r.ok && feedbackEl) {
          feedbackEl.textContent = '无法调用系统打开，路径已复制到剪贴板: ' + targetPath;
        }
      } catch (_) {}
      if (navigator.clipboard && targetPath) {
        navigator.clipboard.writeText(targetPath).catch(function () {});
      }
    }

    async function saveExportFile(filename, content, statusEl) {
      if (statusEl) {
        statusEl.textContent = statusEl.textContent.replace(/ \\| (Saved|Save failed|Copied).*$/, '') + ' | Saving ' + filename + '...';
      }
      try {
        var r = await fetch('/__acde/save-export', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: filename, content: content })
        });
        var d = await r.json();
        if (!r.ok || d.error) {
          throw new Error(d.error || ('HTTP ' + r.status));
        }
        if (navigator.clipboard && content) {
          navigator.clipboard.writeText(content).catch(function () {});
        }
        var oldCard = document.getElementById('ou-save-success-card');
        if (oldCard) oldCard.remove();
        var card = document.createElement('div');
        card.id = 'ou-save-success-card';
        card.className = 'ou-save-card';
        card.innerHTML =
          '<div><strong>保存成功</strong> (' + Math.max(1, Math.round(d.sizeBytes / 1024)) + ' KB)：<code>' + escapeHtml(d.savedPath) + '</code></div>' +
          '<div class="ou-save-actions">' +
            '<button type="button" class="primary" id="ou-open-saved-file">打开文件</button>' +
            '<button type="button" id="ou-open-saved-dir">打开文件夹</button>' +
          '</div>' +
          '<div id="ou-open-feedback" style="margin-top:6px;font-size:11px;color:#86efac;"></div>';
        if (statusEl && statusEl.parentNode) {
          statusEl.parentNode.insertBefore(card, statusEl.nextSibling);
          statusEl.textContent =
            statusEl.textContent.replace(/ \\| (Saving|Saved|Save failed|Copied).*$/, '') +
            ' | Saved: ' + d.filename;
        }
        var fb = document.getElementById('ou-open-feedback');
        document.getElementById('ou-open-saved-file').onclick = function () {
          openLocalPath(d.savedPath, fb);
        };
        document.getElementById('ou-open-saved-dir').onclick = function () {
          openLocalPath(d.savedDir, fb);
        };
      } catch (e) {
        if (statusEl) {
          statusEl.textContent =
            statusEl.textContent.replace(/ \\| (Saving|Saved|Save failed|Copied).*$/, '') +
            ' | Save failed: ' + e.message;
        }
      }
    }

    async function refreshTestEndpointBadge() {
      try {
        var r = await fetch('/__acde/test-endpoint', { cache: 'no-store' });
        if (!r.ok) return;
        var d = await r.json();
        var badge = document.getElementById('ou-te-badge');
        if (badge) {
          badge.textContent = String(d.statusCode) + (d.delayMs ? '+' + d.delayMs + 'ms' : '');
          badge.className = d.statusCode >= 400 ? 'ou-pill err' : 'ou-pill';
        }
      } catch (_) {}
    }
    refreshTestEndpointBadge();

    document.getElementById('ou-btn-back').onclick = function () {
      if (window.history.length > 1) {
        window.history.back();
      } else {
        navigateInternal('/dashboard');
      }
    };

    document.getElementById('ou-link-dashboard').onclick = function (ev) {
      ev.preventDefault();
      navigateInternal('/dashboard');
    };

    document.getElementById('ou-btn-refresh').onclick = function () {
      // Trigger in-page refresh buttons (tables/cards) first with zero ES module reload and zero RAM leak.
      var refreshBtns = document.querySelectorAll(
        'button[aria-label*="Refresh" i], button[title*="Refresh" i], button[aria-label*="刷新"], button[title*="刷新"]'
      );
      var clicked = false;
      for (var i = 0; i < refreshBtns.length; i++) {
        var b = refreshBtns[i];
        if (b.id === 'ou-btn-refresh') continue;
        try {
          b.click();
          clicked = true;
        } catch (_) {}
      }
      if (!clicked) {
        try {
          var cur = window.location.pathname + window.location.search;
          var sep = window.location.search ? '&' : '?';
          window.history.replaceState(null, '', cur + sep + '_r=' + Date.now());
          window.dispatchEvent(new PopStateEvent('popstate'));
          setTimeout(function () {
            try {
              window.history.replaceState(null, '', cur);
              window.dispatchEvent(new PopStateEvent('popstate'));
            } catch (_) {}
          }, 50);
        } catch (_) {}
      }
    };

    // 0. Open internal / shared link (replaces browser address bar for status pages & short links)
    document.getElementById('ou-btn-open-link').onclick = function () {
      openModal(
        'Open Link in OneUptime',
        '<p>Paste a status page URL (e.g. <code>/status-page/&lt;id&gt;</code>), short link (<code>/l/&lt;code&gt;</code>), or any <code>http://acde.local/...</code> path.</p>' +
        '<label for="ou-open-url-input">Target Path or URL</label>' +
        '<input id="ou-open-url-input" type="text" value="' + escapeHtml(window.location.pathname + window.location.search) + '" placeholder="/status-page/..." />' +
        '<div class="ou-row">' +
          '<button type="button" class="primary" id="ou-go-url-btn">Open Page</button>' +
          '<button type="button" id="ou-go-accounts-btn">Accounts</button>' +
          '<button type="button" id="ou-go-dashboard-btn">Dashboard</button>' +
        '</div>' +
        '<div class="ou-status" id="ou-open-url-msg" aria-live="polite">Current path: ' + escapeHtml(window.location.pathname) + '</div>'
      );
      var input = document.getElementById('ou-open-url-input');
      var msg = document.getElementById('ou-open-url-msg');
      function navigateToInput() {
        var raw = (input.value || '').trim();
        if (!raw) {
          msg.textContent = 'Please enter a path or URL.';
          return;
        }
        try {
          var u = raw.startsWith('/') ? new URL(raw, window.location.origin) : new URL(raw);
          if (u.origin === window.location.origin || u.hostname === 'acde.local' || u.hostname === 'localhost') {
            navigateInternal(u.pathname + u.search + u.hash);
          } else {
            msg.textContent = 'Only OneUptime internal links (http://acde.local or /...) can be opened here.';
          }
        } catch (e) {
          msg.textContent = 'Invalid URL: ' + e.message;
        }
      }
      document.getElementById('ou-go-url-btn').onclick = navigateToInput;
      input.onkeydown = function (ev) { if (ev.key === 'Enter') navigateToInput(); };
      document.getElementById('ou-go-accounts-btn').onclick = function () { navigateInternal('/accounts'); };
      document.getElementById('ou-go-dashboard-btn').onclick = function () { navigateInternal('/dashboard'); };
      input.focus();
    };

    // 1. New Feature: Built-in Controllable HTTP Test Endpoint
    document.getElementById('ou-btn-test-endpoint').onclick = async function () {
      openModal(
        'Built-in HTTP Test Endpoint',
        '<p>Use this local HTTP endpoint to create HTTP monitors and simulate outages (HTTP 500/503 or latency) without external servers.</p>' +
        '<label for="ou-te-url">Test Endpoint URL</label>' +
        '<input id="ou-te-url" type="text" readonly value="Loading..." />' +
        '<div class="ou-status" id="ou-te-status" aria-live="polite">Loading status...</div>' +
        '<div class="ou-toast" id="ou-te-toast" aria-live="polite"></div>' +
        '<div class="ou-row">' +
          '<button type="button" class="ok" id="ou-te-200">Set Healthy (200 OK)</button>' +
          '<button type="button" class="danger" id="ou-te-500">Simulate Failure (500 Error)</button>' +
          '<button type="button" class="danger" id="ou-te-503">Simulate Outage (503)</button>' +
          '<button type="button" id="ou-te-slow">Simulate Slow (3000ms)</button>' +
          '<button type="button" id="ou-te-reset">Reset Hit Counter</button>' +
          '<button type="button" class="primary" id="ou-te-verify">Test Now</button>' +
          '<button type="button" class="primary" id="ou-te-copy">Copy URL</button>' +
        '</div>'
      );

      function showToast(text, kind) {
        var toast = document.getElementById('ou-te-toast');
        if (!toast) return;
        toast.textContent = text;
        toast.className = 'ou-toast show' + (kind ? ' ' + kind : '');
      }

      function highlightActiveMode(d) {
        var ids = ['ou-te-200', 'ou-te-500', 'ou-te-503', 'ou-te-slow'];
        ids.forEach(function (id) {
          var el = document.getElementById(id);
          if (el) el.classList.remove('active-mode');
        });
        var activeId = null;
        if (d.statusCode === 200 && d.delayMs >= 1000) activeId = 'ou-te-slow';
        else if (d.statusCode === 200) activeId = 'ou-te-200';
        else if (d.statusCode === 500) activeId = 'ou-te-500';
        else if (d.statusCode === 503) activeId = 'ou-te-503';
        if (activeId) {
          var activeEl = document.getElementById(activeId);
          if (activeEl) activeEl.classList.add('active-mode');
        }
      }

      async function loadState() {
        var r = await fetch('/__acde/test-endpoint', { cache: 'no-store' });
        var d = await r.json();
        var urlEl = document.getElementById('ou-te-url');
        var stEl = document.getElementById('ou-te-status');
        if (urlEl) urlEl.value = d.url || '';
        if (stEl) {
          stEl.textContent =
            'Mode: HTTP ' + d.statusCode +
            (d.delayMs ? ' (delay ' + d.delayMs + 'ms)' : '') +
            ' | Probe Hits: ' + d.hits +
            (d.lastHitAt ? ' | Last Hit: ' + d.lastHitAt : ' | No probe hits yet');
        }
        highlightActiveMode(d);
        refreshTestEndpointBadge();
        return d;
      }

      async function updateMode(patch, label) {
        try {
          var r = await fetch('/__acde/test-endpoint', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(patch)
          });
          if (!r.ok) {
            showToast('Switch failed: HTTP ' + r.status, 'err');
            return;
          }
          var d = await loadState();
          var isErr = d.statusCode >= 400;
          if (patch.resetHits) {
            showToast('Hit counter reset to 0.', 'ok');
          } else {
            showToast(
              'Switched to ' + label + ' (HTTP ' + d.statusCode + (d.delayMs ? ' +' + d.delayMs + 'ms' : '') + '). ' +
              (isErr
                ? 'Next scheduled monitor check (up to 60s for * * * * *) will mark the monitor Offline and open an Incident.'
                : 'Next scheduled monitor check will mark the monitor Operational.'),
              isErr ? 'err' : 'ok'
            );
          }
        } catch (e) {
          showToast('Update failed: ' + e.message, 'err');
        }
      }

      document.getElementById('ou-te-200').onclick = function () { updateMode({ statusCode: 200, delayMs: 0 }, 'Healthy 200 OK'); };
      document.getElementById('ou-te-500').onclick = function () { updateMode({ statusCode: 500, delayMs: 0 }, 'Failure 500 Error'); };
      document.getElementById('ou-te-503').onclick = function () { updateMode({ statusCode: 503, delayMs: 0 }, 'Outage 503'); };
      document.getElementById('ou-te-slow').onclick = function () { updateMode({ statusCode: 200, delayMs: 3000 }, 'Slow 3000ms'); };
      document.getElementById('ou-te-reset').onclick = function () { updateMode({ resetHits: true }, 'Reset'); };
      document.getElementById('ou-te-verify').onclick = async function () {
        var urlVal = (document.getElementById('ou-te-url') || {}).value || '';
        if (!urlVal) return;
        showToast('Sending live HTTP GET to ' + urlVal + '...', '');
        try {
          var r = await fetch('/__acde/quick-probe', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: urlVal, method: 'GET' })
          });
          var d = await r.json();
          await loadState();
          showToast(
            'Live check result: HTTP ' + d.statusCode + ' ' + (d.statusText || '') + ' (' + d.durationMs + ' ms)',
            d.statusCode >= 400 ? 'err' : 'ok'
          );
        } catch (e) {
          showToast('Live check failed: ' + e.message, 'err');
        }
      };
      document.getElementById('ou-te-copy').onclick = function () {
        var urlInput = document.getElementById('ou-te-url');
        if (navigator.clipboard && urlInput.value) {
          navigator.clipboard.writeText(urlInput.value).catch(function () {});
        }
        urlInput.select();
        showToast('Copied Test Endpoint URL: ' + urlInput.value, 'ok');
      };

      await loadState();
    };

    // 2. New Feature: Instant HTTP Probe Tester
    document.getElementById('ou-btn-quick-probe').onclick = async function () {
      var defaultUrl = '';
      try {
        var te = await (await fetch('/__acde/test-endpoint', { cache: 'no-store' })).json();
        defaultUrl = te.url || '';
      } catch (_) {}
      openModal(
        'Quick HTTP Probe Tester',
        '<p>Send an immediate HTTP check from the local backend before creating a monitor.</p>' +
        '<label for="ou-qp-url">Target URL</label>' +
        '<input id="ou-qp-url" type="text" value="' + escapeHtml(defaultUrl) + '" placeholder="http://127.0.0.1:8080/health" />' +
        '<label for="ou-qp-method">HTTP Method</label>' +
        '<select id="ou-qp-method"><option value="GET">GET</option><option value="HEAD">HEAD</option><option value="POST">POST</option></select>' +
        '<div class="ou-row"><button type="button" class="primary" id="ou-qp-run">Run Probe Check</button></div>' +
        '<div class="ou-status" id="ou-qp-status" aria-live="polite">Ready to probe.</div>' +
        '<pre id="ou-qp-output"></pre>'
      );
      document.getElementById('ou-qp-run').onclick = async function () {
        var url = document.getElementById('ou-qp-url').value.trim();
        var method = document.getElementById('ou-qp-method').value;
        var st = document.getElementById('ou-qp-status');
        var out = document.getElementById('ou-qp-output');
        st.textContent = 'Probing ' + url + '...';
        out.textContent = '';
        try {
          var r = await fetch('/__acde/quick-probe', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: url, method: method })
          });
          var d = await r.json();
          if (d.error) {
            st.textContent = 'Probe Error: ' + d.error + ' (' + d.durationMs + ' ms)';
          } else {
            st.textContent = 'HTTP ' + d.statusCode + ' ' + (d.statusText || '') + ' | Latency: ' + d.durationMs + ' ms';
            out.textContent = 'Headers:\\n' + JSON.stringify(d.headers, null, 2) + '\\n\\nBody Preview:\\n' + (d.bodyPreview || '(empty)');
          }
        } catch (e) {
          st.textContent = 'Request failed: ' + e.message;
        }
      };
    };

    // 3. New Feature: Bundled Stack Health & Logs Inspector
    document.getElementById('ou-btn-stack-health').onclick = async function () {
      openModal(
        'Bundled Stack Health & Diagnostics',
        '<div class="ou-row"><button type="button" class="primary" id="ou-sh-refresh">Refresh Health</button><button type="button" id="ou-sh-download">Download Diagnostics JSON</button></div>' +
        '<div class="ou-status" id="ou-sh-summary" aria-live="polite">Loading stack diagnostics...</div>' +
        '<pre id="ou-sh-details"></pre>'
      );
      var latestData = null;
      async function loadHealth() {
        var r = await fetch('/__acde/diagnostics', { cache: 'no-store' });
        latestData = await r.json();
        var svcSummary = Object.keys(latestData.services || {}).map(function (k) {
          return k + ': ' + latestData.services[k];
        }).join(' | ');
        document.getElementById('ou-sh-summary').textContent =
          'Phase: ' + latestData.phase + ' | ' + svcSummary + ' | Data Dir: ' + latestData.dataSizeMb + ' MB';
        document.getElementById('ou-sh-details').textContent =
          'IPC Endpoints:\\n' + JSON.stringify(latestData.endpoints, null, 2) +
          '\\n\\nRecent Service Logs:\\n' + (latestData.logs || []).join('\\n');
      }
      await loadHealth();
      document.getElementById('ou-sh-refresh').onclick = loadHealth;
      document.getElementById('ou-sh-download').onclick = function () {
        if (!latestData) return;
        saveExportFile(
          'oneuptime-stack-diagnostics.json',
          JSON.stringify(latestData, null, 2),
          document.getElementById('ou-sh-summary')
        );
      };
    };

    // 4. New Feature: Export Monitor & Incident Status Report
    document.getElementById('ou-btn-export-report').onclick = async function () {
      openModal(
        'Export Monitor & Incident Report',
        '<p>Generate a live Markdown or JSON summary of all projects, HTTP monitors, active incidents, and status pages.</p>' +
        '<div class="ou-row">' +
          '<button type="button" class="primary" id="ou-er-generate">Generate Report</button>' +
          '<button type="button" id="ou-er-dl-md">Download Markdown</button>' +
          '<button type="button" id="ou-er-dl-json">Download JSON</button>' +
        '</div>' +
        '<div class="ou-status" id="ou-er-status" aria-live="polite">Click Generate Report to fetch current data.</div>' +
        '<pre id="ou-er-preview"></pre>'
      );
      var reportData = null;
      async function generate() {
        var st = document.getElementById('ou-er-status');
        var pre = document.getElementById('ou-er-preview');
        st.textContent = 'Generating live report...';
        try {
          var r = await fetch('/__acde/export-report', { cache: 'no-store' });
          reportData = await r.json();
          if (!r.ok || reportData.error) {
            st.textContent = reportData.error || ('Failed with HTTP ' + r.status);
            pre.textContent = '';
            return;
          }
          st.textContent = 'Report generated: ' + reportData.summary.projects + ' project(s), ' +
            reportData.summary.monitors + ' monitor(s), ' +
            reportData.summary.incidents + ' incident(s), ' +
            reportData.summary.statusPages + ' status page(s).';
          pre.textContent = reportData.markdown;
        } catch (e) {
          st.textContent = 'Failed to generate report: ' + e.message;
        }
      }
      await generate();
      document.getElementById('ou-er-generate').onclick = generate;
      document.getElementById('ou-er-dl-md').onclick = function () {
        if (!reportData || !reportData.markdown) return;
        saveExportFile('oneuptime-report.md', reportData.markdown, document.getElementById('ou-er-status'));
      };
      document.getElementById('ou-er-dl-json').onclick = function () {
        if (!reportData) return;
        saveExportFile(
          'oneuptime-report.json',
          JSON.stringify(reportData, null, 2),
          document.getElementById('ou-er-status')
        );
      };
    };

    ensureAccessibleLabels(document.body);
    if (window.__ONEUPTIME_BAR_OBS__) {
      try { window.__ONEUPTIME_BAR_OBS__.disconnect(); } catch (_) {}
      window.__ONEUPTIME_BAR_OBS__ = null;
    }
    if (window.__ONEUPTIME_BAR_TIMER__) {
      clearTimeout(window.__ONEUPTIME_BAR_TIMER__);
      window.__ONEUPTIME_BAR_TIMER__ = null;
    }
    var obs = new MutationObserver(function () {
      if (window.__ONEUPTIME_BAR_TIMER__) return;
      window.__ONEUPTIME_BAR_TIMER__ = setTimeout(function () {
        window.__ONEUPTIME_BAR_TIMER__ = null;
        ensureAccessibleLabels(document.body);
      }, 1000);
    });
    window.__ONEUPTIME_BAR_OBS__ = obs;
    obs.observe(document.body, { childList: true, subtree: true });
  }

  window.__ONEUPTIME_ENSURE_BAR__ = injectBar;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', injectBar);
  } else {
    injectBar();
  }
})();
`;
