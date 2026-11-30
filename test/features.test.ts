// SPDX-License-Identifier: AGPL-3.0-only
// Pine strategy features beyond plain entry/exit. Each test runs a small script
// on deterministic synthetic candles through the real engine and checks exact
// positions, fill kinds and open orders, not just that the self-checks pass.
import { describe, expect, it } from "vitest";
import { runBacktest } from "../src/engine/backtest.ts";
import { SyntheticProvider } from "../src/engine/providers/synthetic.ts";
import type { HistoryWindow } from "../src/engine/providers/types.ts";
import type { Action, BacktestRequest, BacktestResult, Fill } from "../src/protocol.ts";

const STEP = 900_000;
const FROM = Date.UTC(2025, 0, 1);
const barTime = (index: number) => FROM + index * STEP;

/** Run `source` on synthetic BTC 15m candles for bars 0..lastBar (inclusive). */
async function run(
  source: string,
  lastBar = 999,
  overrides: Partial<BacktestRequest> = {}
): Promise<{ result: BacktestResult; providers: SyntheticProvider[] }> {
  const providers: SyntheticProvider[] = [];
  const result = await runBacktest(
    {
      source,
      venue: "lighter",
      symbol: "BTC",
      timeframe: "15",
      from: FROM,
      to: barTime(lastBar + 1),
      include: { fills: true, plots: true },
      ...overrides,
    },
    {
      providerFactory: (_venue, window: HistoryWindow) => {
        const provider = new SyntheticProvider(window);
        providers.push(provider);
        return provider;
      },
      now: () => barTime(lastBar + 1) + 60_000,
    }
  );
  expect(result.checks).toEqual({ positionMatchesEngine: true, exitsOnlyReduce: true });
  return { result, providers };
}

/** Bars 0..n of the same synthetic series the engine saw. */
async function syntheticBars(symbol: string, lastBar: number) {
  const provider = new SyntheticProvider({
    chartTimeframe: "15",
    chartFrom: FROM,
    higherTimeframeFrom: FROM,
    until: barTime(lastBar + 1),
  });
  return await provider.getMarketData(`SYNTHETIC:${symbol}`, "15");
}

const summarize = (actions: Action[]) =>
  actions.map((action) => [action.barIndex, action.transition, round(action.positionAfter)]);
const fillsOf = (result: BacktestResult): Fill[] => result.fills ?? [];
const round = (value: number) => Math.round(value * 1e8) / 1e8;

const FIXED = "initial_capital=1000000, default_qty_type=strategy.fixed, default_qty_value=1";

describe("pyramiding", () => {
  const source = `//@version=5
strategy("Pyramid", pyramiding=3, ${FIXED})
phase = bar_index % 200
if phase == 10 or phase == 20 or phase == 30
    strategy.entry("Long", strategy.long)
if phase == 100
    strategy.close("Long")
`;

  it("adds to the position up to the limit and closes every lot in one exit", async () => {
    const { result } = await run(source, 399);
    // Orders placed on a bar's close fill at the next bar's open.
    expect(summarize(result.actions)).toEqual([
      [11, "open", 1],
      [21, "increase", 2],
      [31, "increase", 3],
      [101, "close", 0],
      [211, "open", 1],
      [221, "increase", 2],
      [231, "increase", 3],
      [301, "close", 0],
    ]);
    // Three lots closed by one strategy.close are one exit order, not three.
    const exits = fillsOf(result).filter((fill) => fill.kind === "exit");
    expect(exits.map((fill) => [fill.barIndex, fill.orderId, fill.qty])).toEqual([
      [101, "Close entry(s) order Long", 3],
      [301, "Close entry(s) order Long", 3],
    ]);
    expect(result.trades).toHaveLength(6);
  });

  it("ignores entries beyond the pyramiding limit", async () => {
    const capped = source.replace("pyramiding=3", "pyramiding=2");
    const { result } = await run(capped, 199);
    expect(summarize(result.actions)).toEqual([
      [11, "open", 1],
      [21, "increase", 2],
      [101, "close", 0],
    ]);
  });
});

