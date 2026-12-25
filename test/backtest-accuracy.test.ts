// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from "vitest";
import { type DataBudgets, runBacktest } from "../src/engine/backtest.ts";
import { type Bar, VenueProvider } from "../src/engine/providers/base.ts";
import { LighterProvider } from "../src/engine/providers/lighter.ts";
import { PacificaProvider } from "../src/engine/providers/pacifica.ts";
import { SyntheticProvider } from "../src/engine/providers/synthetic.ts";
import type { FundingRate, HistoryWindow } from "../src/engine/providers/types.ts";
import { FundingIndex, priceMarks } from "../src/engine/valuation.ts";
import { MarketDataCache } from "../src/market-cache.ts";
import { type BacktestRequest, parseBacktestRequest, parseRunRequest } from "../src/protocol.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const STEP = 15 * MINUTE;
const FROM = Date.UTC(2025, 0, 1);
const WINDOW: HistoryWindow = {
  chartTimeframe: "15",
  chartFrom: FROM,
  higherTimeframeFrom: FROM,
  until: FROM + DAY,
};

class TapeProvider extends VenueProvider {
  protected readonly nativeTimeframes = ["1", "3", "15"];
  readonly fetched: string[] = [];
  private readonly minutes: Bar[];

  constructor(
    window: HistoryWindow,
    tape: number[][],
    private readonly options: { quiet?: number[]; noMinutes?: boolean } = {}
  ) {
    super("pacifica", window);
    let previous = tape[0]?.[0] ?? 0;
    this.minutes = tape.flatMap((closes, candle) =>
      closes.map((close, minute) => {
        const open = previous;
        previous = close;
        const openTime = FROM + candle * STEP + minute * MINUTE;
        const high = Math.max(open, close);
        return { openTime, open, high, low: Math.min(open, close), close, volume: 1 };
      })
    );
  }

  protected async fetchBars(_symbol: string, timeframe: string, from: number, to: number) {
    this.fetched.push(timeframe);
    const size = timeframe === "15" ? 15 : Number(timeframe);
    if (size < 15 && this.options.noMinutes) throw new Error("no such candles");
    const bars: Bar[] = [];
    for (let i = 0; i + size <= this.minutes.length; i += size) {
      const part = this.minutes.slice(i, i + size);
      const openTime = (part[0] as Bar).openTime;
      if (openTime < from || openTime + size * MINUTE > to) continue;
      if (size === 1 && this.options.quiet?.includes(i)) continue;
      bars.push({
        openTime,
        open: (part[0] as Bar).open,
        close: (part.at(-1) as Bar).close,
        high: Math.max(...part.map((bar) => bar.high)),
        low: Math.min(...part.map((bar) => bar.low)),
        volume: 1,
      });
    }
    return bars;
  }

  protected async fetchMarket(symbol: string) {
    return { symbol, base: symbol, quote: "USD", tickSize: 1, qtyStep: 0.001 };
  }
}

const flat = (price: number) => Array.from({ length: 15 }, () => price);

async function runTape(
  tape: number[][],
  overrides: Partial<BacktestRequest> = {},
  options: ConstructorParameters<typeof TapeProvider>[2] = {}
) {
  let provider: TapeProvider | undefined;
  const to = FROM + tape.length * STEP;
  const result = await runBacktest(
    {
      source: `//@version=6
strategy("bracket", default_qty_type=strategy.fixed, default_qty_value=1)
if bar_index == 1
    strategy.entry("L", strategy.long)
strategy.exit("X", "L", profit=10, loss=10)`,
      venue: "pacifica",
      symbol: "BTC",
      timeframe: "15",
      from: FROM,
      to,
      ...overrides,
    },
    {
      providerFactory: (_venue, window) => {
        provider = new TapeProvider(window, tape, options);
        return provider;
      },
      now: () => to + MINUTE,
    }
  );
  return { result, provider: provider as TapeProvider };
}

