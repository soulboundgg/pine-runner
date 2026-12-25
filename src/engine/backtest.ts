// SPDX-License-Identifier: AGPL-3.0-only
// Backtest = run the unchanged script on a venue's closed candles from a fixed
// history anchor, then normalize the engine's own ledger.
import { PineTS } from "pinets";
import {
  type BacktestRequest,
  type BacktestResult,
  type CostOverrides,
  MAX_BACKTEST_BARS,
} from "../protocol.ts";
import { type DeclarationProps, prepareScript } from "./compile.ts";
import { classifyScriptError, EngineError } from "./errors.ts";
import { withIntrabarFills } from "./intrabar.ts";
import { type EngineCandle, type EngineContext, normalizeStrategyRun } from "./normalize.ts";
import type { VenueProvider } from "./providers/base.ts";
import { type ProviderFactory, venueProvider } from "./providers/index.ts";
import type { FundingRate } from "./providers/types.ts";
import { lastClosedBarOpen, timeframeMs } from "./timeframes.ts";
import { withTradeWindow } from "./trade-window.ts";
import { FundingIndex, priceMarks } from "./valuation.ts";
import { ENGINE, requireSupportedPineVersion } from "./version.ts";
import { within } from "./within.ts";

const DEFAULT_HTF_LOOKBACK_MS = 730 * 24 * 3_600_000;

export type BacktestDeps = {
  providerFactory?: ProviderFactory;
  now?: () => number;
  requireCompleteHistory?: boolean;
  budgets?: DataBudgets;
};

/** How long a backtest waits for its candles, and for data it can do without. */
export type DataBudgets = { historyMs: number; optionalMs: number };

const DEFAULT_BUDGETS: DataBudgets = { historyMs: 10 * 60_000, optionalMs: 15_000 };
const HOUR_MS = 3_600_000;

function medianClose(chart: ReadonlyArray<{ close: number }>): number {
  const closes = chart
    .map((bar) => bar.close)
    .filter((close) => close > 0)
    .sort((a, b) => a - b);
  return closes[Math.floor(closes.length / 2)] ?? 0;
}

/**
 * Pine charges commission per fill as a percent of notional and slippage in
 * ticks. A percent slippage becomes ticks at the window's median close: exact
 * at that price, proportionally off as price moves away from it.
 */
export function costDeclarationProps(
  costs: CostOverrides,
  chart: ReadonlyArray<{ close: number }>,
  mintick: number
): { props: DeclarationProps; slippageTicks: number } {
  const price = medianClose(chart);
  const slippageTicks =
    mintick > 0 && price > 0 ? Math.round(((costs.slippagePct / 100) * price) / mintick) : 0;
  return {
    props: {
      commission_type: "percent",
      commission_value: costs.commissionPct,
      slippage: slippageTicks,
    },
    slippageTicks,
  };
}

/** Null when the venue can't answer: funding is optional and must not fail the run. */
async function loadFunding(
  provider: VenueProvider,
  tickerId: string,
  from: number,
  to: number
): Promise<FundingRate[] | null> {
  try {
    return await provider.getFunding(tickerId, from, to);
  } catch (error) {
    console.warn(`[pine-runner] no funding for ${tickerId}:`, String(error));
    return null;
  }
}