describe("partial exits", () => {
  const source = `//@version=5
strategy("Partial", initial_capital=1000000, default_qty_type=strategy.fixed, default_qty_value=4)
phase = bar_index % 200
if phase == 10
    strategy.entry("Long", strategy.long)
if phase == 50
    strategy.close("Long", qty_percent=50)
if phase == 90
    strategy.close("Long")
`;

  it("reduces by qty_percent, then closes the rest", async () => {
    const { result } = await run(source, 199);
    expect(summarize(result.actions)).toEqual([
      [11, "open", 4],
      [51, "reduce", 2],
      [91, "close", 0],
    ]);
    const fills = fillsOf(result);
    // The engine splits the trade at the partial exit; the entry is still one order of 4.
    expect(fills.map((fill) => [fill.barIndex, fill.kind, fill.side, fill.qty])).toEqual([
      [11, "entry", "buy", 4],
      [51, "exit", "sell", 2],
      [91, "exit", "sell", 2],
    ]);
    expect(result.trades.map((trade) => trade.qty)).toEqual([2, 2]);
  });

  it("reports a resting partial take-profit as closeFraction 0.5", async () => {
    const withBracket = `//@version=5
strategy("Partial TP", initial_capital=1000000, default_qty_type=strategy.fixed, default_qty_value=4)
if bar_index == 10
    strategy.entry("Long", strategy.long)
strategy.exit("TP half", "Long", qty_percent=50, limit=strategy.position_avg_price * 1.5)
`;
    const { result } = await run(withBracket, 20);
    expect(result.position.size).toBe(4);
    expect(result.openOrders).toHaveLength(1);
    expect(result.openOrders[0]).toMatchObject({
      orderId: "TP half",
      category: "exit",
      type: "limit",
      side: "sell",
      reduceOnly: true,
      fromEntry: "Long",
      closeFraction: 0.5,
      qty: 2,
    });
    const avg = result.position.avgPrice ?? 0;
    expect(result.openOrders[0]?.limitPrice).toBeCloseTo(avg * 1.5, 0);
  });
});

describe("trailing stops", () => {
  // mintick is 0.1, so 3000 ticks = 300 of price, 1000 ticks = 100.
  const source = `//@version=5
strategy("Trail", ${FIXED})
if strategy.position_size == 0 and bar_index % 300 == 10
    strategy.entry("Long", strategy.long)
strategy.exit("Trail", "Long", trail_points=3000, trail_offset=1000)
`;

  it("exits through the trailing stop inside the bar", async () => {
    const { result } = await run(source, 1199);
    const exits = fillsOf(result).filter((fill) => fill.kind === "exit");
    expect(exits.length).toBeGreaterThan(0);
    for (const exit of exits) {
      expect(exit.orderId).toBe("Trail");
      expect(exit.priceKind).not.toBe("close");
    }
    // A trailing stop only exits after price ran trail_points above entry, and
    // then only 100 (offset) below the best price, so no exit is far below entry.
    for (const trade of result.trades) {
      expect(trade.exitPrice ?? 0).toBeGreaterThan(trade.entryPrice + 300 - 100 - 1);
    }
  });

  it("reports the working trailing stop as an open order", async () => {
    const { result } = await run(source, 12);
    expect(result.position.direction).toBe("long");
    expect(result.openOrders).toHaveLength(1);
    expect(result.openOrders[0]).toMatchObject({
      orderId: "Trail",
      category: "exit",
      type: "trailing_stop",
      side: "sell",
      reduceOnly: true,
      closeFraction: 1,
    });
    expect(result.openOrders[0]?.trail).toMatchObject({ points: 3000, offset: 1000 });
  });
});

