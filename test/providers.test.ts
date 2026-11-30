// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  aggregateBars,
  type Bar,
  fetchJson,
  symbolFromTickerId,
  VenueProvider,
} from "../src/engine/providers/base.ts";
import { SyntheticProvider } from "../src/engine/providers/synthetic.ts";
import { barOpenAt, lastClosedBarOpen } from "../src/engine/timeframes.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function respond(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers });
}

describe("fetchJson", () => {
  it("waits out a 429 using the RateLimit reset and then succeeds", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        respond(429, { error: "Rate limit exceeded" }, { ratelimit: '"credits";r=0;t=0' })
      )
      .mockResolvedValueOnce(respond(200, { data: [1, 2] }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      fetchJson("https://venue.test/api/v1/kline", "venue", { "PF-API-KEY": "k" })
    ).resolves.toEqual({
      data: [1, 2],
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({ "PF-API-KEY": "k" });
  });

  it("does not retry client errors", async () => {
    const fetchMock = vi.fn().mockResolvedValue(respond(400, { error: "bad symbol" }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchJson("https://venue.test/api/v1/kline", "venue")).rejects.toThrow(
      "venue /api/v1/kline 400"
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("VenueProvider", () => {
  const window = {
    chartTimeframe: "15",
    chartFrom: 0,
    higherTimeframeFrom: -86_400_000 * 10,
    until: 3_600_000,
  };

  it("serves only closed bars of the chart window", async () => {
    const provider = new SyntheticProvider(window);
    const bars = await provider.getMarketData("LIGHTER:BTC", "15");
    expect(bars.map((bar) => bar.openTime)).toEqual([0, 900_000, 1_800_000, 2_700_000]);
    expect(bars.every((bar) => bar.closeTime === bar.openTime + 900_000)).toBe(true);
  });

  it("gives higher timeframes their own longer history", async () => {
    const provider = new SyntheticProvider(window);
    const daily = await provider.getMarketData("LIGHTER:BTC", "D");
    expect(daily[0]?.openTime).toBe(-86_400_000 * 10);
    expect(daily.at(-1)?.openTime).toBe(-86_400_000);
  });

  it("parses venue-qualified ticker ids", () => {
    expect(symbolFromTickerId("BINANCE:BTCUSDT.P")).toBe("BTCUSDT");
    expect(symbolFromTickerId("pacifica:btc")).toBe("BTC");
  });
});

describe("timeframes a venue does not publish", () => {
  const DAY = 86_400_000;
  // Monday 2025-01-06 00:00 UTC.
  const MONDAY = Date.UTC(2025, 0, 6);

  class DailyOnlyProvider extends VenueProvider {
    protected readonly nativeTimeframes = ["60", "1D"];
    readonly fetched: string[] = [];
    protected async fetchBars(_symbol: string, timeframe: string, from: number, to: number) {
      this.fetched.push(timeframe);
      const step = timeframe === "1D" ? DAY : 3_600_000;
      const bars: Bar[] = [];
      for (let open = from; open + step <= to; open += step) {
        const day = (open - MONDAY) / step;
        bars.push({
          openTime: open,
          open: 100 + day,
          high: 110 + day,
          low: 90 + day,
          close: 101 + day,
          volume: 1,
        });
      }
      return bars;
    }
    protected async fetchMarket(symbol: string) {
      return { symbol, base: symbol, quote: "USD", tickSize: 0.1, qtyStep: 0.001 };
    }
  }

  it("opens weekly bars on Monday 00:00 UTC, like TradingView", () => {
    expect(barOpenAt("1W", MONDAY + 3 * DAY)).toBe(MONDAY);
    expect(barOpenAt("W", MONDAY - 1)).toBe(MONDAY - 7 * DAY);
    expect(lastClosedBarOpen("1W", MONDAY + 7 * DAY + 5)).toBe(MONDAY);
  });

  it("builds weekly bars from daily ones", async () => {
    const provider = new DailyOnlyProvider("lighter", {
      chartTimeframe: "15",
      chartFrom: MONDAY + 13 * DAY,
      higherTimeframeFrom: MONDAY - 2 * DAY, // mid-week: that partial week is dropped
      until: MONDAY + 14 * DAY,
    });
    const weeks = await provider.getMarketData("LIGHTER:NVDA", "W");
    expect(provider.fetched).toEqual(["1D"]);
    expect(weeks.map((bar) => bar.openTime)).toEqual([MONDAY, MONDAY + 7 * DAY]);
    expect(weeks[0]).toMatchObject({ open: 100, high: 116, low: 90, close: 107, volume: 7 });
    expect(weeks[1]?.closeTime).toBe(MONDAY + 14 * DAY);
  });

  it("builds 2h bars from 1h ones", async () => {
    const provider = new DailyOnlyProvider("lighter", {
      chartTimeframe: "15",
      chartFrom: MONDAY,
      higherTimeframeFrom: MONDAY,
      until: MONDAY + 6 * 3_600_000,
    });
    const bars = await provider.getMarketData("LIGHTER:NVDA", "120");
    expect(provider.fetched).toEqual(["60"]);
    expect(bars).toHaveLength(3);
  });

  it("aggregates out-of-order and duplicate rows", () => {
    const bar = (openTime: number, close: number): Bar => ({
      openTime,
      open: close,
      high: close,
      low: close,
      close,
      volume: 1,
    });
    const merged = aggregateBars(
      [bar(MONDAY + DAY, 2), bar(MONDAY, 1), bar(MONDAY + DAY, 2)],
      "1W"
    );
    expect(merged).toEqual([{ openTime: MONDAY, open: 1, high: 2, low: 1, close: 2, volume: 2 }]);
  });
});

describe("live runs on a recently listed market", () => {
  const DAY = 86_400_000;
  const MONDAY = Date.UTC(2025, 0, 6);
  const LISTED = MONDAY + 3 * 7 * DAY; // three weeks into the lookback
  const UNTIL = MONDAY + 10 * 7 * DAY;

  class ListedProvider extends VenueProvider {
    protected readonly nativeTimeframes = ["15", "1D"];
    constructor(private readonly missing: number | null = null) {
      super("pacifica", {
        chartTimeframe: "15",
        chartFrom: UNTIL - DAY,
        higherTimeframeFrom: MONDAY,
        until: UNTIL,
        requireCompleteHistory: true,
      });
    }
    protected async fetchBars(_symbol: string, timeframe: string, from: number, to: number) {
      const step = timeframe === "1D" ? DAY : 900_000;
      const bars: Bar[] = [];
      for (let open = Math.max(from, LISTED); open + step <= to; open += step) {
        if (open === this.missing) continue;
        bars.push({ openTime: open, open: 1, high: 1, low: 1, close: 1, volume: 1 });
      }
      return bars;
    }
    protected async fetchMarket(symbol: string) {
      return { symbol, base: symbol, quote: "USD", tickSize: 0.1, qtyStep: 0.001 };
    }
  }

  it("starts higher-timeframe history at the listing instead of failing", async () => {
    const weeks = await new ListedProvider().getMarketData("PACIFICA:NVDA", "W");
    expect(weeks[0]?.openTime).toBe(LISTED);
    expect(weeks.at(-1)?.openTime).toBe(UNTIL - 7 * DAY);
  });

  it("still rejects a gap after the listing", async () => {
    const provider = new ListedProvider(LISTED + 10 * DAY);
    await expect(provider.getMarketData("PACIFICA:NVDA", "D")).rejects.toThrow(
      "history is incomplete"
    );
  });

  it("keeps the chart timeframe's full window", async () => {
    class LateChart extends ListedProvider {
      protected override async fetchBars(
        symbol: string,
        timeframe: string,
        from: number,
        to: number
      ) {
        const bars = await super.fetchBars(symbol, timeframe, from, to);
        return timeframe === "15" ? bars.slice(4) : bars; // first hour missing
      }
    }
    await expect(new LateChart().getMarketData("PACIFICA:NVDA", "15")).rejects.toThrow(
      "history is incomplete"
    );
  });
});
