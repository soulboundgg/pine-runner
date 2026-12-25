// SPDX-License-Identifier: AGPL-3.0-only
// Shared in-memory market data cache across all worker threads of pine-runner.
// Stores closed OHLCV bars per (venue, symbol, timeframe) and MarketSpec per
// (venue, symbol), fetching only missing head/tail ranges on subsequent runs.
import type { MessagePort } from "node:worker_threads";
import type { Bar } from "./engine/providers/base.ts";
import type { FundingRate, MarketSpec, Venue } from "./engine/providers/types.ts";
import {
  barOpenAt,
  canonicalTimeframe,
  lastClosedBarOpen,
  timeframeMs,
} from "./engine/timeframes.ts";

export type CachedBarsResult = {
  bars: Bar[];
  hit: boolean;
};

export interface SharedMarketCache {
  getBars(
    venue: Venue,
    symbol: string,
    timeframe: string,
    from: number,
    to: number,
    live?: boolean
  ): Promise<CachedBarsResult>;
  /** Unlike `getBars`, two distant blocks never fetch the bars between them. */
  getBarBlock(
    venue: Venue,
    symbol: string,
    timeframe: string,
    from: number,
    to: number
  ): Promise<CachedBarsResult>;
  getMarket(venue: Venue, symbol: string): Promise<MarketSpec>;
  getFunding(venue: Venue, symbol: string, from: number, to: number): Promise<FundingRate[] | null>;
}

export type MarketCacheRpcPayload =
  | {
      op: "bars" | "barBlock";
      venue: Venue;
      symbol: string;
      timeframe: string;
      from: number;
      to: number;
      live?: boolean;
    }
  | {
      op: "funding";
      venue: Venue;
      symbol: string;
      from: number;
      to: number;
    }
  | {
      op: "market";
      venue: Venue;
      symbol: string;
    };

export type MarketCacheRpcRequest = MarketCacheRpcPayload & { reqId: number };

export type MarketCacheRpcResponse =
  | { reqId: number; ok: true; value: CachedBarsResult | MarketSpec | FundingRate[] | null }
  | { reqId: number; ok: false; message: string };

type SeriesEntry = {
  from: number;
  to: number;
  bars: Bar[];
  updatedAt: number;
  loadedAt: number;
  bytes: number;
};

type MarketEntry = {
  spec: MarketSpec;
  expiresAt: number;
};

type FundingEntry = { from: number; to: number; rates: FundingRate[]; retryAt?: number };

export type MarketDataFetcher = {
  fetchBars(
    venue: Venue,
    symbol: string,
    timeframe: string,
    from: number,
    to: number,
    live?: boolean
  ): Promise<Bar[]>;
  fetchMarket(venue: Venue, symbol: string): Promise<MarketSpec>;
  fetchBarBlock?(
    venue: Venue,
    symbol: string,
    timeframe: string,
    from: number,
    to: number
  ): Promise<Bar[]>;
  fetchFunding?(
    venue: Venue,
    symbol: string,
    from: number,
    to: number
  ): Promise<FundingRate[] | null>;
};

export type MarketDataCacheOptions = {
  maxSeries?: number;
  maxBytes?: number;
  seriesTtlMs?: number;
  marketTtlMs?: number;
};

const BLOCK_SETTLED_MS = 5 * 60_000;
const FUNDING_SETTLED_MS = 15 * 60_000;
const FUNDING_RETRY_MS = 60_000;
// Venues can still correct candles newer than this.
const SERIES_SETTLED_MS = 24 * 60 * 60_000;
const GAP_RECHECK_MS = 24 * 60 * 60_000;
const BYTES_PER_BAR = 96;
const LIVE_PREFIX = "live:";

function mergeBars(existing: readonly Bar[], incoming: readonly Bar[]): Bar[] {
  const byTime = new Map<number, Bar>();
  for (const bar of existing) byTime.set(bar.openTime, bar);
  for (const bar of incoming) byTime.set(bar.openTime, bar);
  return [...byTime.values()].sort((a, b) => a.openTime - b.openTime);
}

function sliceBars(bars: readonly Bar[], from: number, to: number, step: number): Bar[] {
  return bars.filter((bar) => bar.openTime >= from && bar.openTime + step <= to);
}