describe("fills settled on finer candles", () => {
  // Price falls first, but the high is nearer the open, so PineTS assumes it came first.
  const stopFirst = [1000, 995, 988, 985, 990, 1000, 1005, 1010, 1012, 1008, 1004, 1002];
  const candle = [...stopFirst, 1001, 1001, 1001];
  const tape = [flat(1000), flat(1000), candle, flat(1001), flat(1001)];

  it("takes the stop when the stop was really hit first", async () => {
    const guessed = await runTape(tape);
    expect(guessed.result.trades[0]?.exitPrice).toBe(1010);
    expect(guessed.result.intrabar).toBeNull();
    expect(guessed.provider.fetched).not.toContain("1");

    const { result } = await runTape(tape, { intrabar: true });
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]?.exitPrice).toBe(990);
    expect(result.intrabar).toEqual({ timeframe: "1", ambiguous: 1, resolved: 1 });
  });

  it("accepts minutes without a candle, which venues leave out", async () => {
    const { result } = await runTape(tape, { intrabar: true }, { quiet: [2 * 15 + 13] });
    expect(result.trades[0]?.exitPrice).toBe(990);
    expect(result.intrabar).toMatchObject({ ambiguous: 1, resolved: 1 });
  });

  it("does not trust finer candles that miss the candle's low", async () => {
    const quiet = [2, 3, 4].map((minute) => 2 * 15 + minute);
    const { result } = await runTape(tape, { intrabar: true }, { quiet });
    expect(result.trades[0]?.exitPrice).toBe(1010);
    expect(result.intrabar).toMatchObject({ ambiguous: 1, resolved: 0 });
  });

  it("falls back to the engine's own guess when the venue has no finer candles", async () => {
    const { result } = await runTape(tape, { intrabar: true }, { noMinutes: true });
    expect(result.trades[0]?.exitPrice).toBe(1010);
    expect(result.intrabar).toMatchObject({ ambiguous: 1, resolved: 0 });
  });

  it("fills at the order's own price, and keeps trading, when price jumps between minutes", async () => {
    const jumpy = [1000, 1003, 985, 985, 1012, 1012, 1005, 1005, 1005, 1005, 1005, 1005];
    const jump = [...jumpy, 1005, 1005, 1005];
    const short = `//@version=6
strategy("short", default_qty_type=strategy.fixed, default_qty_value=1)
if bar_index == 1 or bar_index == 3
    strategy.entry("S", strategy.short)
strategy.exit("X", "S", profit=10, loss=10)`;
    const up = [1000, 997, 1015, 1015, 988, 988, 995, 995, 995, 995, 995, 995, 995, 995, 995];
    const long = await runTape([flat(1000), flat(1000), jump, flat(1005)], { intrabar: true });
    expect(long.result.trades[0]?.exitPrice).toBe(990);
    const { result } = await runTape([flat(1000), flat(1000), up, flat(995), up, flat(995)], {
      intrabar: true,
      source: short,
    });
    expect(result.trades.map((trade) => trade.exitPrice)).toEqual([1010, 1005]);
    expect(result.openTrades).toEqual([]);
  });

  it("asks for no finer candles when nothing depends on them", async () => {
    const calm = [flat(1000), flat(1000), flat(1004), flat(1012), flat(1012)];
    const { result, provider } = await runTape(calm, { intrabar: true });
    expect(result.intrabar).toMatchObject({ ambiguous: 0, resolved: 0 });
    expect(provider.fetched).not.toContain("1");
  });

  it("uses coarser candles for longer windows, never less than three to a chart candle", () => {
    const provider = new PacificaProvider(WINDOW);
    expect(provider.finerTimeframe("15", 30 * DAY)).toBe("1");
    expect(provider.finerTimeframe("15", 90 * DAY)).toBe("3");
    expect(provider.finerTimeframe("15", 365 * DAY)).toBe("5");
    expect(provider.finerTimeframe("240", 365 * DAY)).toBe("15");
    expect(provider.finerTimeframe("1", 7 * DAY)).toBeNull();
  });
});

const CROSS = `//@version=6
strategy("cross", default_qty_type=strategy.percent_of_equity, default_qty_value=50)
fast = ta.sma(close, 5)
slow = ta.sma(close, 20)
if ta.crossover(fast, slow)
    strategy.entry("L", strategy.long)
if ta.crossunder(fast, slow)
    strategy.entry("S", strategy.short)
plot(slow, "slow")`;

class FundedProvider extends SyntheticProvider {
  protected override async fetchFunding(_symbol: string, from: number, to: number) {
    const rates: FundingRate[] = [];
    for (let time = Math.floor(from / HOUR) * HOUR; time <= to; time += HOUR) {
      if (time > from) rates.push({ time, rate: 0.0001 });
    }
    return rates;
  }
}

function runCross(
  overrides: Partial<BacktestRequest> = {},
  Provider: typeof SyntheticProvider = FundedProvider,
  budgets?: DataBudgets
) {
  const to = overrides.to ?? FROM + 10 * DAY;
  return runBacktest(
    {
      source: CROSS,
      venue: "lighter",
      symbol: "BTC",
      timeframe: "15",
      from: FROM,
      to,
      include: { plots: true },
      ...overrides,
    },
    { providerFactory: (_venue, window) => new Provider(window), now: () => to + MINUTE, budgets }
  );
}

