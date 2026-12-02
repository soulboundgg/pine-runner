// SPDX-License-Identifier: AGPL-3.0-only
// pine-runner: Render private service. Runs Pine Script strategies unchanged
// (PineTS, AGPL-3.0) and returns normalized output. It never places orders and
// holds no keys; agents act on what it returns.
//
//   GET  /health        unsigned; engine version, pool load, source URL (AGPL §13)
//   POST /v1/compile    { source, inputs? }                 → CompileResult
//   POST /v1/backtest   { source, venue, symbol, timeframe, from, ... } → BacktestResult
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { availableParallelism } from "node:os";
import { verifyPineRunnerRequest } from "./auth.ts";
import { EngineError } from "./engine/errors.ts";
import { createVenueMarketFetcher } from "./engine/providers/index.ts";
import { ENGINE } from "./engine/version.ts";
import type { Job, TimedJobResult } from "./jobs.ts";
import { MarketDataCache } from "./market-cache.ts";
import { PoolError, WorkerPool } from "./pool.ts";
import {
  type ErrorBody,
  type ErrorCode,
  PINE_RUNNER_PATHS,
  parseBacktestRequest,
  parseCompileRequest,
  parseRunRequest,
  RequestError,
} from "./protocol.ts";
import { RunCache } from "./run-cache.ts";

const MAX_BODY_BYTES = 1024 * 1024;

const STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  not_found: 404,
  payload_too_large: 413,
  busy: 503,
  timeout: 504,
  missing_version: 422,
  unsupported_version: 422,
  transpile_failed: 422,
  runtime_failed: 422,
  not_a_strategy: 422,
  market_data_failed: 502,
  self_check_failed: 500,
  candle_not_ready: 425,
  internal: 500,
};

function intFromEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function readConfig() {
  const insecureDev = process.env.PINE_RUNNER_INSECURE_DEV === "1";
  if (insecureDev && process.env.NODE_ENV === "production") {
    throw new Error("PINE_RUNNER_INSECURE_DEV=1 is not allowed with NODE_ENV=production");
  }
  const secret = process.env.PINE_RUNNER_SECRET?.trim() ?? "";
  if (!secret && !insecureDev) {
    throw new Error(
      "PINE_RUNNER_SECRET is required (or PINE_RUNNER_INSECURE_DEV=1 for local runs)"
    );
  }
  return {
    port: intFromEnv("PORT", 10000),
    secret,
    insecureDev,
    workers: intFromEnv("PINE_RUNNER_WORKERS", Math.min(4, availableParallelism())),
    timeoutMs: intFromEnv("PINE_RUNNER_TIMEOUT_MS", 30_000),
    maxHeapMb: intFromEnv("PINE_RUNNER_MAX_HEAP_MB", 512),
    maxQueue: intFromEnv("PINE_RUNNER_MAX_QUEUE", 64),
    // Where users can get this program's source (AGPL-3.0 §13).
    sourceUrl: process.env.PINE_RUNNER_SOURCE_URL?.trim() || null,
  };
}

const config = readConfig();
const runCache = new RunCache();
const marketCache = new MarketDataCache(createVenueMarketFetcher());
const pool = new WorkerPool({
  workerUrl: new URL("./worker.mjs", import.meta.url),
  size: config.workers,
  timeoutMs: config.timeoutMs,
  maxHeapMb: config.maxHeapMb,
  maxQueue: config.maxQueue,
  marketCache,
});

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendError(res: ServerResponse, code: ErrorCode, message: string): void {
  sendJson(res, STATUS[code], { ok: false, error: { code, message } } satisfies ErrorBody);
}

async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function headersOf(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === "string") headers.set(key, value);
    else if (Array.isArray(value)) headers.set(key, value.join(", "));
  }
  return headers;
}

function toJob(path: string, body: unknown): Job | null {
  if (path === PINE_RUNNER_PATHS.compile)
    return { kind: "compile", payload: parseCompileRequest(body) };
  if (path === PINE_RUNNER_PATHS.backtest)
    return { kind: "backtest", payload: parseBacktestRequest(body) };
  if (path === PINE_RUNNER_PATHS.run) return { kind: "run", payload: parseRunRequest(body) };
  return null;
}

