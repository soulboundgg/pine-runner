// SPDX-License-Identifier: AGPL-3.0-only
// Shared in-memory market data cache across all worker threads of pine-runner.
// Stores closed OHLCV bars per (venue, symbol, timeframe) and MarketSpec per
// (venue, symbol), fetching only missing head/tail ranges on subsequent runs.
import type { MessagePort } from "node:worker_threads";
import type { Bar } from "./engine/providers/base.ts";
import type { MarketSpec, Venue } from "./engine/providers/types.ts";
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
    to: number
  ): Promise<CachedBarsResult>;
  getMarket(venue: Venue, symbol: string): Promise<MarketSpec>;
}

export type MarketCacheRpcPayload =
  | {
      op: "bars";
      venue: Venue;
      symbol: string;
      timeframe: string;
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
  | { reqId: number; ok: true; value: CachedBarsResult | MarketSpec }
  | { reqId: number; ok: false; message: string };

type SeriesEntry = {
  from: number;
  to: number;
  bars: Bar[];
  updatedAt: number;
  bytes: number;
};

type MarketEntry = {
  spec: MarketSpec;
  expiresAt: number;
};

export type MarketDataFetcher = {
  fetchBars(
    venue: Venue,
    symbol: string,
    timeframe: string,
    from: number,
    to: number
  ): Promise<Bar[]>;
  fetchMarket(venue: Venue, symbol: string): Promise<MarketSpec>;
};

export type MarketDataCacheOptions = {
  maxSeries?: number;
  maxBytes?: number;
  seriesTtlMs?: number;
  marketTtlMs?: number;
};

const BYTES_PER_BAR = 96;

function mergeBars(existing: readonly Bar[], incoming: readonly Bar[]): Bar[] {
  const byTime = new Map<number, Bar>();
  for (const bar of existing) byTime.set(bar.openTime, bar);
  for (const bar of incoming) byTime.set(bar.openTime, bar);
  return [...byTime.values()].sort((a, b) => a.openTime - b.openTime);
}

function sliceBars(bars: readonly Bar[], from: number, to: number, step: number): Bar[] {
  return bars.filter((bar) => bar.openTime >= from && bar.openTime + step <= to);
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

export class MarketDataCache implements SharedMarketCache {
  private readonly series = new Map<string, SeriesEntry>();
  private readonly markets = new Map<string, MarketEntry>();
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
    this.maxSeries = options.maxSeries ?? 128;
    this.maxBytes = options.maxBytes ?? 32 * 1024 * 1024;
    this.seriesTtlMs = options.seriesTtlMs ?? 600_000;
    this.marketTtlMs = options.marketTtlMs ?? 300_000;
  }

  async getBars(
    venue: Venue,
    symbol: string,
    timeframe: string,
    from: number,
    to: number
  ): Promise<CachedBarsResult> {
    const canonical = canonicalTimeframe(timeframe) ?? timeframe;
    const key = `bars:${venue}:${symbol}:${canonical}`;
    return this.withLock(key, () => this.loadSeries(key, venue, symbol, canonical, from, to));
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
    venue: Venue,
    symbol: string,
    timeframe: string,
    from: number,
    to: number
  ): Promise<CachedBarsResult> {
    const step = timeframeMs(timeframe);
    if (to <= from) return { bars: [], hit: true };

    const now = Date.now();
    const existing = this.series.get(key);
    const fresh = existing && now - existing.updatedAt <= this.seriesTtlMs ? existing : null;
    if (existing && !fresh) {
      this.deleteSeries(key);
    }

    if (fresh && from >= fresh.from && to <= fresh.to) {
      this.touchSeries(key, fresh);
      return { bars: sliceBars(fresh.bars, from, to, step), hit: true };
    }

    let mergedBars: Bar[] = fresh ? [...fresh.bars] : [];
    let nextFrom = fresh ? fresh.from : from;
    let nextTo = fresh ? fresh.to : from;

    if (!fresh) {
      const fetched = await this.fetcher.fetchBars(venue, symbol, timeframe, from, to);
      mergedBars = mergeBars([], fetched);
      nextFrom = from;
      nextTo = coveredEnd(mergedBars, timeframe, from, to);
    } else {
      if (from < fresh.from) {
        const headTo = Math.min(to, fresh.from + step);
        const head = await this.fetcher.fetchBars(venue, symbol, timeframe, from, headTo);
        mergedBars = mergeBars(mergedBars, head);
        nextFrom = from;
        if (to > fresh.to) {
          const tailFrom = Math.max(from, barOpenAt(timeframe, fresh.to) - step);
          const tail = await this.fetcher.fetchBars(venue, symbol, timeframe, tailFrom, to);
          mergedBars = mergeBars(mergedBars, tail);
          nextTo = coveredEnd(mergedBars, timeframe, from, to);
        } else {
          nextTo = Math.max(fresh.to, coveredEnd(mergedBars, timeframe, from, to));
        }
      } else if (to > fresh.to) {
        const tailFrom = Math.max(from, barOpenAt(timeframe, fresh.to) - step);
        const tail = await this.fetcher.fetchBars(venue, symbol, timeframe, tailFrom, to);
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
      const oldestKey = this.series.keys().next().value;
      if (!oldestKey) break;
      this.deleteSeries(oldestKey);
    }
    this.series.set(key, entry);
    this.totalBytes += entry.bytes;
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

export function attachMarketCacheHost(port: MessagePort, cache: SharedMarketCache): () => void {
  const onMessage = async (msg: MarketCacheRpcRequest) => {
    try {
      const value =
        msg.op === "bars"
          ? await cache.getBars(msg.venue, msg.symbol, msg.timeframe, msg.from, msg.to)
          : await cache.getMarket(msg.venue, msg.symbol);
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
    getBars: (venue, symbol, timeframe, from, to) =>
      call<CachedBarsResult>({ op: "bars", venue, symbol, timeframe, from, to }),
    getMarket: (venue, symbol) => call<MarketSpec>({ op: "market", venue, symbol }),
  };
}
