// SPDX-License-Identifier: AGPL-3.0-only
// Backtest = run the unchanged script on a venue's closed candles from a fixed
// history anchor, then normalize the engine's own ledger.
import { PineTS } from "pinets";
import { type BacktestRequest, type BacktestResult, MAX_BACKTEST_BARS } from "../protocol.ts";
import { prepareScript } from "./compile.ts";
import { classifyScriptError, EngineError } from "./errors.ts";
import { type EngineCandle, type EngineContext, normalizeStrategyRun } from "./normalize.ts";
import { type ProviderFactory, venueProvider } from "./providers/index.ts";
import { lastClosedBarOpen, timeframeMs } from "./timeframes.ts";
import { withTradeWindow } from "./trade-window.ts";
import { ENGINE, requireSupportedPineVersion } from "./version.ts";

const DEFAULT_HTF_LOOKBACK_MS = 730 * 24 * 3_600_000;

export type BacktestDeps = {
  providerFactory?: ProviderFactory;
  now?: () => number;
  requireCompleteHistory?: boolean;
};

export async function runBacktest(
  request: BacktestRequest,
  deps: BacktestDeps = {}
): Promise<BacktestResult> {
  const started = Date.now();
  const now = deps.now?.() ?? Date.now();
  requireSupportedPineVersion(request.source);

  const step = timeframeMs(request.timeframe);
  const until = lastClosedBarOpen(request.timeframe, Math.min(request.to ?? now, now)) + step;
  if (until <= request.from) {
    throw new EngineError("bad_request", "no closed bars between `from` and `to`");
  }
  if ((until - request.from) / step > MAX_BACKTEST_BARS) {
    throw new EngineError("bad_request", `range is longer than ${MAX_BACKTEST_BARS} bars`);
  }
  const higherTimeframeFrom = request.higherTimeframeFrom ?? request.from - DEFAULT_HTF_LOOKBACK_MS;
  const provider = (deps.providerFactory ?? venueProvider)(request.venue, {
    requireCompleteHistory: deps.requireCompleteHistory,
    chartTimeframe: request.timeframe,
    chartFrom: request.from,
    higherTimeframeFrom,
    until,
  });
  const tickerId = `${request.venue.toUpperCase()}:${request.symbol}`;

  // Load the chart series and market spec first, so venue errors are reported as
  // market-data errors rather than script errors. PineTS reuses the cached bars.
  let chart: Awaited<ReturnType<typeof provider.getMarketData>>;
  try {
    chart = await provider.getMarketData(tickerId, request.timeframe);
    if (deps.requireCompleteHistory && (!chart.length || chart.at(-1)?.openTime !== until - step)) {
      throw new EngineError("candle_not_ready", "the requested candle is not published yet");
    }
    if (chart.length === 0)
      throw new Error(`no ${request.timeframe} candles for ${tickerId} in the window`);
    await provider.getSymbolInfo(tickerId);
  } catch (error) {
    if (error instanceof EngineError) throw error;
    throw new EngineError(
      "market_data_failed",
      error instanceof Error ? error.message : String(error)
    );
  }
  if (
    deps.requireCompleteHistory &&
    (chart[0]?.openTime !== request.from || chart.length !== (until - request.from) / step)
  ) {
    throw new EngineError(
      "market_data_failed",
      "chart history is incomplete; refusing to advance the cursor"
    );
  }

  const indicator = prepareScript(request.source, request.inputs);
  if (indicator.getDeclarationType() !== "strategy") {
    throw new EngineError(
      "not_a_strategy",
      "only strategy() scripts place orders; this is an indicator()"
    );
  }

  let ctx: EngineContext & { marketData?: EngineCandle[] };
  try {
    const run = await withTradeWindow(request.tradeFrom ?? null, () =>
      new PineTS(provider, tickerId, request.timeframe, undefined, request.from, until).run(
        indicator
      )
    );
    ctx = run as unknown as EngineContext & { marketData?: EngineCandle[] };
  } catch (error) {
    throw classifyScriptError(error, "runtime_failed");
  }

  const normalized = normalizeStrategyRun(
    { ctx, candles: ctx.marketData ?? [], symbol: tickerId, timeframe: request.timeframe },
    { includeFills: request.include?.fills, includePlots: request.include?.plots }
  );
  if (!normalized.checks.positionMatchesEngine || !normalized.checks.exitsOnlyReduce) {
    throw new EngineError(
      "self_check_failed",
      `normalized fills disagree with the engine: ${JSON.stringify(normalized.checks)}`
    );
  }

  const marketDataMs = provider.stats.requests.reduce((sum, entry) => sum + entry.ms, 0);
  const totalMs = Date.now() - started;
  const last = ctx.marketData?.at(-1);
  return {
    ok: true,
    venue: request.venue,
    window: {
      from: request.from,
      to: until,
      tradeFrom: request.tradeFrom ?? null,
      higherTimeframeFrom,
    },
    engine: ENGINE,
    timing: { marketDataMs, runMs: Math.max(0, totalMs - marketDataMs), totalMs },
    lastBar: last ? { openTime: last.openTime, close: last.close } : null,
    ...normalized,
  };
}
