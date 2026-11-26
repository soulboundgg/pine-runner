// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchJson, symbolFromTickerId } from "../src/engine/providers/base.ts";
import { SyntheticProvider } from "../src/engine/providers/synthetic.ts";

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
