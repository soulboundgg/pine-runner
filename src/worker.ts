// SPDX-License-Identifier: AGPL-3.0-only
// Worker thread: runs one PineTS job at a time. The pool kills and replaces this
// thread when a job runs past its timeout or memory cap, since a synchronous
// runaway script cannot be interrupted from inside its own thread.
import { type MessagePort, parentPort, workerData } from "node:worker_threads";
import { type BacktestDeps, type DataBudgets, runBacktest } from "./engine/backtest.ts";
import { compileScript } from "./engine/compile.ts";
import { EngineError } from "./engine/errors.ts";
import { assertIntrabarSupported } from "./engine/intrabar.ts";
import type { VenueProvider } from "./engine/providers/base.ts";
import { createVenueProviderWithCache } from "./engine/providers/index.ts";
import { runPine } from "./engine/run.ts";
import { assertTradeWindowSupported } from "./engine/trade-window.ts";
import type { Job, JobRequestMessage, JobResponseMessage, JobResult, JobRunMeta } from "./jobs.ts";
import { createPortMarketCache } from "./market-cache.ts";
import { RequestError } from "./protocol.ts";

assertTradeWindowSupported();
assertIntrabarSupported();

if (!parentPort) throw new Error("worker.ts must run as a worker thread");
const port = parentPort;

const { marketCachePort, budgets } = (workerData ?? {}) as {
  marketCachePort?: MessagePort;
  budgets?: DataBudgets;
};
const sharedCache = marketCachePort ? createPortMarketCache(marketCachePort) : undefined;
const baseFactory = createVenueProviderWithCache(sharedCache);

async function runJob(job: Job): Promise<{ result: JobResult; meta: JobRunMeta }> {
  const started = Date.now();
  if (job.kind === "compile") {
    const result = await compileScript(job.payload);
    return {
      result,
      meta: {
        marketDataMs: 0,
        runMs: Date.now() - started,
        bars: 0,
        cacheHits: 0,
        cacheMisses: 0,
      },
    };
  }
  const providers: VenueProvider[] = [];
  const deps: BacktestDeps = {
    budgets,
    providerFactory: (venue, window) => {
      const provider = baseFactory(venue, window);
      providers.push(provider);
      return provider;
    },
  };
  const result =
    job.kind === "run" ? await runPine(job.payload, deps) : await runBacktest(job.payload, deps);
  const requests = providers.flatMap((provider) => provider.stats.requests);
  const marketDataMs = requests.reduce((sum, entry) => sum + entry.ms, 0);
  const bars = requests.reduce((sum, entry) => sum + entry.bars, 0);
  const cacheHits = requests.filter((entry) => entry.cached === true).length;
  const cacheMisses = requests.filter((entry) => entry.cached !== true).length;
  const totalMs = Date.now() - started;
  return {
    result,
    meta: {
      marketDataMs,
      runMs: Math.max(0, totalMs - marketDataMs),
      bars,
      cacheHits,
      cacheMisses,
      series: requests.map(({ symbol, timeframe, from }) => ({ symbol, timeframe, from })),
    },
  };
}

function toErrorMessage(id: number, error: unknown): JobResponseMessage {
  if (error instanceof EngineError || error instanceof RequestError) {
    return { id, ok: false, error: { code: error.code, message: error.message } };
  }
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[pine-runner] job ${id} failed:`, error instanceof Error ? error.stack : error);
  return {
    id,
    ok: false,
    error: { code: "internal", message: message.split("\n")[0] ?? "internal error" },
  };
}

port.on("message", async ({ id, job }: JobRequestMessage) => {
  try {
    const { result, meta } = await runJob(job);
    port.postMessage({ id, ok: true, result, meta } satisfies JobResponseMessage);
  } catch (error) {
    port.postMessage(toErrorMessage(id, error));
  }
});
