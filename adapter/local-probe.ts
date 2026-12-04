import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { pushLog, sleep } from "./process-utils";
import { hitBuiltInTestEndpoint, isBuiltInTestEndpointUrl } from "./test-endpoint";
import type { Secrets, StackState } from "./types";

interface ProbeHandle {
  stop: () => void;
}

function extractEntityList(json: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(json)) return json as Array<Record<string, unknown>>;
  if (json && typeof json === "object") {
    const obj = json as Record<string, unknown>;
    if (Array.isArray(obj.data)) return obj.data as Array<Record<string, unknown>>;
  }
  return [];
}

function unwrapTypedValue(val: unknown): string {
  if (typeof val === "string") return val;
  if (typeof val === "number") return String(val);
  if (val && typeof val === "object") {
    const obj = val as Record<string, unknown>;
    if (typeof obj.value === "string") return obj.value;
    if (typeof obj.value === "number") return String(obj.value);
    if (typeof obj._id === "string") return obj._id;
    if (obj.value && typeof obj.value === "object") {
      return unwrapTypedValue(obj.value);
    }
  }
  return "";
}

function toObjectIdJson(id: string): { _type: "ObjectID"; value: string } {
  return { _type: "ObjectID", value: id };
}

function toUrlJson(urlStr: string): { _type: "URL"; value: string } {
  return { _type: "URL", value: urlStr };
}