function sliceFunding(rates: readonly FundingRate[], from: number, to: number): FundingRate[] {
  return rates.filter((entry) => entry.time > from && entry.time <= to);
}

/**
 * Only advance the cached end timestamp past the last bar if the venue actually
 * delivered the latest closed candle for `to`. Otherwise a late candle would be
 * cached as absent until TTL expiry.
 */
function coveredEnd(bars: readonly Bar[], timeframe: string, from: number, to: number): number {
  const step = timeframeMs(timeframe);
  const expectedLast = lastClosedBarOpen(timeframe, to);
  const last = bars.at(-1);
  if (!last) return from;
  if (last.openTime >= expectedLast) return to;
  return Math.min(to, last.openTime + step);
}

/** What an expired series can keep, or null to load it again. */
function settledPart(
  entry: SeriesEntry,
  timeframe: string,
  now: number,
  live: boolean
): SeriesEntry | null {
  const step = timeframeMs(timeframe);
  const to = Math.min(entry.to, barOpenAt(timeframe, now - SERIES_SETTLED_MS));
  const bars = sliceBars(entry.bars, entry.from, to, step);
  const first = bars[0];
  const last = bars.at(-1);
  if (!first || !last || last.openTime + step < to) return null;
  const hasGap = bars.length !== (last.openTime - first.openTime) / step + 1;
  // Venues have permanent holes from old outages, but a live run can't start with one.
  if (hasGap && (live || now - entry.loadedAt >= GAP_RECHECK_MS)) return null;
  return { ...entry, to, bars };
}

export class MarketDataCache implements SharedMarketCache {
  private readonly series = new Map<string, SeriesEntry>();
  private readonly markets = new Map<string, MarketEntry>();
  private readonly funding = new Map<string, FundingEntry>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private totalBytes = 0;

  private readonly maxSeries: number;
  private readonly maxBytes: number;
  private readonly seriesTtlMs: number;
  private readonly marketTtlMs: number;

  constructor(
    private readonly fetcher: MarketDataFetcher,
    options: MarketDataCacheOptions = {}
  ) {
    this.maxSeries = options.maxSeries ?? 1024;
    this.maxBytes = options.maxBytes ?? 64 * 1024 * 1024;
    this.seriesTtlMs = options.seriesTtlMs ?? 600_000;
    this.marketTtlMs = options.marketTtlMs ?? 300_000;
  }

  /** Live runs have their own series, so they never wait for a backtest's long history. */
  async getBars(
    venue: Venue,
    symbol: string,
    timeframe: string,
    from: number,
    to: number,
    live = false
  ): Promise<CachedBarsResult> {
    const canonical = canonicalTimeframe(timeframe) ?? timeframe;
    const key = `${live ? LIVE_PREFIX : "bars:"}${venue}:${symbol}:${canonical}`;
    return this.withLock(key, () =>
      this.loadSeries(key, { venue, symbol, timeframe: canonical, live }, from, to)
    );
  }

  async getBarBlock(
    venue: Venue,
    symbol: string,
    timeframe: string,
    from: number,
    to: number
  ): Promise<CachedBarsResult> {
    const canonical = canonicalTimeframe(timeframe) ?? timeframe;
    const key = `block:${venue}:${symbol}:${canonical}:${from}`;
    return this.withLock(key, async () => {
      const cached = this.series.get(key);
      if (cached && to <= cached.to) {
        this.touchSeries(key, cached);
        return { bars: sliceBars(cached.bars, from, to, timeframeMs(canonical)), hit: true };
      }
      const fetched = this.fetcher.fetchBarBlock
        ? await this.fetcher.fetchBarBlock(venue, symbol, canonical, from, to)
        : await this.fetcher.fetchBars(venue, symbol, canonical, from, to);
      const bars = mergeBars([], fetched);
      // A quiet minute has no candle, so a block can end without one and still be whole.
      const settled = Date.now() - to >= BLOCK_SETTLED_MS;
      this.putSeries(key, {
        from,
        to: settled ? to : coveredEnd(bars, canonical, from, to),
        bars,
        updatedAt: Date.now(),
        loadedAt: Date.now(),
        bytes: bars.length * BYTES_PER_BAR,
      });
      return { bars, hit: false };
    });
  }