describe("limit and stop entries", () => {
  const source = `//@version=5
strategy("Resting entries", ${FIXED})
phase = bar_index % 100
if strategy.position_size == 0 and phase == 10
    strategy.entry("Dip", strategy.long, limit=close - 50)
if strategy.position_size == 0 and phase == 60
    strategy.entry("Break", strategy.short, stop=close - 50)
if phase == 40
    strategy.close("Dip")
if phase == 90
    strategy.close("Break")
`;

  it("reports unfilled limit and stop entries with their prices", async () => {
    const bars = await syntheticBars("BTC", 10);
    const { result: limitPending } = await run(source, 10);
    expect(limitPending.position.direction).toBe("flat");
    expect(limitPending.openOrders).toHaveLength(1);
    expect(limitPending.openOrders[0]).toMatchObject({
      orderId: "Dip",
      category: "entry",
      type: "limit",
      side: "buy",
      reduceOnly: false,
      qty: 1,
      stopPrice: null,
    });
    expect(limitPending.openOrders[0]?.limitPrice).toBeCloseTo((bars[10]?.close ?? 0) - 50, 5);
    expect(limitPending.openOrders[0]?.notionalFraction).toBeGreaterThan(0);

    const stopBars = await syntheticBars("BTC", 60);
    const { result: stopPending } = await run(source, 60);
    expect(stopPending.position.direction).toBe("flat");
    expect(stopPending.openOrders).toHaveLength(1);
    expect(stopPending.openOrders[0]).toMatchObject({
      orderId: "Break",
      category: "entry",
      type: "stop",
      side: "sell",
      reduceOnly: false,
      limitPrice: null,
    });
    expect(stopPending.openOrders[0]?.stopPrice).toBeCloseTo((stopBars[60]?.close ?? 0) - 50, 5);
  });

  it("fills a limit buy at or below its limit, and a stop sell at or below its stop", async () => {
    const bars = await syntheticBars("BTC", 999);
    const { result } = await run(source, 999);
    const entries = fillsOf(result).filter((fill) => fill.kind === "entry");
    expect(entries.some((fill) => fill.orderId === "Dip")).toBe(true);
    expect(entries.some((fill) => fill.orderId === "Break")).toBe(true);
    for (const fill of entries) {
      // The bar the order was placed on: phase 10 (Dip) or 60 (Break) of its cycle.
      // A pending entry is not cancelled by strategy.close, so it can fill cycles later.
      const placedPhase = fill.orderId === "Dip" ? 10 : 60;
      const cycleStart = fill.barIndex - (fill.barIndex % 100);
      const placedAt =
        fill.barIndex % 100 > placedPhase
          ? cycleStart + placedPhase
          : cycleStart - 100 + placedPhase;
      const trigger = (bars[placedAt]?.close ?? 0) - 50;
      // Buy limit and sell stop both fill at or below the trigger (better, or a gap).
      expect(fill.price).toBeLessThanOrEqual(trigger + 1e-6);
      expect(fill.priceKind).not.toBe("close");
    }
  });
});

describe("strategy.order", () => {
  const source = `//@version=5
strategy("Raw orders", ${FIXED})
phase = bar_index % 100
if phase == 10
    strategy.order("Buy", strategy.long, 2)
if phase == 40
    strategy.order("Sell", strategy.short, 3)
if phase == 70
    strategy.order("Cover", strategy.long, 1)
`;

  it("nets raw orders against the position: open, reverse through zero, close", async () => {
    const { result } = await run(source, 99);
    expect(summarize(result.actions)).toEqual([
      [11, "open", 2],
      [41, "reverse", -1],
      [71, "close", 0],
    ]);
    const reverseFills = fillsOf(result).filter((fill) => fill.barIndex === 41);
    expect(reverseFills.map((fill) => [fill.kind, fill.orderId, fill.side, fill.qty])).toEqual([
      ["exit", "Sell", "sell", 2],
      ["entry", "Sell", "sell", 1],
    ]);
  });
});