describe("open positions and marks", () => {
  it("reports what is still open at the last close, after its entry fee", async () => {
    const costs = { commissionPct: 0.1, slippagePct: 0 };
    const result = await runCross({ costs });
    const open = result.openTrades[0];
    if (!open) throw new Error("expected an open position");
    expect(result.openTrades).toHaveLength(1);
    const close = result.lastBar?.close as number;
    const sign = open.direction === "long" ? 1 : -1;
    const gross = sign * (close - open.entryPrice) * open.qty;
    expect(open.profit).toBeCloseTo(gross - open.qty * open.entryPrice * 0.001, 6);
    expect(result.trades.every((trade) => trade.maxLossPct >= 0)).toBe(true);
  });

  it("marks the price hourly on the hour, ending with the last candle", async () => {
    const { marks, lastBar } = await runCross();
    expect(marks[0]?.time).toBe(FROM + HOUR);
    expect(marks.every((mark) => mark.time % HOUR === 0)).toBe(true);
    expect(marks.at(-1)?.close).toBe(lastBar?.close);
  });

  it("spaces marks out over long windows but always marks midnight UTC", () => {
    const candles = Array.from({ length: 180 * 96 }, (_, i) => ({
      openTime: FROM + i * STEP,
      close: i,
    }));
    const marks = priceMarks(candles, "15", FROM, null);
    expect(marks.length).toBeLessThanOrEqual(400);
    expect(marks.filter((mark) => mark.time % DAY === 0)).toHaveLength(180);
  });
});

describe("funding", () => {
  it("charges each payment at the price of its time, and only what was held", () => {
    const candles = [100, 100, 100, 100, 200, 200, 200, 200].map((close, i) => ({
      openTime: FROM + i * STEP,
      close,
    }));
    const rates = [
      { time: FROM + HOUR, rate: 0.01 },
      { time: FROM + 2 * HOUR, rate: -0.02 },
    ];
    const funding = new FundingIndex(rates, candles, STEP);
    expect(funding.at(FROM + HOUR - 1)).toBe(0);
    expect(funding.at(FROM + HOUR)).toBeCloseTo(1, 10);
    expect(funding.at(FROM + 3 * HOUR)).toBeCloseTo(1 - 4, 10);
  });

  it("reports funding per trade without touching fills or metrics", async () => {
    const plain = await runCross();
    const funded = await runCross({ funding: true });
    expect(plain.funding).toBeNull();
    expect(plain.trades[0]).not.toHaveProperty("fundingIndex");
    expect(funded.funding).toEqual({ payments: 240, expected: 240 });
    expect(funded.metrics).toEqual(plain.metrics);
    const trade = funded.trades.find((t) => (t.exitTime ?? 0) - t.entryTime > 4 * HOUR);
    if (!trade?.fundingIndex || !trade.exitTime) throw new Error("expected a funded trade");
    const hours = Math.floor(trade.exitTime / HOUR) - Math.floor(trade.entryTime / HOUR);
    const perUnit = trade.fundingIndex.exit - trade.fundingIndex.entry;
    expect(perUnit / (hours * 0.0001 * trade.entryPrice)).toBeCloseTo(1, 1);
  });

  it("leaves funding out instead of failing when the venue can't answer", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    class Broken extends SyntheticProvider {
      protected override fetchFunding(): Promise<FundingRate[]> {
        return Promise.reject(new Error("503"));
      }
    }
    const result = await runCross({ funding: true }, Broken);
    expect(result.funding).toBeNull();
    expect(result.trades.length).toBeGreaterThan(0);
    vi.restoreAllMocks();
  });
});

describe("warm-up candles", () => {
  it("never appear in trades, marks or plots", async () => {
    const tradeFrom = FROM + 5 * DAY;
    const result = await runCross({ tradeFrom, funding: true });
    const plotted = Object.values(result.plots ?? {}).flatMap((plot) => plot.data ?? []);
    expect(plotted.length).toBeGreaterThan(0);
    expect(plotted.every((point) => point.time >= tradeFrom)).toBe(true);
    expect(result.marks[0]?.time).toBe(tradeFrom + HOUR);
    expect(result.trades.every((trade) => trade.entryTime >= tradeFrom)).toBe(true);
    expect(result.funding?.expected).toBe(120);
  });
});