function findLastGapEnd(chart: ReadonlyArray<{ openTime: number }>, step: number): number | null {
  const after = chart.findLast((bar, i) => i > 0 && bar.openTime - step !== chart[i - 1]?.openTime);
  return after?.openTime ?? null;
}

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
  const budgets = deps.budgets ?? DEFAULT_BUDGETS;
  const tradeFrom = Math.max(request.from, request.tradeFrom ?? request.from);
  const fundingRates = request.funding ? loadFunding(provider, tickerId, tradeFrom, until) : null;

  // Load the chart series and market spec first, so venue errors are reported as
  // market-data errors rather than script errors. PineTS reuses the cached bars.
  let chart: Awaited<ReturnType<typeof provider.getMarketData>>;
  let mintick = 0;
  try {
    const loading = provider.getMarketData(tickerId, request.timeframe);
    const loaded = deps.requireCompleteHistory
      ? await loading
      : await within(loading, budgets.historyMs);
    if (!loaded) {
      throw new EngineError(
        "history_loading",
        `price history for ${tickerId} is still loading; try again in a minute`
      );
    }
    chart = loaded;
    if (deps.requireCompleteHistory && (!chart.length || chart.at(-1)?.openTime !== until - step)) {
      throw new EngineError("candle_not_ready", "the requested candle is not published yet");
    }
    if (chart.length === 0)
      throw new Error(`no ${request.timeframe} candles for ${tickerId} in the window`);
    mintick = Number((await provider.getSymbolInfo(tickerId))?.mintick) || 0;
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

  // Live runs price slippage over their whole history: that is their identity.
  const priced = deps.requireCompleteHistory
    ? chart
    : chart.filter((bar) => bar.openTime >= tradeFrom);
  const applied = request.costs ? costDeclarationProps(request.costs, priced, mintick) : null;
  const indicator = prepareScript(request.source, request.inputs, applied?.props);
  if (indicator.getDeclarationType() !== "strategy") {
    throw new EngineError(
      "not_a_strategy",
      "only strategy() scripts place orders; this is an indicator()"
    );
  }

  const intrabarOptions = request.intrabar
    ? {
        chartTimeframe: request.timeframe,
        timeframe: provider.finerTimeframe(request.timeframe, until - tradeFrom),
        load: (timeframe: string, at: number) => provider.getBarBlock(tickerId, timeframe, at),
        maxBlocks: provider.maxBlocks,
        budgetMs: budgets.optionalMs,
      }
    : null;
  let ctx: EngineContext & { marketData?: EngineCandle[] };
  let intrabar: BacktestResult["intrabar"];
  try {
    const run = await withIntrabarFills(intrabarOptions, () =>
      withTradeWindow(request.tradeFrom ?? null, () =>
        new PineTS(provider, tickerId, request.timeframe, undefined, request.from, until).run(
          indicator
        )
      )
    );
    ctx = run.value as unknown as EngineContext & { marketData?: EngineCandle[] };
    intrabar = run.stats;
  } catch (error) {
    throw classifyScriptError(error, "runtime_failed");
  }

  const normalized = normalizeStrategyRun(
    { ctx, candles: ctx.marketData ?? [], symbol: tickerId, timeframe: request.timeframe },
    {
      includeFills: request.include?.fills,
      includePlots: request.include?.plots,
      plotsFrom: request.tradeFrom,
    }
  );
  if (!normalized.checks.positionMatchesEngine || !normalized.checks.exitsOnlyReduce) {
    throw new EngineError(
      "self_check_failed",
      `normalized fills disagree with the engine: ${JSON.stringify(normalized.checks)}`
    );
  }

  const candles = ctx.marketData ?? [];
  const rates = fundingRates && (await within(fundingRates, budgets.optionalMs));
  const funding = rates && new FundingIndex(rates, candles, step);
  const withFunding = <T extends { entryTime: number }>(trade: T, exitTime: number | null): T =>
    funding
      ? {
          ...trade,
          fundingIndex: {
            entry: funding.at(trade.entryTime),
            exit: funding.at(exitTime ?? until),
          },
        }
      : trade;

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
    costs:
      request.costs && applied ? { ...request.costs, slippageTicks: applied.slippageTicks } : null,
    ...normalized,
    trades: normalized.trades.map((trade) => withFunding(trade, trade.exitTime)),
    openTrades: normalized.openTrades.map((trade) => withFunding(trade, null)),
    marks: priceMarks(candles, request.timeframe, tradeFrom, funding),
    funding: funding && {
      payments: funding.payments,
      expected: Math.floor(until / HOUR_MS) - Math.floor(tradeFrom / HOUR_MS),
    },
    intrabar,
    lastGapEnd: findLastGapEnd(chart, step),
  };
}