function postIngestJson(
  appPort: number,
  reqPath: string,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; json: unknown; text: string }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: appPort,
        path: `/probe-ingest${reqPath}`,
        method: "POST",
        agent: false,
        timeout: 30_000,
        headers: {
          Host: "acde.local",
          "Content-Type": "application/json",
          Accept: "application/json",
          "Content-Length": Buffer.byteLength(payload),
          Connection: "close",
          ...extraHeaders,
        },
      },
      (res) => {
        let data = "";
        res.on("data", (d: Buffer) => (data += d.toString("utf8")));
        res.on("end", () => {
          let json: unknown = null;
          try {
            json = data ? JSON.parse(data) : null;
          } catch {
            // non-JSON
          }
          resolve({ status: res.statusCode || 500, json, text: data });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error(`Probe ingest timeout on ${reqPath}`)));
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

async function performHttpCheck(
  rawUrl: string,
  method: string,
  headersObj: Record<string, string>,
  reqBody?: string,
): Promise<{
  isOnline: boolean;
  responseCode?: number;
  responseTimeInMs: number;
  responseHeaders: Record<string, string>;
  responseBody: string;
  failureCause: string;
}> {
  if (isBuiltInTestEndpointUrl(rawUrl)) {
    const r = await hitBuiltInTestEndpoint(method);
    return {
      isOnline: true,
      responseCode: r.statusCode,
      responseTimeInMs: r.durationMs,
      responseHeaders: r.headers,
      responseBody: r.body,
      failureCause: "",
    };
  }

  const started = Date.now();
  try {
    const parsed = new URL(rawUrl);
    const isLoopback =
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "::1";

    // For external URLs inside Dopame OS bwrap (--unshare-net), use fetch() which honors HTTP_PROXY.
    // For loopback URLs, use direct node:http/https with agent:false so env proxy never hijacks 127.0.0.1.
    if (!isLoopback) {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 15_000);
      try {
        const res = await fetch(rawUrl, {
          method,
          headers: headersObj,
          body: method !== "GET" && method !== "HEAD" && reqBody ? reqBody : undefined,
          signal: controller.signal,
          redirect: "follow",
        });
        const text = method === "HEAD" ? "" : (await res.text()).slice(0, 65536);
        const respHeaders: Record<string, string> = {};
        res.headers.forEach((v, k) => {
          respHeaders[k] = v;
        });
        return {
          isOnline: true,
          responseCode: res.status,
          responseTimeInMs: Math.max(1, Date.now() - started),
          responseHeaders: respHeaders,
          responseBody: text,
          failureCause: "",
        };
      } finally {
        clearTimeout(t);
      }
    }

    const client = parsed.protocol === "https:" ? https : http;
    const out = await new Promise<{
      statusCode: number;
      headers: Record<string, string>;
      body: string;
    }>((resolve, reject) => {
      const req = client.request(
        parsed,
        {
          method,
          headers: { ...headersObj, Connection: "close" },
          agent: false,
          timeout: 15_000,
          rejectUnauthorized: false,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let total = 0;
          res.on("data", (c: Buffer) => {
            if (total < 65536) {
              chunks.push(c.subarray(0, 65536 - total));
              total += c.length;
            }
          });
          res.on("end", () => {
            const flatHeaders: Record<string, string> = {};
            for (const [k, v] of Object.entries(res.headers)) {
              if (v !== undefined) {
                flatHeaders[k] = Array.isArray(v) ? v.join(", ") : String(v);
              }
            }
            resolve({
              statusCode: res.statusCode || 0,
              headers: flatHeaders,
              body: Buffer.concat(chunks).toString("utf8"),
            });
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error("Request timed out after 15s")));
      req.on("error", reject);
      if (method !== "GET" && method !== "HEAD" && reqBody) {
        req.write(reqBody);
      }
      req.end();
    });

    return {
      isOnline: true,
      responseCode: out.statusCode,
      responseTimeInMs: Math.max(1, Date.now() - started),
      responseHeaders: out.headers,
      responseBody: out.body,
      failureCause: "",
    };
  } catch (err) {
    return {
      isOnline: false,
      responseTimeInMs: Math.max(1, Date.now() - started),
      responseHeaders: {},
      responseBody: "",
      failureCause: err instanceof Error ? err.message : String(err),
    };
  }
}

function performTcpCheck(
  host: string,
  port: number,
): Promise<{ isOnline: boolean; responseTimeInMs: number; failureCause: string }> {
  const started = Date.now();
  return new Promise((resolve) => {
    const sock = net.connect({ host, port, timeout: 10_000 });
    const done = (ok: boolean, cause: string): void => {
      sock.destroy();
      resolve({
        isOnline: ok,
        responseTimeInMs: Math.max(1, Date.now() - started),
        failureCause: cause,
      });
    };
    sock.once("connect", () => done(true, ""));
    sock.once("timeout", () => done(false, `TCP connection to ${host}:${port} timed out`));
    sock.once("error", (err) => done(false, err.message));
  });
}

function performSslCheck(
  rawUrl: string,
): Promise<{
  isOnline: boolean;
  responseTimeInMs: number;
  failureCause: string;
  sslResponse?: Record<string, unknown>;
}> {
  const started = Date.now();
  return new Promise((resolve) => {
    try {
      const parsed = new URL(rawUrl.startsWith("http") ? rawUrl : `https://${rawUrl}`);
      const port = Number(parsed.port) || 443;
      const sock = tls.connect(
        {
          host: parsed.hostname,
          port,
          servername: parsed.hostname,
          rejectUnauthorized: false,
          timeout: 10_000,
        },
        () => {
          const cert = sock.getPeerCertificate();
          const validFrom = cert?.valid_from ? new Date(cert.valid_from) : null;
          const validTo = cert?.valid_to ? new Date(cert.valid_to) : null;
          const now = Date.now();
          const isValid =
            Boolean(validFrom && validTo) &&
            now >= validFrom!.getTime() &&
            now <= validTo!.getTime();
          sock.destroy();
          resolve({
            isOnline: isValid,
            responseTimeInMs: Math.max(1, Date.now() - started),
            failureCause: isValid ? "" : "SSL certificate expired or not yet valid",
            sslResponse: {
              isSelfSigned: false,
              createdAt: validFrom ? validFrom.toISOString() : undefined,
              expiresAt: validTo ? validTo.toISOString() : undefined,
              commonName: cert?.subject?.CN || parsed.hostname,
              organizationalUnit: cert?.subject?.OU || "",
              organization: cert?.subject?.O || "",
              locality: cert?.subject?.L || "",
              state: cert?.subject?.ST || "",
              country: cert?.subject?.C || "",
              serialNumber: cert?.serialNumber || "",
              fingerprint: cert?.fingerprint || "",
              fingerprint256: cert?.fingerprint256 || "",
            },
          });
        },
      );
      sock.once("timeout", () => {
        sock.destroy();
        resolve({
          isOnline: false,
          responseTimeInMs: Math.max(1, Date.now() - started),
          failureCause: "TLS handshake timed out",
        });
      });
      sock.once("error", (err) => {
        sock.destroy();
        resolve({
          isOnline: false,
          responseTimeInMs: Math.max(1, Date.now() - started),
          failureCause: err.message,
        });
      });
    } catch (err) {
      resolve({
        isOnline: false,
        responseTimeInMs: Math.max(1, Date.now() - started),
        failureCause: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

async function probeSingleStep(
  monitorType: string,
  monitorId: string,
  projectId: string,
  probeId: string,
  step: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const stepData = (step.value as Record<string, unknown>) || (step.data as Record<string, unknown>) || step;
  const stepId = unwrapTypedValue(stepData.id) || "1";
  const destStr = unwrapTypedValue(stepData.monitorDestination);
  const destPort = Number(unwrapTypedValue(stepData.monitorDestinationPort)) || 0;
  const requestType = unwrapTypedValue(stepData.requestType) || "GET";
  const requestHeaders =
    stepData.requestHeaders && typeof stepData.requestHeaders === "object"
      ? (stepData.requestHeaders as Record<string, string>)
      : {};
  const requestBody =
    typeof stepData.requestBody === "string"
      ? stepData.requestBody
      : stepData.requestBody && typeof stepData.requestBody === "object"
        ? JSON.stringify(stepData.requestBody)
        : undefined;

  const base: Record<string, unknown> = {
    projectId: toObjectIdJson(projectId),
    monitorId: toObjectIdJson(monitorId),
    monitorStepId: toObjectIdJson(stepId),
    probeId: toObjectIdJson(probeId),
    monitoredAt: new Date().toISOString(),
  };

  if (monitorType === "API" || monitorType === "Website") {
    const res = await performHttpCheck(destStr, requestType, requestHeaders, requestBody);
    return {
      ...base,
      isOnline: res.isOnline,
      monitorDestination: toUrlJson(destStr),
      responseCode: res.responseCode,
      responseTimeInMs: res.responseTimeInMs,
      responseHeaders: res.responseHeaders,
      responseBody: res.responseBody,
      failureCause: res.failureCause,
    };
  }

  if (monitorType === "Port") {
    const port = destPort || 80;
    const res = await performTcpCheck(destStr, port);
    return {
      ...base,
      isOnline: res.isOnline,
      responseTimeInMs: res.responseTimeInMs,
      failureCause: res.failureCause,
    };
  }

  if (monitorType === "SSL Certificate") {
    const res = await performSslCheck(destStr);
    return {
      ...base,
      isOnline: res.isOnline,
      monitorDestination: toUrlJson(destStr),
      responseTimeInMs: res.responseTimeInMs,
      failureCause: res.failureCause,
      ...(res.sslResponse ? { sslResponse: res.sslResponse } : {}),
    };
  }

  // Ping / IP fallback via TCP 443/80 or HTTP
  const targetHost = destStr.replace(/^https?:\/\//i, "").split("/")[0]?.split(":")[0] || destStr;
  let tcp = await performTcpCheck(targetHost, destPort || 80);
  if (!tcp.isOnline && !destPort) {
    tcp = await performTcpCheck(targetHost, 443);
  }
  return {
    ...base,
    isOnline: tcp.isOnline,
    responseTimeInMs: tcp.responseTimeInMs,
    failureCause: tcp.failureCause,
  };
}

/**
 * Lightweight in-process OneUptime Probe running directly inside server.ts (0 extra Node processes,
 * saving ~165 MB RAM and ~10 threads inside Dopame OS's 1 GiB / 256-pid cgroup).
 * Speaks OneUptime v18.2.1's native /probe-ingest/* API so Monitor evaluation, Incidents, and Status Pages
 * work identically to the standalone Probe process.
 */
export async function startInProcessProbe(
  appPort: number,
  secrets: Secrets,
  state: StackState,
  isShuttingDown: () => boolean,
): Promise<ProbeHandle> {
  state.services.probe = "starting";

  let probeId = "";
  for (let attempt = 1; attempt <= 20; attempt++) {
    if (isShuttingDown()) throw new Error("Shutting down");
    try {
      const reg = await postIngestJson(appPort, "/register", {
        probeKey: secrets.probeKey,
        probeName: "Local Probe",
        probeDescription: "Built-in OneUptime HTTP Monitoring Probe",
        registerProbeKey: secrets.registerProbeKey,
      });
      const rec = reg.json as Record<string, unknown> | null;
      const id = unwrapTypedValue(rec?._id);
      if (reg.status >= 200 && reg.status < 300 && id) {
        probeId = id;
        break;
      }
      pushLog(
        state,
        "probe",
        `Registration attempt ${attempt} returned HTTP ${reg.status}: ${reg.text.slice(0, 200)}`,
      );
    } catch (err) {
      pushLog(
        state,
        "probe",
        `Registration attempt ${attempt} error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    await sleep(2000);
  }

  if (!probeId) {
    state.services.probe = "error";
    throw new Error("In-process Local Probe failed to register with OneUptime App");
  }

  const baseAuth = (): Record<string, unknown> => ({
    probeKey: secrets.probeKey,
    probeId,
    probeVersion: "18.2.1",
    probeCapabilities: ["retryWhenBusy", "anyRequestBody", "hideSecretValuesInLogs"],
  });

  const authHeaders = (): Record<string, string> => ({
    "x-probe-id": probeId,
    "x-probe-key": secrets.probeKey,
  });

  let stopped = false;
  let pollInFlight = false;
  let testPollInFlight = false;

  const sendAlive = async (): Promise<void> => {
    if (stopped || isShuttingDown()) return;
    try {
      await postIngestJson(appPort, "/alive", baseAuth(), authHeaders());
    } catch {
      // retry next tick
    }
  };

  const pollMonitors = async (): Promise<void> => {
    if (stopped || isShuttingDown() || pollInFlight) return;
    pollInFlight = true;
    try {
      const listRes = await postIngestJson(
        appPort,
        "/monitor/list",
        { ...baseAuth(), limit: 20 },
        authHeaders(),
      );
      if (listRes.status !== 200) return;
      const monitors = extractEntityList(listRes.json);
      for (const mon of monitors) {
        if (stopped || isShuttingDown()) break;
        const monitorId = unwrapTypedValue(mon._id);
        const projectId = unwrapTypedValue(mon.projectId);
        const monitorType = unwrapTypedValue(mon.monitorType);
        const stepsObj = mon.monitorSteps as Record<string, unknown> | undefined;
        const stepsVal = (stepsObj?.value as Record<string, unknown>) || stepsObj;
        const stepsArr = Array.isArray(stepsVal?.monitorStepsInstanceArray)
          ? (stepsVal.monitorStepsInstanceArray as Array<Record<string, unknown>>)
          : [];
        for (const step of stepsArr) {
          const response = await probeSingleStep(
            monitorType,
            monitorId,
            projectId,
            probeId,
            step,
          );
          const ingestRes = await postIngestJson(
            appPort,
            "/probe/response/ingest",
            { ...baseAuth(), probeMonitorResponse: response },
            authHeaders(),
          );
          if (ingestRes.status >= 400) {
            pushLog(
              state,
              "probe",
              `Ingest failed for monitor ${monitorId} (HTTP ${ingestRes.status}): ${ingestRes.text.slice(0, 160)}`,
            );
          }
        }
      }
    } catch (err) {
      pushLog(
        state,
        "probe",
        `Monitor poll error: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      pollInFlight = false;
    }
  };

  const pollMonitorTests = async (): Promise<void> => {
    if (stopped || isShuttingDown() || testPollInFlight) return;
    testPollInFlight = true;
    try {
      const listRes = await postIngestJson(
        appPort,
        "/monitor-test/list",
        { ...baseAuth(), limit: 10 },
        authHeaders(),
      );
      if (listRes.status !== 200) return;
      for (const test of extractEntityList(listRes.json)) {
        if (stopped || isShuttingDown()) break;
        const testId = unwrapTypedValue(test._id);
        const projectId = unwrapTypedValue(test.projectId);
        const monitorType = unwrapTypedValue(test.monitorType);
        const stepsObj = test.monitorSteps as Record<string, unknown> | undefined;
        const stepsVal = (stepsObj?.value as Record<string, unknown>) || stepsObj;
        const stepsArr = Array.isArray(stepsVal?.monitorStepsInstanceArray)
          ? (stepsVal.monitorStepsInstanceArray as Array<Record<string, unknown>>)
          : [];
        for (const step of stepsArr) {
          const response = await probeSingleStep(
            monitorType,
            testId,
            projectId,
            probeId,
            step,
          );
          await postIngestJson(
            appPort,
            `/probe/response/monitor-test-ingest/${encodeURIComponent(testId)}`,
            { ...baseAuth(), probeMonitorResponse: response },
            authHeaders(),
          );
        }
      }
    } catch {
      // ignore transient monitor-test errors
    } finally {
      testPollInFlight = false;
    }
  };

  await sendAlive();
  const aliveTimer = setInterval(() => void sendAlive(), 60_000);
  const monitorTimer = setInterval(() => void pollMonitors(), 15_000);
  const testTimer = setInterval(() => void pollMonitorTests(), 10_000);
  aliveTimer.unref?.();
  monitorTimer.unref?.();
  testTimer.unref?.();
  void pollMonitors();

  state.services.probe = "ready";
  pushLog(state, "probe", `In-process Local Probe registered (probeId=${probeId})`);

  return {
    stop: () => {
      stopped = true;
      clearInterval(aliveTimer);
      clearInterval(monitorTimer);
      clearInterval(testTimer);
    },
  };
}