describe("history", () => {
  it("answers that candles are still loading instead of running out of time", async () => {
    class Slow extends SyntheticProvider {
      protected override fetchBars(): Promise<Bar[]> {
        return new Promise(() => {});
      }
    }
    const budgets = { historyMs: 10, optionalMs: 10 };
    await expect(runCross({ funding: true }, Slow, budgets)).rejects.toMatchObject({
      code: "history_loading",
    });
  });

  it("says where the last gap ends", async () => {
    const outage = FROM + 3 * DAY;
    class Gappy extends SyntheticProvider {
      protected override async fetchBars(symbol: string, tf: string, from: number, to: number) {
        const bars = await super.fetchBars(symbol, tf, from, to);
        return bars.filter((bar) => bar.openTime !== outage);
      }
    }
    expect((await runCross()).lastGapEnd).toBeNull();
    expect((await runCross({}, Gappy)).lastGapEnd).toBe(outage + STEP);
  });
});

describe("requests", () => {
  const body = {
    source: CROSS,
    venue: "lighter",
    symbol: "BTC",
    timeframe: "15",
    from: FROM,
    to: FROM + DAY,
  };

  it("are opt-in for backtests and never reach live runs", () => {
    expect(parseBacktestRequest(body)).not.toHaveProperty("intrabar");
    expect(parseBacktestRequest({ ...body, intrabar: true, funding: true })).toMatchObject({
      intrabar: true,
      funding: true,
    });
    const live = parseRunRequest({
      ...body,
      until: FROM + DAY,
      tradeFrom: FROM,
      cursor: FROM,
      engineVersion: "0.13.1",
      intrabar: true,
      funding: true,
    });
    expect(live).not.toHaveProperty("intrabar");
    expect(live).not.toHaveProperty("funding");
  });
});

describe("cached extras", () => {
  const bars = (from: number, to: number) =>
    Array.from({ length: (to - from) / MINUTE }, (_, i) => ({
      openTime: from + i * MINUTE,
      open: 1,
      high: 1,
      low: 1,
      close: 1,
      volume: 1,
    }));

  it("keeps distant blocks apart, and a block that ends in a quiet minute whole", async () => {
    const fetchBarBlock = vi.fn(async (_v, _s, _tf, from: number, to: number) =>
      bars(from, to).slice(0, -1)
    );
    const cache = new MarketDataCache({ fetchBars: vi.fn(), fetchMarket: vi.fn(), fetchBarBlock });
    const block = (day: number) =>
      cache.getBarBlock("pacifica", "BTC", "1", FROM + day * DAY, FROM + day * DAY + 8 * HOUR);
    await block(0);
    await block(20);
    expect((await block(0)).hit).toBe(true);
    expect((await block(20)).hit).toBe(true);
    expect(fetchBarBlock).toHaveBeenCalledTimes(2);
  });

  it("only asks for funding published since the last read", async () => {
    const fetchFunding = vi.fn(async (_v, _s, from: number, to: number) => {
      const rates: FundingRate[] = [];
      for (let time = from + HOUR; time <= to; time += HOUR) rates.push({ time, rate: 1 });
      return rates;
    });
    const cache = new MarketDataCache({ fetchBars: vi.fn(), fetchMarket: vi.fn(), fetchFunding });
    expect(await cache.getFunding("lighter", "BTC", FROM, FROM + DAY)).toHaveLength(24);
    expect(await cache.getFunding("lighter", "BTC", FROM, FROM + 2 * DAY)).toHaveLength(48);
    expect(await cache.getFunding("lighter", "BTC", FROM + DAY, FROM + 2 * DAY)).toHaveLength(24);
    expect(fetchFunding.mock.calls.map((call) => call[2])).toEqual([FROM, FROM + DAY]);
  });

  it("does not ask again for a payment that never came, nor straight after a failure", async () => {
    const fetchFunding = vi.fn(async () => [{ time: FROM + HOUR, rate: 1 }]);
    const cache = new MarketDataCache({ fetchBars: vi.fn(), fetchMarket: vi.fn(), fetchFunding });
    await cache.getFunding("lighter", "BTC", FROM, FROM + DAY);
    await cache.getFunding("lighter", "BTC", FROM, FROM + DAY);
    expect(fetchFunding).toHaveBeenCalledTimes(1);

    fetchFunding.mockRejectedValue(new Error("busy"));
    await expect(cache.getFunding("lighter", "ETH", FROM, FROM + DAY)).rejects.toThrow("busy");
    expect(await cache.getFunding("lighter", "ETH", FROM, FROM + DAY)).toBeNull();
    expect(fetchFunding).toHaveBeenCalledTimes(2);
  });
});

