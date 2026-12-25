// SPDX-License-Identifier: AGPL-3.0-only

import type { SharedMarketCache } from "../../market-cache.ts";
import { EngineError } from "../errors.ts";
import {
  barOffsetMs,
  barOpenAt,
  canonicalTimeframe,
  firstBarOpenFrom,
  lastClosedBarOpen,
  timeframeMs,
} from "../timeframes.ts";
import type {
  FundingRate,
  HistoryWindow,
  ISymbolInfo,
  Kline,
  MarketSpec,
  PineProvider,
  ProviderStats,
  Venue,
} from "./types.ts";

export type Bar = {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

/**
 * Shared provider logic: which window each timeframe gets, closed-bar filtering,
 * per-run caching, and syminfo. Venues implement two fetches.
 */
export abstract class VenueProvider implements PineProvider {
  readonly stats: ProviderStats = { requests: [] };
  private readonly bars = new Map<string, Promise<Kline[]>>();
  private readonly markets = new Map<string, Promise<MarketSpec>>();

  constructor(
    protected readonly venue: string,
    private readonly window: HistoryWindow,
    private readonly sharedCache?: SharedMarketCache
  ) {}

  /** Timeframes the venue's API serves directly; others are built from these. */
  protected abstract readonly nativeTimeframes: readonly string[];

  /** Closed bars with openTime in [from, to - step]. Order and duplicates don't matter. */
  protected abstract fetchBars(
    symbol: string,
    timeframe: string,
    from: number,
    to: number,
    live?: boolean
  ): Promise<Bar[]>;

  protected abstract fetchMarket(symbol: string): Promise<MarketSpec>;

  protected readonly blockBars: number = 480;
  readonly maxBlocks: number = 30;

  /** Waits while the venue's rate limit is needed by live runs. */
  protected spareCapacity(): Promise<void> {
    return Promise.resolve();
  }

  async loadRawBlock(symbol: string, timeframe: string, from: number, to: number): Promise<Bar[]> {
    await this.spareCapacity();
    return this.fetchTimeframe(symbol, timeframe, from, to);
  }

  /** The finest timeframe whose blocks cover the window, at least three candles to a chart candle. */
  finerTimeframe(chartTimeframe: string, windowMs: number): string | null {
    const chartStep = timeframeMs(chartTimeframe);
    const steps = this.nativeTimeframes
      .map((timeframe) => ({ timeframe, ms: timeframeMs(timeframe) }))
      .filter(({ ms }) => ms * 3 <= chartStep && chartStep % ms === 0)
      .sort((a, b) => a.ms - b.ms);
    const covering = steps.find(({ ms }) => windowMs <= ms * this.blockBars * this.maxBlocks);
    return (covering ?? steps.at(-1))?.timeframe ?? null;
  }

  protected fetchFunding(
    _symbol: string,
    _from: number,
    _to: number
  ): Promise<FundingRate[] | null> {
    return Promise.resolve(null);
  }

  configure(): void {}

  async getMarketData(tickerId: string, timeframe: string): Promise<Kline[]> {
    const canonical = canonicalTimeframe(timeframe);
    if (!canonical) throw new Error(`${this.venue}: unsupported timeframe "${timeframe}"`);
    const symbol = symbolFromTickerId(tickerId);
    const from = this.historyFrom(canonical);
    const to = this.window.until;
    const key = `${symbol}|${canonical}|${from}|${to}`;
    const cached = this.bars.get(key);
    if (cached) return cached;
    const loading = this.load(symbol, canonical, from, to);
    this.bars.set(key, loading);
    return loading;
  }

  async getSymbolInfo(tickerId: string): Promise<ISymbolInfo> {
    const market = await this.market(symbolFromTickerId(tickerId));
    return buildSymbolInfo(this.venue, market);
  }

  market(symbol: string): Promise<MarketSpec> {
    const cached = this.markets.get(symbol);
    if (cached) return cached;
    const loading = this.sharedCache
      ? this.sharedCache.getMarket(this.venue as Venue, symbol)
      : this.fetchMarket(symbol);
    this.markets.set(symbol, loading);
    return loading;
  }

  loadRawTimeframeBars(
    symbol: string,
    timeframe: string,
    from: number,
    to: number,
    live?: boolean
  ): Promise<Bar[]> {
    const canonical = canonicalTimeframe(timeframe) ?? timeframe;
    return this.fetchTimeframe(symbol, canonical, from, to, live);
  }

  loadRawMarket(symbol: string): Promise<MarketSpec> {
    return this.fetchMarket(symbol);
  }

  loadRawFunding(symbol: string, from: number, to: number): Promise<FundingRate[] | null> {
    return this.fetchFunding(symbol, from, to);
  }

  getFunding(tickerId: string, from: number, to: number): Promise<FundingRate[] | null> {
    const symbol = symbolFromTickerId(tickerId);
    if (!this.sharedCache) return this.fetchFunding(symbol, from, to);
    return this.sharedCache.getFunding(this.venue as Venue, symbol, from, to);
  }

  async getBarBlock(tickerId: string, timeframe: string, atMs: number): Promise<Bar[]> {
    const started = Date.now();
    const symbol = symbolFromTickerId(tickerId);
    const span = this.blockBars * timeframeMs(timeframe);
    const from = Math.floor(atMs / span) * span;
    const to = Math.min(from + span, this.window.until);
    const { bars, hit } = this.sharedCache
      ? await this.sharedCache.getBarBlock(this.venue as Venue, symbol, timeframe, from, to)
      : { bars: await this.loadRawBlock(symbol, timeframe, from, to), hit: false };
    this.stats.requests.push({
      symbol,
      timeframe,
      from,
      to,
      bars: bars.length,
      ms: Date.now() - started,
      cached: hit,
    });
    return bars;
  }

  private historyFrom(timeframe: string): number {
    if (timeframe === canonicalTimeframe(this.window.chartTimeframe)) return this.window.chartFrom;
    // Lower timeframes (request.security_lower_tf) would need the chart window;
    // higher ones need long history so their indicators settle.
    if (timeframeMs(timeframe) < timeframeMs(this.window.chartTimeframe))
      return this.window.chartFrom;
    return this.window.higherTimeframeFrom;
  }

  private async load(
    symbol: string,
    timeframe: string,
    from: number,
    to: number
  ): Promise<Kline[]> {
    const started = Date.now();
    const step = timeframeMs(timeframe);
    const live = this.window.requireCompleteHistory;
    const { bars: raw, hit } = this.sharedCache
      ? await this.sharedCache.getBars(this.venue as Venue, symbol, timeframe, from, to, live)
      : { bars: await this.fetchTimeframe(symbol, timeframe, from, to, live), hit: false };
    const byTime = new Map<number, Bar>();
    for (const bar of raw) {
      if (bar.openTime < from) continue;
      if (bar.openTime + step > to) continue; // still forming at `to`
      byTime.set(bar.openTime, bar);
    }
    const klines = [...byTime.values()]
      .sort((a, b) => a.openTime - b.openTime)
      .map((bar) => toKline(bar, step));
    if (this.window.requireCompleteHistory) {
      const expectedLast = lastClosedBarOpen(timeframe, to);
      if (klines.at(-1)?.openTime !== expectedLast)
        throw new EngineError(
          "candle_not_ready",
          `${this.venue}:${symbol} ${canonicalTimeframe(timeframe)} closed candle is not published yet`
        );
      // Higher timeframes ask for long lookbacks (two years by default); a market
      // listed more recently starts at its first bar. The chart timeframe keeps
      // its full window, which a completed backtest already proved exists.
      const windowStart = firstBarOpenFrom(timeframe, from);
      const isChart = timeframe === canonicalTimeframe(this.window.chartTimeframe);
      const first = isChart
        ? windowStart
        : Math.max(windowStart, klines[0]?.openTime ?? windowStart);
      if (klines[0]?.openTime !== first || klines.length !== (expectedLast - first) / step + 1)
        throw new EngineError(
          "market_data_failed",
          `${this.venue}:${symbol} ${timeframe} history is incomplete`
        );
    }
    this.stats.requests.push({
      symbol,
      timeframe,
      from,
      to,
      bars: klines.length,
      ms: Date.now() - started,
      cached: hit,
    });
    return klines;
  }

  /**
   * Bars for `timeframe`: fetched directly when the venue serves it, otherwise
   * merged from the largest native timeframe that tiles it (1W from 1D, 2h
   * from 1h), as TradingView does for timeframes an exchange doesn't publish.
   */
  private async fetchTimeframe(
    symbol: string,
    timeframe: string,
    from: number,
    to: number,
    live?: boolean
  ): Promise<Bar[]> {
    if (this.nativeTimeframes.includes(timeframe)) {
      return this.fetchBars(symbol, timeframe, from, to, live);
    }
    const source = this.sourceTimeframe(timeframe);
    if (!source) throw new Error(`${this.venue}: no ${timeframe} candles`);
    const start = firstBarOpenFrom(timeframe, from);
    const bars = await this.fetchBars(symbol, source, start, to, live);
    return aggregateBars(bars, timeframe);
  }

  private sourceTimeframe(timeframe: string): string | null {
    const step = timeframeMs(timeframe);
    const offset = barOffsetMs(timeframe);
    const candidates = this.nativeTimeframes
      .map((native) => ({ native, ms: timeframeMs(native) }))
      .filter(({ ms }) => ms < step && step % ms === 0 && offset % ms === 0)
      .sort((a, b) => b.ms - a.ms);
    return candidates[0]?.native ?? null;
  }
}

/** Merge lower-timeframe bars into `timeframe` buckets (open, max high, min low, last close, summed volume). */
export function aggregateBars(bars: Bar[], timeframe: string): Bar[] {
  const sorted = [...bars].sort((a, b) => a.openTime - b.openTime);
  const buckets = new Map<number, Bar>();
  let lastTime = Number.NaN;
  for (const bar of sorted) {
    if (bar.openTime === lastTime) continue; // duplicate rows across pages
    lastTime = bar.openTime;
    const openTime = barOpenAt(timeframe, bar.openTime);
    const bucket = buckets.get(openTime);
    if (!bucket) {
      buckets.set(openTime, { ...bar, openTime });
      continue;
    }
    bucket.high = Math.max(bucket.high, bar.high);
    bucket.low = Math.min(bucket.low, bar.low);
    bucket.close = bar.close;
    bucket.volume += bar.volume;
  }
  return [...buckets.values()];
}

/** "PACIFICA:BTC" → "BTC", "BINANCE:BTCUSDT.P" → "BTCUSDT". */
export function symbolFromTickerId(tickerId: string): string {
  const afterPrefix = String(tickerId).split(":").pop() ?? "";
  return afterPrefix.replace(/\.P$/i, "").toUpperCase();
}

function toKline(bar: Bar, step: number): Kline {
  return {
    openTime: bar.openTime,
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    volume: bar.volume,
    closeTime: bar.openTime + step,
    quoteAssetVolume: 0,
    numberOfTrades: 0,
    takerBuyBaseAssetVolume: 0,
    takerBuyQuoteAssetVolume: 0,
    ignore: 0,
  };
}

function decimalsOf(step: number): number {
  if (step >= 1) return 0;
  return Math.max(0, Math.round(-Math.log10(step)));
}

function buildSymbolInfo(venue: string, market: MarketSpec): ISymbolInfo {
  const prefix = venue.toUpperCase();
  const ticker = market.symbol;
  return {
    ticker,
    tickerid: `${prefix}:${ticker}`,
    main_tickerid: `${prefix}:${ticker}`,
    prefix,
    root: market.base,
    description: `${market.base} perpetual (${venue})`,
    type: "crypto",
    basecurrency: market.base,
    currency: market.quote,
    timezone: "Etc/UTC",
    session: "24x7",
    mintick: market.tickSize,
    minmove: 1,
    pricescale: 10 ** decimalsOf(market.tickSize),
    pointvalue: 1,
    mincontract: market.qtyStep,
    volumetype: "base",
    country: "",
    current_contract: "",
    isin: "",
    employees: 0,
    industry: "",
    sector: "",
    shareholders: 0,
    shares_outstanding_float: 0,
    shares_outstanding_total: 0,
    expiration_date: 0,
    recommendations_buy: 0,
    recommendations_buy_strong: 0,
    recommendations_date: 0,
    recommendations_hold: 0,
    recommendations_sell: 0,
    recommendations_sell_strong: 0,
    recommendations_total: 0,
    target_price_average: 0,
    target_price_date: 0,
    target_price_estimates: 0,
    target_price_high: 0,
    target_price_low: 0,
    target_price_median: 0,
  };
}

const MAX_ATTEMPTS = 5;
const BASE_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 8_000;
// A venue that says when its rate-limit window resets is worth waiting for.
const MAX_ANNOUNCED_WAIT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;

// Lighter answers 405 as well as 429 over its limit.
const isRetryable = (status: number) => status === 429 || status === 405 || status >= 500;

/** Seconds until reset from `Retry-After` or the IETF `RateLimit` header (`"credits";r=0;t=41`). */
function announcedWaitMs(response: Response): number | null {
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) return seconds * 1000;
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  const reset = /(?:^|;)\s*t=(\d+)/.exec(response.headers.get("ratelimit") ?? "");
  if (reset) return Number(reset[1]) * 1000;
  return null;
}