  async getFunding(
    venue: Venue,
    symbol: string,
    from: number,
    to: number
  ): Promise<FundingRate[] | null> {
    const key = `funding:${venue}:${symbol}`;
    return this.withLock(key, async () => {
      const cached = this.funding.get(key);
      const covered = cached && from >= cached.from;
      if (covered && to <= cached.to) return sliceFunding(cached.rates, from, to);
      if (cached?.retryAt && Date.now() < cached.retryAt) return null;
      const fetchFrom = covered ? cached.to : from;
      try {
        const fetched = await this.fetcher.fetchFunding?.(venue, symbol, fetchFrom, to);
        if (!fetched) return null;
        const rates = covered ? [...cached.rates, ...fetched] : fetched;
        // The latest payment may not be published yet.
        const settled = Date.now() - to >= FUNDING_SETTLED_MS;
        const known = settled ? to : Math.min(to, rates.at(-1)?.time ?? from);
        this.funding.set(key, { from: covered ? cached.from : from, to: known, rates });
        return sliceFunding(rates, from, to);
      } catch (error) {
        const kept = cached ?? { from, to: from, rates: [] };
        this.funding.set(key, { ...kept, retryAt: Date.now() + FUNDING_RETRY_MS });
        throw error;
      }
    });
  }

  async getMarket(venue: Venue, symbol: string): Promise<MarketSpec> {
    const key = `market:${venue}:${symbol}`;
    return this.withLock(key, async () => {
      const now = Date.now();
      const cached = this.markets.get(key);
      if (cached && cached.expiresAt > now) {
        return cached.spec;
      }
      const spec = await this.fetcher.fetchMarket(venue, symbol);
      this.markets.set(key, { spec, expiresAt: Date.now() + this.marketTtlMs });
      return spec;
    });
  }

  private async loadSeries(
    key: string,
    series: { venue: Venue; symbol: string; timeframe: string; live: boolean },
    from: number,
    to: number
  ): Promise<CachedBarsResult> {
    const { venue, symbol, timeframe, live } = series;
    const fetchBars = (start: number, end: number) =>
      this.fetcher.fetchBars(venue, symbol, timeframe, start, end, live);
    const step = timeframeMs(timeframe);
    if (to <= from) return { bars: [], hit: true };

    const now = Date.now();
    const existing = this.series.get(key);
    const expired = existing && now - existing.updatedAt > this.seriesTtlMs;
    const fresh = expired ? settledPart(existing, timeframe, now, live) : existing;

    if (fresh && from >= fresh.from && to <= fresh.to) {
      this.touchSeries(key, fresh);
      return { bars: sliceBars(fresh.bars, from, to, step), hit: true };
    }

    let mergedBars: Bar[] = fresh ? [...fresh.bars] : [];
    let nextFrom = fresh ? fresh.from : from;
    let nextTo = fresh ? fresh.to : from;

    if (!fresh) {
      const fetched = await fetchBars(from, to);
      mergedBars = mergeBars([], fetched);
      nextFrom = from;
      nextTo = coveredEnd(mergedBars, timeframe, from, to);
    } else {
      if (from < fresh.from) {
        const headTo = Math.min(to, fresh.from + step);
        const head = await fetchBars(from, headTo);
        mergedBars = mergeBars(mergedBars, head);
        nextFrom = from;
        if (to > fresh.to) {
          const tailFrom = Math.max(from, barOpenAt(timeframe, fresh.to) - step);
          const tail = await fetchBars(tailFrom, to);
          mergedBars = mergeBars(mergedBars, tail);
          nextTo = coveredEnd(mergedBars, timeframe, from, to);
        } else {
          nextTo = Math.max(fresh.to, coveredEnd(mergedBars, timeframe, from, to));
        }
      } else if (to > fresh.to) {
        const tailFrom = Math.max(from, barOpenAt(timeframe, fresh.to) - step);
        const tail = await fetchBars(tailFrom, to);
        mergedBars = mergeBars(mergedBars, tail);
        nextTo = Math.max(fresh.to, coveredEnd(mergedBars, timeframe, nextFrom, to));
      }
    }

    if (mergedBars.length > 0 && nextTo > nextFrom) {
      this.putSeries(key, {
        from: nextFrom,
        to: nextTo,
        bars: mergedBars,
        updatedAt: Date.now(),
        loadedAt: fresh?.loadedAt ?? Date.now(),
        bytes: mergedBars.length * BYTES_PER_BAR,
      });
    }

    return { bars: sliceBars(mergedBars, from, to, step), hit: false };
  }