describe("venue APIs", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const respond = (body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status: 200, headers });

  it("pages Pacifica funding back to the start and rounds to the hour", async () => {
    const row = (hour: number, rate: string) => ({
      funding_rate: rate,
      created_at: FROM + hour * HOUR + 1_500,
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        respond({ data: [row(4, "0.4"), row(3, "0.3")], has_more: true, next_cursor: "older" })
      )
      .mockResolvedValueOnce(
        respond({ data: [row(2, "0.2"), row(0, "0.1")], has_more: true, next_cursor: "oldest" })
      );
    vi.stubGlobal("fetch", fetchMock);
    const provider = new PacificaProvider(WINDOW, "https://pacifica.test");
    expect(await provider.loadRawFunding("BTC", FROM, FROM + 3 * HOUR)).toEqual([
      { time: FROM + 2 * HOUR, rate: 0.2 },
      { time: FROM + 3 * HOUR, rate: 0.3 },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain("cursor=older");
  });

  it("reads Lighter funding as a fraction, negative when shorts pay", async () => {
    const details = [{ symbol: "BTC", market_id: 1, price_decimals: 1, size_decimals: 5 }];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (!String(url).includes("/fundings")) return respond({ order_book_details: details });
        const at = (hour: number) => (FROM + hour * HOUR) / 1000;
        return respond({
          fundings: [
            { timestamp: at(1), rate: "0.0012", direction: "long" },
            { timestamp: at(2), rate: "0.0010", direction: "short" },
          ],
        });
      })
    );
    const provider = new LighterProvider(WINDOW, "https://lighter.test");
    const rates = await provider.loadRawFunding("BTC", FROM, FROM + DAY);
    expect(rates?.map(({ rate }) => rate)).toEqual([
      expect.closeTo(0.000012, 12),
      expect.closeTo(-0.00001, 12),
    ]);
  });

  it("holds finer candles back while live runs need the rest of the rate limit", async () => {
    vi.useFakeTimers();
    const headers = {
      ratelimit: '"credits";r=560;t=30',
      "ratelimit-policy": '"credits";q=1000;w=60',
    };
    const fetchMock = vi.fn(async () => respond({ success: true, data: [] }, headers));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new PacificaProvider(WINDOW, "https://pacifica.test");
    await provider.loadRawBlock("BTC", "1", FROM, FROM + HOUR);
    const held = provider.loadRawBlock("BTC", "1", FROM + HOUR, FROM + 2 * HOUR);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await provider.loadRawTimeframeBars("BTC", "15", FROM, FROM + HOUR);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(31_000);
    await held;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("leaves room for live runs while it loads a long history", async () => {
    vi.useFakeTimers();
    const headers = {
      ratelimit: '"credits";r=360;t=30',
      "ratelimit-policy": '"credits";q=1000;w=60',
    };
    const fetchMock = vi.fn(async () => respond({ success: true, data: [] }, headers));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new PacificaProvider(WINDOW, "https://pacifica.test");
    const long = provider.loadRawTimeframeBars("BTC", "15", FROM, FROM + 100 * DAY);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await provider.loadRawTimeframeBars("ETH", "15", FROM, FROM + HOUR);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(61_000);
    await long;
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("stays under Lighter's limit and lets live runs go first", async () => {
    vi.useFakeTimers();
    const details = [{ symbol: "BTC", market_id: 1, size_decimals: 3, price_decimals: 1 }];
    const pages = vi.fn((url: string) => {
      const end = Number(new URL(url).searchParams.get("end_timestamp"));
      const c = Array.from({ length: 500 }, (_, i) => ({
        ...{ o: 1, h: 1, l: 1, c: 1, v: 1 },
        t: Math.floor(end / STEP) * STEP - i * STEP,
      }));
      return respond({ c });
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.includes("/candles") ? pages(url) : respond({ order_book_details: details })
      )
    );
    const provider = new LighterProvider(WINDOW, "https://lighter.test");
    const long = provider.loadRawTimeframeBars("BTC", "15", FROM - 400 * DAY, FROM);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(pages).toHaveBeenCalledTimes(47);
    await provider.loadRawTimeframeBars("BTC", "15", FROM - 20 * DAY, FROM, true);
    expect(pages).toHaveBeenCalledTimes(51);
    await vi.advanceTimersByTimeAsync(120_000);
    expect((await long).length).toBeGreaterThan(400 * 96);
  });
});
