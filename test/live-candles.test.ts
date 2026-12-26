// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from "vitest";
import { ENGINE } from "../src/engine/version.ts";
import { LiveCandles } from "../src/live-candles.ts";
import type { CachedBarsResult, SharedMarketCache } from "../src/market-cache.ts";
import type { RunRequest } from "../src/protocol.ts";

const STEP = 900_000;
const BASE = Date.UTC(2026, 0, 1);
const request: RunRequest = {
  source: "//@version=6",
  venue: "pacifica",
  symbol: "BTC",
  timeframe: "15",
  from: BASE,
  tradeFrom: BASE,
  until: BASE + 10 * STEP,
  cursor: BASE + 9 * STEP,
  engineVersion: ENGINE.version,
};

const barsUntil = (until: number): CachedBarsResult => ({
  bars: [{ openTime: until - STEP, open: 1, high: 1, low: 1, close: 1, volume: 1 }],
  hit: true,
});

function fakeCache(getBars: SharedMarketCache["getBars"]) {
  const bars = vi.fn(getBars);
  const cache = { getBars: bars, getMarket: vi.fn() } as unknown as SharedMarketCache;
  return { bars, cache };
}

describe("LiveCandles", () => {
  it("loads the chart, then also what the script asked for last time", async () => {
    const { bars, cache } = fakeCache(async (_v, _s, _tf, _from, to) => barsUntil(to));
    const candles = new LiveCandles(cache, 1_000);

    expect(await candles.load(request)).toBe(true);
    expect(bars.mock.calls).toEqual([["pacifica", "BTC", "15", BASE, request.until, true]]);

    candles.remember(request, [
      { symbol: "BTC", timeframe: "15", from: BASE },
      { symbol: "BTC", timeframe: "60", from: BASE - 100 * STEP },
    ]);
    bars.mockClear();
    const next = { ...request, until: request.until + STEP, cursor: request.until };
    expect(await candles.load(next)).toBe(true);
    expect(bars.mock.calls).toEqual([
      ["pacifica", "BTC", "15", BASE, next.until, true],
      ["pacifica", "BTC", "60", BASE - 100 * STEP, next.until, true],
    ]);
  });

  it("reports a candle the venue has not published yet", async () => {
    const late = fakeCache(async (_v, _s, _tf, _from, to) => barsUntil(to - STEP));
    expect(await new LiveCandles(late.cache, 1_000).load(request)).toBe(false);
    const empty = fakeCache(async () => ({ bars: [], hit: false }));
    expect(await new LiveCandles(empty.cache, 1_000).load(request)).toBe(false);
  });

  it("fails with a code callers understand", async () => {
    const down = fakeCache(async () => {
      throw new Error("pacifica /kline: HTTP 500");
    });
    await expect(new LiveCandles(down.cache, 1_000).load(request)).rejects.toMatchObject({
      code: "market_data_failed",
      message: "pacifica /kline: HTTP 500",
    });
    const stuck = fakeCache(() => new Promise(() => {}));
    await expect(new LiveCandles(stuck.cache, 20).load(request)).rejects.toMatchObject({
      code: "timeout",
    });
  });
});