function backoffMs(response: Response | null, attempt: number): number {
  const announced = response ? announcedWaitMs(response) : null;
  if (announced !== null) return Math.min(announced + 250, MAX_ANNOUNCED_WAIT_MS);
  const exponential = BASE_BACKOFF_MS * 2 ** (attempt - 1);
  return Math.min(exponential + Math.random() * BASE_BACKOFF_MS, MAX_BACKOFF_MS);
}

/** GET JSON from a public venue API, retrying rate limits (429) and server errors. */
export async function fetchJson<T>(
  url: string,
  venue: string,
  headers: Record<string, string> = {},
  onResponse?: (response: Response) => void
): Promise<T> {
  const path = new URL(url).pathname;
  for (let attempt = 1; ; attempt += 1) {
    let response: Response | null = null;
    try {
      response = await fetch(url, {
        headers: { accept: "application/json", ...headers },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS) {
        throw new Error(
          `${venue} ${path}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      await sleep(backoffMs(null, attempt));
      continue;
    }
    onResponse?.(response);
    if (response.ok) return (await response.json()) as T;
    if (!isRetryable(response.status) || attempt >= MAX_ATTEMPTS) {
      const body = await response.text().catch(() => "");
      throw new Error(`${venue} ${path} ${response.status}: ${body.slice(0, 200)}`);
    }
    await response.body?.cancel().catch(() => undefined);
    await sleep(backoffMs(response, attempt));
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
