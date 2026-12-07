// SPDX-License-Identifier: AGPL-3.0-only
// Runs the real PineTS engine offline on deterministic synthetic candles.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { runBacktest } from "../src/engine/backtest.ts";
import { compileScript } from "../src/engine/compile.ts";
import { EngineError } from "../src/engine/errors.ts";
import { SyntheticProvider } from "../src/engine/providers/synthetic.ts";
import type { BacktestRequest } from "../src/protocol.ts";

// Double RSI [Alorse], MPL-2.0 (notice kept in the file), one of the scripts
// whose PineTS trades were checked against TradingView.
const readDoubleRsi = () =>
  readFile(new URL("./fixtures/double-rsi.pine", import.meta.url), "utf8");

const PINE_V4 = `//@version=4
strategy("v4 script")
if crossover(sma(close, 5), sma(close, 20))
    strategy.entry("L", strategy.long)
`;

const EMA_CROSS = `//@version=5
strategy("EMA cross", overlay=true, initial_capital=1000, default_qty_type=strategy.percent_of_equity, default_qty_value=10)
fast = ta.ema(close, input.int(9, "Fast"))
slow = ta.ema(close, input.int(21, "Slow"))
if ta.crossover(fast, slow)
    strategy.entry("Long", strategy.long)
if ta.crossunder(fast, slow)
    strategy.entry("Short", strategy.short)
strategy.exit("Long SL", "Long", stop=strategy.position_avg_price * 0.99)
strategy.exit("Short SL", "Short", stop=strategy.position_avg_price * 1.01)
`;

const INDICATOR = `//@version=5
indicator("Just an EMA")
plot(ta.ema(close, 20))
`;

const FROM = Date.UTC(2025, 0, 1);
const TO = FROM + 3000 * 900_000;

function request(overrides: Partial<BacktestRequest> = {}): BacktestRequest {
  return {
    source: EMA_CROSS,
    venue: "lighter",
    symbol: "BTC",
    timeframe: "15",
    from: FROM,
    to: TO,
    include: { fills: true, plots: false },
    ...overrides,
  };
}

const deps = {
  providerFactory: (_venue: unknown, window: ConstructorParameters<typeof SyntheticProvider>[0]) =>
    new SyntheticProvider(window),
  now: () => TO + 60_000,
};

async function errorCode(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    return error instanceof EngineError ? error.code : `unexpected: ${String(error)}`;
  }
}

describe("compile", () => {
  it("compiles a bundled v5 strategy and lists its inputs", async () => {
    const result = await compileScript({ source: await readDoubleRsi() });
    expect(result).toMatchObject({
      ok: true,
      pineVersion: 5,
      declaration: "strategy",
      tradable: true,
    });
    expect(result.title).toBe("Double RSI [Alorse]");
    expect(result.inputs.map((input) => input.title)).toEqual(
      expect.arrayContaining(["Length", "Source", "Timeframe"])
    );
  });

  it("rejects Pine v4 with a clear code", async () => {
    expect(await errorCode(compileScript({ source: PINE_V4 }))).toBe("unsupported_version");
  });

  it("rejects scripts without a version marker or with undeclared identifiers", async () => {
    expect(await errorCode(compileScript({ source: 'strategy("x")' }))).toBe("missing_version");
    const broken = `//@version=5\nstrategy("x")\nif notDefinedAnywhere > 1\n    strategy.entry("L", strategy.long)\n`;
    expect(["transpile_failed", "runtime_failed"]).toContain(
      await errorCode(compileScript({ source: broken }))
    );
  });

  it("marks indicator() scripts as not tradable", async () => {
    const result = await compileScript({ source: INDICATOR });
    expect(result).toMatchObject({ declaration: "indicator", tradable: false });
  });
});

describe("backtest", () => {
  it("runs a strategy, passes its self-checks, and reports resting stops", async () => {
    const result = await runBacktest(request(), deps);
    expect(result.checks).toEqual({ positionMatchesEngine: true, exitsOnlyReduce: true });
    expect(result.metrics.closedTrades).toBeGreaterThan(5);
    expect(result.market).toMatchObject({ symbol: "LIGHTER:BTC", bars: 3000 });
    if (result.position.direction !== "flat") {
      expect(result.openOrders.some((order) => order.type === "stop" && order.reduceOnly)).toBe(
        true
      );
    }
  });

  it("is deterministic for the same anchor and cached prepared scripts", async () => {
    const [a, b] = await Promise.all([runBacktest(request(), deps), runBacktest(request(), deps)]);
    const c = await runBacktest(request(), deps);
    expect(a.fills?.map((fill) => fill.fillId)).toEqual(b.fills?.map((fill) => fill.fillId));
    expect(c.fills?.map((fill) => fill.fillId)).toEqual(a.fills?.map((fill) => fill.fillId));
    expect(a.metrics.netProfit).toBe(b.metrics.netProfit);
    expect(c.metrics.netProfit).toBe(a.metrics.netProfit);
  });

  it("drops position-opening orders before tradeFrom without touching the script", async () => {
    const tradeFrom = FROM + 1500 * 900_000;
    const result = await runBacktest(request({ tradeFrom }), deps);
    const fills = result.fills ?? [];
    expect(fills.length).toBeGreaterThan(0);
    expect(fills.every((fill) => fill.barTime >= tradeFrom)).toBe(true);
  });

  it("applies input overrides", async () => {
    const base = await runBacktest(request(), deps);
    const slower = await runBacktest(request({ inputs: { Fast: 20, Slow: 80 } }), deps);
    expect(slower.metrics.closedTrades).toBeLessThan(base.metrics.closedTrades);
  });

  it("replaces the script's commission and slippage with cost overrides", async () => {
    const base = await runBacktest(request(), deps);
    expect(base.costs).toBeNull();
    expect(base.script.commissionValue ?? 0).toBe(0);

    const costs = { commissionPct: 0.05, slippagePct: 0.02 };
    const charged = await runBacktest(request({ costs }), deps);
    expect(charged.costs).toMatchObject(costs);
    expect(charged.costs?.slippageTicks).toBeGreaterThan(0);
    expect(charged.script).toMatchObject({ commissionType: "percent", commissionValue: 0.05 });
    expect(charged.script.slippageTicks).toBe(charged.costs?.slippageTicks);
    // Same entries and exits, each paying commission and worse fills.
    expect(charged.metrics.closedTrades).toBe(base.metrics.closedTrades);
    expect(charged.trades.every((trade) => trade.commission > 0)).toBe(true);
    expect(charged.metrics.netProfit).toBeLessThan(base.metrics.netProfit);

    // A cached prepared script without overrides keeps the script's own costs.
    const again = await runBacktest(request(), deps);
    expect(again.metrics.netProfit).toBe(base.metrics.netProfit);
  });

  it("serves request.security from the provider (Double RSI)", async () => {
    const result = await runBacktest(request({ source: await readDoubleRsi() }), deps);
    expect(result.checks.positionMatchesEngine).toBe(true);
  });

  it("refuses indicator() scripts", async () => {
    expect(await errorCode(runBacktest(request({ source: INDICATOR }), deps))).toBe(
      "not_a_strategy"
    );
  });
});