  private touchSeries(key: string, entry: SeriesEntry): void {
    this.series.delete(key);
    this.series.set(key, entry);
  }

  private deleteSeries(key: string): void {
    const existing = this.series.get(key);
    if (!existing) return;
    this.totalBytes -= existing.bytes;
    this.series.delete(key);
  }

  private putSeries(key: string, entry: SeriesEntry): void {
    this.deleteSeries(key);
    if (entry.bytes > this.maxBytes) return;
    while (this.series.size >= this.maxSeries || this.totalBytes + entry.bytes > this.maxBytes) {
      const oldestKey = this.oldestSeries();
      if (!oldestKey) break;
      this.deleteSeries(oldestKey);
    }
    this.series.set(key, entry);
    this.totalBytes += entry.bytes;
  }

  /** Backtests give up their candles before any live run does. */
  private oldestSeries(): string | undefined {
    for (const key of this.series.keys()) if (!key.startsWith(LIVE_PREFIX)) return key;
    return this.series.keys().next().value;
  }

  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(fn);
    const settled = run.then(
      () => undefined,
      () => undefined
    );
    this.locks.set(key, settled);
    try {
      return await run;
    } finally {
      if (this.locks.get(key) === settled) {
        this.locks.delete(key);
      }
    }
  }
}

function answerCacheRequest(cache: SharedMarketCache, msg: MarketCacheRpcPayload) {
  switch (msg.op) {
    case "bars":
      return cache.getBars(msg.venue, msg.symbol, msg.timeframe, msg.from, msg.to, msg.live);
    case "barBlock":
      return cache.getBarBlock(msg.venue, msg.symbol, msg.timeframe, msg.from, msg.to);
    case "funding":
      return cache.getFunding(msg.venue, msg.symbol, msg.from, msg.to);
    case "market":
      return cache.getMarket(msg.venue, msg.symbol);
  }
}

export function attachMarketCacheHost(port: MessagePort, cache: SharedMarketCache): () => void {
  const onMessage = async (msg: MarketCacheRpcRequest) => {
    try {
      const value = await answerCacheRequest(cache, msg);
      port.postMessage({ reqId: msg.reqId, ok: true, value } satisfies MarketCacheRpcResponse);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      port.postMessage({ reqId: msg.reqId, ok: false, message } satisfies MarketCacheRpcResponse);
    }
  };
  port.on("message", onMessage);
  return () => {
    port.off("message", onMessage);
    port.close();
  };
}

export function createPortMarketCache(port: MessagePort): SharedMarketCache {
  let nextReqId = 1;
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();

  port.on("message", (msg: MarketCacheRpcResponse) => {
    const entry = pending.get(msg.reqId);
    if (!entry) return;
    pending.delete(msg.reqId);
    if (msg.ok) entry.resolve(msg.value);
    else entry.reject(new Error(msg.message));
  });

  const call = <T>(request: MarketCacheRpcPayload): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const reqId = nextReqId++;
      pending.set(reqId, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      port.postMessage({ ...request, reqId } as MarketCacheRpcRequest);
    });

  return {
    getBars: (venue, symbol, timeframe, from, to, live) =>
      call<CachedBarsResult>({ op: "bars", venue, symbol, timeframe, from, to, live }),
    getBarBlock: (venue, symbol, timeframe, from, to) =>
      call<CachedBarsResult>({ op: "barBlock", venue, symbol, timeframe, from, to }),
    getMarket: (venue, symbol) => call<MarketSpec>({ op: "market", venue, symbol }),
    getFunding: (venue, symbol, from, to) =>
      call<FundingRate[] | null>({ op: "funding", venue, symbol, from, to }),
  };
}