function jobTargetLabel(job: Job): string {
  if (job.kind === "compile") return "compile";
  return `${job.kind} ${job.payload.venue.toUpperCase()}:${job.payload.symbol} ${job.payload.timeframe}`;
}

function formatTimingSuffix(timed: TimedJobResult | null, runCacheHit?: boolean): string {
  const parts: string[] = [];
  if (timed) {
    parts.push(`queue=${timed.queueMs}ms`);
    if (timed.meta) {
      parts.push(`fetch=${timed.meta.marketDataMs}ms`);
      parts.push(`run=${timed.meta.runMs}ms`);
      if (timed.meta.bars > 0) parts.push(`bars=${timed.meta.bars}`);
      const totalFetches = timed.meta.cacheHits + timed.meta.cacheMisses;
      if (totalFetches > 0) parts.push(`candleCache=${timed.meta.cacheHits}/${totalFetches}`);
    }
  }
  if (runCacheHit !== undefined) parts.push(`runCache=${runCacheHit ? "hit" : "miss"}`);
  return parts.length ? ` (${parts.join(" ")})` : "";
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = new URL(req.url ?? "/", "http://pine-runner").pathname;

  if (req.method === "GET" && path === PINE_RUNNER_PATHS.health) {
    sendJson(res, 200, {
      ok: true,
      engine: ENGINE,
      pool: pool.stats,
      license: "AGPL-3.0-only",
      source: config.sourceUrl,
    });
    return;
  }
  if (req.method !== "POST") {
    sendError(res, "not_found", `no route for ${req.method} ${path}`);
    return;
  }

  const raw = await readBody(req);
  if (raw === null) {
    sendError(res, "payload_too_large", `body is larger than ${MAX_BODY_BYTES} bytes`);
    return;
  }

  if (!config.insecureDev) {
    const auth = verifyPineRunnerRequest({
      secret: config.secret,
      method: "POST",
      path,
      body: raw,
      headers: headersOf(req),
    });
    if (!auth.ok) {
      sendError(res, "unauthorized", auth.reason);
      return;
    }
  }

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    sendError(res, "bad_request", "body is not valid JSON");
    return;
  }

  const job = toJob(path, body);
  if (!job) {
    sendError(res, "not_found", `no route for POST ${path}`);
    return;
  }

  const started = Date.now();
  const label = jobTargetLabel(job);
  let timed: TimedJobResult | null = null;
  let runCacheHit: boolean | undefined;
  let result: import("./jobs.ts").JobResult;
  try {
    if (job.kind === "run") {
      const cached = await runCache.runDetailed(job.payload, async (payload) => {
        timed = await pool.runTimed({ kind: "run", payload });
        return timed.result as import("./protocol.ts").RunResult;
      });
      result = cached.result;
      runCacheHit = cached.cacheHit;
    } else {
      timed = await pool.runTimed(job);
      result = timed.result;
    }
  } catch (error) {
    if (
      error instanceof RequestError ||
      error instanceof PoolError ||
      error instanceof EngineError
    ) {
      console.info(
        `[pine-runner] ${label} failed in ${Date.now() - started} ms: ${error.code}: ${error.message}`
      );
    }
    throw error;
  }
  console.info(
    `[pine-runner] ${label} ok in ${Date.now() - started} ms${formatTimingSuffix(timed, runCacheHit)}`
  );
  sendJson(res, 200, result);
}

const server = createServer((req, res) => {
  handle(req, res).catch((error: unknown) => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (
      error instanceof RequestError ||
      error instanceof PoolError ||
      error instanceof EngineError
    ) {
      console.info(`[pine-runner] ${req.url} failed: ${error.code}: ${error.message}`);
      sendError(res, error.code, error.message);
      return;
    }
    console.error("[pine-runner] request failed", error);
    sendError(res, "internal", "internal error");
  });
});

server.listen(config.port, () => {
  console.info(
    `[pine-runner] listening on :${config.port} (pinets ${ENGINE.version}, ${config.workers} workers, ` +
      `${config.timeoutMs} ms timeout${config.insecureDev ? ", INSECURE DEV: requests are not verified" : ""})`
  );
});

function shutdown(signal: string): void {
  console.info(`[pine-runner] ${signal}: shutting down`);
  server.close();
  void pool.close().finally(() => process.exit(0));
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
