export interface TestEndpointSnapshot {
  url: string;
  statusCode: number;
  delayMs: number;
  hits: number;
  lastHitAt: string | null;
}

export interface TestEndpointProbeResult {
  statusCode: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
  durationMs: number;
}

const STATUS_TEXT: Record<number, string> = {
  200: "OK",
  201: "Created",
  204: "No Content",
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
};

const cfg = {
  port: 0,
  statusCode: 200,
  delayMs: 0,
  hits: 0,
  lastHitAt: null as string | null,
};

export function initTestEndpoint(port: number): string {
  cfg.port = port;
  return `http://127.0.0.1:${port}/health`;
}

export function getTestEndpointSnapshot(): TestEndpointSnapshot | null {
  if (!cfg.port) return null;
  return {
    url: `http://127.0.0.1:${cfg.port}/health`,
    statusCode: cfg.statusCode,
    delayMs: cfg.delayMs,
    hits: cfg.hits,
    lastHitAt: cfg.lastHitAt,
  };
}

export function updateTestEndpoint(patch: {
  statusCode?: number;
  delayMs?: number;
  resetHits?: boolean;
}): TestEndpointSnapshot | null {
  if (!cfg.port) return null;
  if (
    typeof patch.statusCode === "number" &&
    patch.statusCode >= 100 &&
    patch.statusCode <= 599
  ) {
    cfg.statusCode = Math.floor(patch.statusCode);
  }
  if (
    typeof patch.delayMs === "number" &&
    patch.delayMs >= 0 &&
    patch.delayMs <= 30_000
  ) {
    cfg.delayMs = Math.floor(patch.delayMs);
  }
  if (patch.resetHits) {
    cfg.hits = 0;
    cfg.lastHitAt = null;
  }
  return getTestEndpointSnapshot();
}

export function isBuiltInTestEndpointUrl(rawUrl: string): boolean {
  if (!cfg.port) return false;
  try {
    const u = new URL(rawUrl);
    return (
      (u.hostname === "127.0.0.1" || u.hostname === "localhost") &&
      Number(u.port) === cfg.port
    );
  } catch {
    return false;
  }
}

export async function hitBuiltInTestEndpoint(
  method = "GET",
): Promise<TestEndpointProbeResult> {
  const started = Date.now();
  cfg.hits++;
  cfg.lastHitAt = new Date().toISOString();
  if (cfg.delayMs > 0) {
    await new Promise((r) => setTimeout(r, cfg.delayMs));
  }
  const code = cfg.statusCode;
  const body =
    method.toUpperCase() === "HEAD"
      ? ""
      : JSON.stringify({
          ok: code >= 200 && code < 400,
          statusCode: code,
          hits: cfg.hits,
          timestamp: cfg.lastHitAt,
        });
  return {
    statusCode: code,
    statusText: STATUS_TEXT[code] || (code >= 400 ? "Error" : "OK"),
    headers: {
      "content-type": "application/json",
      "x-oneuptime-test-endpoint": "in-process",
    },
    body,
    durationMs: Math.max(1, Date.now() - started),
  };
}
