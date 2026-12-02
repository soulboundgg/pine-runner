// SPDX-License-Identifier: AGPL-3.0-only
import { MessageChannel } from "node:worker_threads";
import { describe, expect, it, vi } from "vitest";
import type { Bar } from "../src/engine/providers/base.ts";
import {
  attachMarketCacheHost,
  createPortMarketCache,
  MarketDataCache,
} from "../src/market-cache.ts";

const STEP = 900_000;
const BASE = Date.UTC(2025, 0, 1);

function makeBars(from: number, to: number, step = STEP): Bar[] {
  const bars: Bar[] = [];
  for (let openTime = from; openTime + step <= to; openTime += step) {
    bars.push({
      openTime,
      open: 100,
      high: 101,
      low: 99,
      close: 100.5,
      volume: 10,
    });
  }
  return bars;
}

describe("MarketDataCache", () => {
  it("serves subset windows from cache across different start anchors", async () => {
    const fetchBars = vi.fn(async (_v, _s, _tf, from: number, to: number) => makeBars(from, to));
    const fetchMarket = vi.fn(async () => ({
      symbol: "BTC",
      base: "BTC",
      quote: "USD",
      tickSize: 0.1,
      qtyStep: 0.001,
    }));
    const cache = new MarketDataCache({ fetchBars, fetchMarket });

    const full = await cache.getBars("lighter", "BTC", "15", BASE, BASE + 10 * STEP);
    expect(full.hit).toBe(false);
    expect(full.bars).toHaveLength(10);

    const sub = await cache.getBars("lighter", "BTC", "15", BASE + 3 * STEP, BASE + 10 * STEP);
    expect(sub.hit).toBe(true);
    expect(sub.bars).toHaveLength(7);
    expect(sub.bars[0]?.openTime).toBe(BASE + 3 * STEP);
    expect(fetchBars).toHaveBeenCalledTimes(1);
  });

  it("fetches only the tail delta when a new candle closes", async () => {
    const fetchBars = vi.fn(async (_v, _s, _tf, from: number, to: number) => makeBars(from, to));
    const cache = new MarketDataCache({
      fetchBars,
      fetchMarket: vi.fn(),
    });

    await cache.getBars("pacifica", "NVDA", "15", BASE, BASE + 10 * STEP);
    const next = await cache.getBars("pacifica", "NVDA", "15", BASE, BASE + 11 * STEP);

    expect(next.hit).toBe(false);
    expect(next.bars).toHaveLength(11);
    expect(fetchBars).toHaveBeenCalledTimes(2);
    expect(fetchBars.mock.calls[1]?.[3]).toBe(BASE + 9 * STEP);
    expect(fetchBars.mock.calls[1]?.[4]).toBe(BASE + 11 * STEP);

    const third = await cache.getBars("pacifica", "NVDA", "15", BASE + 2 * STEP, BASE + 11 * STEP);
    expect(third.hit).toBe(true);
    expect(third.bars).toHaveLength(9);
  });

  it("does not cache an unready latest bar as complete", async () => {
    let ready = false;
    const fetchBars = vi.fn(async (_v, _s, _tf, from: number, to: number) => {
      const effectiveTo = ready ? to : to - STEP;
      return makeBars(from, effectiveTo);
    });
    const cache = new MarketDataCache({ fetchBars, fetchMarket: vi.fn() });

    const first = await cache.getBars("lighter", "BTC", "15", BASE, BASE + 10 * STEP);
    expect(first.bars).toHaveLength(9);

    ready = true;
    const retry = await cache.getBars("lighter", "BTC", "15", BASE, BASE + 10 * STEP);
    expect(retry.hit).toBe(false);
    expect(retry.bars).toHaveLength(10);
    expect(retry.bars.at(-1)?.openTime).toBe(BASE + 9 * STEP);
  });

  it("backfills older head history without refetching the cached body", async () => {
    const fetchBars = vi.fn(async (_v, _s, _tf, from: number, to: number) => makeBars(from, to));
    const cache = new MarketDataCache({ fetchBars, fetchMarket: vi.fn() });

    await cache.getBars("lighter", "BTC", "15", BASE + 5 * STEP, BASE + 10 * STEP);
    const expanded = await cache.getBars("lighter", "BTC", "15", BASE, BASE + 10 * STEP);

    expect(expanded.bars).toHaveLength(10);
    expect(fetchBars).toHaveBeenCalledTimes(2);
    expect(fetchBars.mock.calls[1]?.[3]).toBe(BASE);
    expect(fetchBars.mock.calls[1]?.[4]).toBe(BASE + 6 * STEP);
  });

  it("coalesces concurrent requests and caches market specs over MessagePort RPC", async () => {
    const fetchBars = vi.fn(async (_v, _s, _tf, from: number, to: number) => makeBars(from, to));
    const fetchMarket = vi.fn(async () => ({
      symbol: "BTC",
      base: "BTC",
      quote: "USD",
      tickSize: 0.1,
      qtyStep: 0.001,
    }));
    const cache = new MarketDataCache({ fetchBars, fetchMarket });
    const { port1, port2 } = new MessageChannel();
    const detach = attachMarketCacheHost(port1, cache);
    const client = createPortMarketCache(port2);

    try {
      const [a, b, m1, m2] = await Promise.all([
        client.getBars("lighter", "BTC", "15", BASE, BASE + 5 * STEP),
        client.getBars("lighter", "BTC", "15", BASE + STEP, BASE + 5 * STEP),
        client.getMarket("lighter", "BTC"),
        client.getMarket("lighter", "BTC"),
      ]);
      expect(a.bars).toHaveLength(5);
      expect(b.bars).toHaveLength(4);
      expect(b.hit).toBe(true);
      expect(fetchBars).toHaveBeenCalledTimes(1);
      expect(m1).toEqual(m2);
      expect(fetchMarket).toHaveBeenCalledTimes(1);
    } finally {
      detach();
      port2.close();
    }
  });
});