describe("process_orders_on_close", () => {
  const source = `//@version=5
strategy("On close", process_orders_on_close=true, ${FIXED})
phase = bar_index % 100
if phase == 10
    strategy.entry("Long", strategy.long)
if phase == 40
    strategy.close("Long")
`;

  it("fills on the signal bar's close instead of the next bar's open", async () => {
    const bars = await syntheticBars("BTC", 99);
    const { result } = await run(source, 99);
    expect(summarize(result.actions)).toEqual([
      [10, "open", 1],
      [40, "close", 0],
    ]);
    const fills = fillsOf(result);
    expect(fills.map((fill) => fill.priceKind)).toEqual(["close", "close"]);
    expect(fills[0]?.price).toBe(bars[10]?.close);
  });
});

describe("request.security on another symbol", () => {
  const source = `//@version=5
strategy("BTC reads ETH", ${FIXED})
eth = request.security("LIGHTER:ETH", "15", close)
plot(eth, "ETH close")
if bar_index == 10
    strategy.entry("Long", strategy.long)
`;

  it("fetches the other symbol's own candles and feeds them to the script", async () => {
    const ethBars = await syntheticBars("ETH", 49);
    const { result, providers } = await run(source, 49);
    const requested = providers.flatMap((provider) => provider.stats.requests);
    expect(requested.some((request) => request.symbol === "ETH")).toBe(true);
    const plotted = result.plots?.["ETH close"]?.data ?? [];
    expect(plotted).toHaveLength(50);
    // ETH trades at a different level than BTC, so this can't be BTC data.
    expect(plotted[20]?.value).toBe(ethBars[20]?.close);
    expect(plotted[20]?.value).toBeLessThan(10_000);
  });
});

describe("plot visuals", () => {
  const source = `//@version=5
strategy("Visuals", overlay=true, ${FIXED})
basis = ta.sma(close, 20)
upper = basis + 50
p1 = plot(basis, "Basis", color=color.orange, linewidth=2)
p2 = plot(upper, "Upper", color=close > basis ? color.green : color.red, style=plot.style_linebr)
fill(p1, p2, color=color.new(color.teal, 80), title="Band")
pc = plot(close, "Close", display=display.none)
fill(pc, p1, basis + 50, basis, color.new(color.green, 0), color.new(color.green, 100), title="Glow")
bgcolor(close > basis ? color.new(color.green, 90) : na, title="Trend")
plotshape(ta.crossover(close, basis), "Cross", shape.triangleup, location.belowbar, color.lime)
if bar_index == 30
    strategy.entry("Long", strategy.long)
`;

  it("returns styles, fill pairs, gradients and per-bar colors", async () => {
    const { result } = await run(source, 99);
    const plots = result.plots ?? {};
    expect(plots.Basis).toMatchObject({ kind: "line", overlay: true, linewidth: 2 });
    expect(plots.Basis?.color).toBeTruthy();
    expect(plots.Upper?.style).toBe("style_linebr");
    // Upper switches colour with the trend, so some bars carry their own colour.
    expect(plots.Upper?.data.some((point) => typeof point.color === "string")).toBe(true);
    expect(plots.Close?.display).toBeTruthy();
    expect(plots.Band).toMatchObject({ kind: "fill", plot1: "Basis", plot2: "Upper" });
    expect(plots.Glow).toMatchObject({
      kind: "fill",
      gradient: true,
      plot1: "Close",
      plot2: "Basis",
    });
    const glow = plots.Glow?.data.at(-1);
    expect(glow?.topValue).toBeTypeOf("number");
    expect(glow?.topColor).toBeTypeOf("string");
    expect(plots.Trend?.kind).toBe("background");
    expect(plots.Trend?.data.some((point) => point.color === null)).toBe(true);
    expect(plots.Cross).toMatchObject({
      kind: "shape",
      style: "shape_triangle_up",
      location: "BelowBar",
    });
    expect(plots.Cross?.data.some((point) => point.value === 1)).toBe(true);
  });
});
