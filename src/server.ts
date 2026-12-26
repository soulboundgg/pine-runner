// SPDX-License-Identifier: AGPL-3.0-only
// pine-runner: Render private service. Runs Pine Script strategies unchanged
// (PineTS, AGPL-3.0) and returns normalized output. It never places orders and
// holds no keys; agents act on what it returns.
//
//   GET  /health        unsigned; engine version, pool load, source URL (AGPL §13)
//   POST /v1/compile    { source, inputs? }                 → CompileResult
//   POST /v1/backtest   { source, venue, symbol, timeframe, from, ... } → BacktestResult
//   POST /v1/backtest/jobs          same body as /v1/backtest  → BacktestJobView (queued)
//   POST /v1/backtest/jobs/status   { jobId }                  → BacktestJobView
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { availableParallelism } from "node:os";
import { verifyPineRunnerRequest } from "./auth.ts";
import { BacktestJobs } from "./backtest-jobs.ts";
import type { DataBudgets } from "./engine/backtest.ts";
import { EngineError } from "./engine/errors.ts";
import { createVenueMarketFetcher } from "./engine/providers/index.ts";
import { notReadyRun } from "./engine/run-identity.ts";
import { ENGINE } from "./engine/version.ts";
import type { Job, TimedJobResult } from "./jobs.ts";
import { LiveCandles } from "./live-candles.ts";
import { MarketDataCache } from "./market-cache.ts";
import { PoolError, WorkerPool } from "./pool.ts";
import {
  type ErrorBody,
  type ErrorCode,
  PINE_RUNNER_PATHS,
  parseBacktestRequest,
  parseCompileRequest,
  parseJobStatusRequest,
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
  history_loading: 503,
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
    // Background backtests: their own threads, so long windows never delay live
    // candles, and a longer timeout than synchronous requests.
    jobWorkers: intFromEnv("PINE_RUNNER_JOB_WORKERS", 1),
    jobTimeoutMs: intFromEnv("PINE_RUNNER_JOB_TIMEOUT_MS", 240_000),
    maxJobs: intFromEnv("PINE_RUNNER_MAX_JOBS", 32),
    jobTtlMs: intFromEnv("PINE_RUNNER_JOB_TTL_MS", 15 * 60_000),
    // Where users can get this program's source (AGPL-3.0 §13).
    sourceUrl: process.env.PINE_RUNNER_SOURCE_URL?.trim() || null,
  };
}

/** Leaves time to run the script before `timeoutMs`. */
function dataBudgets(timeoutMs: number): DataBudgets {
  return { historyMs: timeoutMs * 0.5, optionalMs: timeoutMs * 0.3 };
}

const config = readConfig();
const runCache = new RunCache();
const marketCache = new MarketDataCache(createVenueMarketFetcher());
const liveCandles = new LiveCandles(marketCache, config.timeoutMs);
const pool = new WorkerPool({
  workerUrl: new URL("./worker.mjs", import.meta.url),
  size: config.workers,
  timeoutMs: config.timeoutMs,
  maxHeapMb: config.maxHeapMb,
  maxQueue: config.maxQueue,
  marketCache,
  budgets: dataBudgets(config.timeoutMs),
});

const jobPool = new WorkerPool({
  workerUrl: new URL("./worker.mjs", import.meta.url),
  size: config.jobWorkers,
  timeoutMs: config.jobTimeoutMs,
  maxHeapMb: config.maxHeapMb,
  maxQueue: config.maxJobs,
  marketCache,
  budgets: dataBudgets(config.jobTimeoutMs),
});
const backtestJobs = new BacktestJobs((job, hooks) => jobPool.runTimed(job, hooks), {
  ttlMs: config.jobTtlMs,
  maxJobs: config.maxJobs,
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

function formatTimingSuffix(
  timed: TimedJobResult | null,
  runCacheHit?: boolean,
  candlesMs?: number
): string {
  const parts: string[] = [];
  if (candlesMs !== undefined) parts.push(`candles=${candlesMs}ms`);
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
      jobPool: jobPool.stats,
      jobs: backtestJobs.stats,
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

  if (path === PINE_RUNNER_PATHS.backtestJobs) {
    const payload = parseBacktestRequest(body);
    const target = jobTargetLabel({ kind: "backtest", payload });
    const started = backtestJobs.start(payload, (settled) => {
      const outcome = settled.error ? `failed: ${settled.error.code}` : "ok";
      const ms = (settled.finishedAt ?? 0) - settled.createdAt;
      console.info(`[pine-runner] job ${settled.jobId} ${target} ${outcome} in ${ms} ms`);
    });
    sendJson(res, 202, started);
    return;
  }
  if (path === PINE_RUNNER_PATHS.backtestJobStatus) {
    const { jobId } = parseJobStatusRequest(body);
    const job = backtestJobs.get(jobId);
    if (!job) {
      sendError(res, "not_found", "no such job; it may have expired or the service restarted");
      return;
    }
    sendJson(res, 200, job);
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
  let candlesMs: number | undefined;
  let result: import("./jobs.ts").JobResult;
  try {
    if (job.kind === "run") {
      const cached = await runCache.runDetailed(job.payload, async (payload) => {
        const candlesFrom = Date.now();
        const ready = await liveCandles.load(payload);
        candlesMs = Date.now() - candlesFrom;
        if (!ready) return notReadyRun(payload);
        timed = await pool.runTimed({ kind: "run", payload });
        if (timed.meta?.series) liveCandles.remember(payload, timed.meta.series);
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
    `[pine-runner] ${label} ok in ${Date.now() - started} ms${formatTimingSuffix(timed, runCacheHit, candlesMs)}`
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
  void Promise.all([pool.close(), jobPool.close()]).finally(() => process.exit(0));
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
