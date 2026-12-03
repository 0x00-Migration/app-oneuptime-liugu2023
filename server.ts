interface BackendWorkerExit {
  readonly code: number | null;
  readonly signal: number | null;
}

interface BackendWorker {
  readonly pid: number;
  readonly exited: Promise<BackendWorkerExit>;
  write(bytes: Uint8Array): Promise<void>;
  closeStdin(): Promise<void>;
  terminate(): void;
}

interface BackendWorkerEvents {
  readonly stdout: (bytes: Uint8Array) => void;
  readonly stderr?: (bytes: Uint8Array) => void;
  readonly error?: (error: Error) => void;
}

interface BackendModule {
  readonly info: Readonly<{
    id: string;
    entry: string;
    port: number;
    os: string;
    arch: string;
    pid: number;
    packageRoot: string;
    dataDir: string;
    env: Readonly<Record<string, string>>;
  }>;
  readonly signal: AbortSignal;
  spawnWorker(
    url: URL | string,
    args: readonly string[],
    events: BackendWorkerEvents,
  ): BackendWorker;
}

// Load the ACDE backend runtime module dynamically so acdev 2.0.7's frontend import scanner
// does not misclassify the backend entry file.
const backendSpec = ["acde", "backend"].join(":");
const { info, signal, spawnWorker } = (await import(backendSpec)) as BackendModule;

const WORKER_URL = new URL(
  "./runtime-bundle/_oneuptime_bundle/launcher.sh",
  import.meta.url,
);

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
]);

const decoder = new TextDecoder();
let worker: BackendWorker | null = null;
let orchestratorPort: number | null = null;
let workerError: string | null = null;
let stdoutBuffer = "";
let portResolve: ((port: number) => void) | null = null;
let portReject: ((err: Error) => void) | null = null;

const portReady = new Promise<number>((resolve, reject) => {
  portResolve = resolve;
  portReject = reject;
});
// Prevent unhandled rejection if worker exits before first request arrives
portReady.catch(() => {});

function handleStdoutChunk(bytes: Uint8Array): void {
  stdoutBuffer += decoder.decode(bytes, { stream: true });
  let nl = stdoutBuffer.indexOf("\n");
  while (nl !== -1) {
    const line = stdoutBuffer.slice(0, nl).replace(/\r$/, "");
    stdoutBuffer = stdoutBuffer.slice(nl + 1);
    const match = /^ORCHESTRATOR_PORT=(\d+)$/.exec(line.trim());
    if (match) {
      const port = Number(match[1]);
      if (port > 0 && port <= 65535 && orchestratorPort === null) {
        orchestratorPort = port;
        portResolve?.(port);
      }
    } else if (line) {
      console.log(line);
    }
    nl = stdoutBuffer.indexOf("\n");
  }
}

function handleStderrChunk(bytes: Uint8Array): void {
  const text = decoder.decode(bytes, { stream: true }).trim();
  if (text) {
    console.error(text);
  }
}

function startOrchestrator(): void {
  if (worker) return;
  try {
    worker = spawnWorker(WORKER_URL, [info.dataDir], {
      stdout: handleStdoutChunk,
      stderr: handleStderrChunk,
      error: (err: Error) => {
        workerError = err.message;
        console.error("[oneuptime-backend] worker error:", err.message);
        portReject?.(err);
      },
    });
    void worker.exited.then((res) => {
      if (!signal.aborted) {
        const msg = `OneUptime orchestrator exited (code=${res.code}, signal=${res.signal})`;
        workerError = msg;
        console.error("[oneuptime-backend]", msg);
        portReject?.(new Error(msg));
      }
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    workerError = msg;
    console.error("[oneuptime-backend] failed to spawn worker:", msg);
    portReject?.(err instanceof Error ? err : new Error(msg));
  }
}

function stopOrchestrator(): void {
  if (worker) {
    try {
      worker.terminate();
    } catch {
      // ignore
    }
    worker = null;
  }
}

signal.addEventListener("abort", stopOrchestrator);
startOrchestrator();

function renderBootFallbackHtml(): string {
  const errNote = workerError
    ? `<pre style="color:#fecaca;background:#450a0a;padding:12px;border-radius:8px">${workerError.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c] || c))}</pre>`
    : "<p>Launching bundled OneUptime services...</p>";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="refresh" content="2" />
  <title>Starting OneUptime...</title>
  <style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;padding:24px}</style>
</head>
<body><main><h1>OneUptime</h1>${errNote}</main></body>
</html>`;
}

async function waitForPort(timeoutMs: number): Promise<number | null> {
  if (orchestratorPort !== null) return orchestratorPort;
  if (workerError) return null;
  try {
    return await Promise.race([
      portReady,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ]);
  } catch {
    return null;
  }
}

export default {
  async fetch(request: Request): Promise<Response> {
    const port = await waitForPort(5000);
    if (port === null) {
      if (request.headers.get("accept")?.includes("application/json")) {
        return Response.json(
          { ready: false, phase: workerError ? "failed" : "starting", error: workerError },
          { status: 503 },
        );
      }
      return new Response(renderBootFallbackHtml(), {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }

    const reqUrl = new URL(request.url);
    const targetUrl = `http://127.0.0.1:${port}${reqUrl.pathname}${reqUrl.search}`;

    const forwardHeaders = new Headers();
    request.headers.forEach((value, key) => {
      if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
        forwardHeaders.append(key, value);
      }
    });
    forwardHeaders.set("x-forwarded-host", "acde.local");
    forwardHeaders.set("x-forwarded-proto", "http");

    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    const bodyBytes = hasBody ? await request.arrayBuffer() : undefined;

    const upstream = await fetch(targetUrl, {
      method: request.method,
      headers: forwardHeaders,
      body: bodyBytes,
      redirect: "manual",
      signal: request.signal,
    });

    const respHeaders = new Headers();
    upstream.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (!HOP_BY_HOP_HEADERS.has(lower) && lower !== "set-cookie") {
        respHeaders.append(key, value);
      }
    });
    const getSetCookie = (upstream.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
    if (typeof getSetCookie === "function") {
      for (const cookie of getSetCookie.call(upstream.headers)) {
        respHeaders.append("set-cookie", cookie);
      }
    } else {
      const sc = upstream.headers.get("set-cookie");
      if (sc) respHeaders.append("set-cookie", sc);
    }

    return new Response(request.method === "HEAD" ? null : upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: respHeaders,
    });
  },

  shutdown(): void {
    stopOrchestrator();
  },
};
