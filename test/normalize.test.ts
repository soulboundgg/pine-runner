// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { type EngineContext, normalizeStrategyRun } from "../src/engine/normalize.ts";

// Six 15m bars. Prices are chosen so fills land exactly on bar opens.
const candles = [
  { openTime: 0, open: 100, close: 101 },
  { openTime: 900_000, open: 101, close: 102 },
  { openTime: 1_800_000, open: 102, close: 103 },
  { openTime: 2_700_000, open: 104, close: 103 },
  { openTime: 3_600_000, open: 103, close: 102 },
  { openTime: 4_500_000, open: 102, close: 101 },
];

// The engine quirks the normalizer must handle, seen on real runs:
//  - a reversal (Long closed by the "Short" entry) on bar 3,
//  - the new short closed on the same open by a stale TP ("Exit"),
//  - an open trade that reuses the id of a closed one ("trade_2").
function ledger(): EngineContext {
  return {
    strategy: {
      config: {
        title: "Fixture",
        default_qty_type: "percent_of_equity",
        default_qty_value: 10,
        initial_capital: 1000,
      },
      initial_capital: 1000,
      closedtrades: [
        {
          id: "trade_1",
          entry_id: "Long",
          entry_price: 101,
          entry_bar_index: 1,
          entry_time: 900_000,
          exit_id: "Short",
          exit_price: 104,
          exit_bar_index: 3,
          exit_time: 2_700_000,
          size: 1,
          profit: 3,
          status: "closed",
        },
        {
          id: "trade_2",
          entry_id: "Short",
          entry_price: 104,
          entry_bar_index: 3,
          entry_time: 2_700_000,
          exit_id: "Exit",
          exit_price: 104,
          exit_bar_index: 3,
          exit_time: 2_700_000,
          size: -0.9,
          profit: 0,
          status: "closed",
        },
      ],
      opentrades: [
        {
          id: "trade_2",
          entry_id: "Long",
          entry_price: 102,
          entry_bar_index: 5,
          entry_time: 4_500_000,
          size: 0.95,
          status: "open",
        },
      ],
      pending_orders: [
        {
          id: "Long SL",
          direction: 0,
          qty: 0,
          bar: 5,
          time: 4_500_000,
          status: "pending",
          category: "exit",
          from_entry: "Long",
          stop: 95,
          _placedDir: 1,
        },
        {
          id: "old",
          direction: 1,
          qty: 1,
          bar: 2,
          time: 1_800_000,
          status: "filled",
          category: "entry",
        },
      ],
      position_size: 0.95,
      position_avg_price: 102,
      netprofit: 3,
      grossprofit: 3,
      grossloss: 0,
      wintrades: 1,
    },
    plots: {
      EMA: {
        data: [
          { time: 0, value: 100.5 },
          { time: 900_000, value: Number.NaN },
        ],
      },
      __labels__: { data: [] },
    },
  };
}

function run() {
  return normalizeStrategyRun(
    { ctx: ledger(), candles, symbol: "LIGHTER:BTC", timeframe: "15" },
    { includePlots: true }
  );
}

describe("normalizeStrategyRun", () => {
  // Slippage moves a market fill off the bar's open, while a take-profit that the
  // open already satisfies still fills at the open exactly.
  it("keeps a same-bar exit behind its own entry when slippage moves the entry off the open", () => {
    const bars = [
      { openTime: 0, open: 100, close: 100 },
      { openTime: 1, open: 110, close: 109 },
    ];
    const trade = { entry_time: 0, status: "closed" as const };
    const ctx: EngineContext = {
      strategy: {
        initial_capital: 1000,
        position_size: 0,
        closedtrades: [
          {
            ...trade,
            id: "trade_0",
            entry_id: "Long",
            entry_price: 100.1,
            entry_bar_index: 0,
            exit_id: "Short",
            exit_price: 109.89,
            exit_bar_index: 1,
            exit_time: 1,
            size: 1,
          },
          {
            ...trade,
            id: "trade_1",
            entry_id: "Short",
            entry_price: 109.89,
            entry_bar_index: 1,
            entry_time: 1,
            exit_id: "Exit",
            exit_price: 110,
            exit_bar_index: 1,
            exit_time: 1,
            size: -2,
          },
        ],
        opentrades: [],
      },
    };
    const result = normalizeStrategyRun(
      { ctx, candles: bars, symbol: "LIGHTER:BTC", timeframe: "15" },
      {}
    );
    expect(result.checks).toEqual({ positionMatchesEngine: true, exitsOnlyReduce: true });
    expect(result.fills?.map((fill) => `${fill.kind}:${fill.orderId}`)).toEqual([
      "entry:Long",
      "exit:Short",
      "entry:Short",
      "exit:Exit",
    ]);
  });

  // One short closed in parts: `lots` sum to the entry, but not exactly in floating point.
  function shortClosedInParts(lots: number[], exitBars: number[]) {
    return normalizeStrategyRun(
      {
        ctx: {
          strategy: {
            initial_capital: 1_000_000,
            position_size: 0,
            closedtrades: lots.map((size, index) => ({
              id: `trade_${index}`,
              entry_id: "Short",
              entry_price: 101,
              entry_bar_index: 1,
              entry_time: 900_000,
              exit_id: `Close ${index}`,
              exit_price: 102,
              exit_bar_index: exitBars[index],
              exit_time: (exitBars[index] ?? 0) * 900_000,
              size: -size,
              profit: 0,
              status: "closed" as const,
            })),
            opentrades: [],
          },
        },
        candles,
        symbol: "LIGHTER:NVDA",
        timeframe: "15",
      },
      { includeFills: true }
    );
  }

  it("treats the rounding left by a full close as flat, not as a flipped position", () => {
    const lots = [206.904, 237.645, 255.06, 6864.889];
    const leftover = lots.reduce((left, lot) => left + lot, -lots.reduce((sum, lot) => sum + lot));
    expect(leftover).toBeGreaterThan(1e-12);

    const result = shortClosedInParts(lots, [2, 3, 4, 5]);
    expect(result.checks).toEqual({ positionMatchesEngine: true, exitsOnlyReduce: true });
    expect(result.fills?.at(-1)?.positionAfter).toBe(0);
    expect(result.actions.at(-1)?.action).toBe("flat");
  });

  it("still rejects an exit that has no position to close", () => {
    const result = shortClosedInParts([5], [0]);
    expect(result.checks.exitsOnlyReduce).toBe(false);
  });

  it("orders same-bar fills exit(old) → entry(new) → exit(new) and passes its self-checks", () => {
    const result = run();
    const bar3 = (result.fills ?? []).filter((fill) => fill.barIndex === 3);
    expect(bar3.map((fill) => `${fill.kind}:${fill.orderId}:${fill.side}`)).toEqual([
      "exit:Short:sell",
      "entry:Short:sell",
      "exit:Exit:buy",
    ]);
    expect(bar3.map((fill) => fill.positionAfter)).toEqual([0, -0.9, 0]);
    expect(result.checks).toEqual({ positionMatchesEngine: true, exitsOnlyReduce: true });
  });

  it("collapses each bar into one action with a target exposure", () => {
    const { actions } = run();
    expect(actions.map((action) => [action.barIndex, action.action, action.transition])).toEqual([
      [1, "long", "open"],
      [3, "flat", "close"],
      [5, "long", "open"],
    ]);
    expect(actions[0]?.targetExposure).toBeCloseTo((1 * 101) / 1000);
    // The bar-5 entry is sized against equity after trade_1's +3 profit.
    expect(actions[2]?.targetExposure).toBeCloseTo((0.95 * 102) / 1003);
  });

  it("builds fill ids from stable facts, never from PineTS's duplicate trade ids", () => {
    const fills = run().fills ?? [];
    const ids = fills.map((fill) => fill.fillId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("900000:entry:Long:buy");
    expect(ids).toContain("4500000:entry:Long:buy");
    expect(fills.every((fill) => fill.priceKind === "open")).toBe(true);
  });

  it("reports the script's working orders as reduce-only exits sized to the position", () => {
    const { openOrders, position } = run();
    expect(openOrders).toHaveLength(1);
    expect(openOrders[0]).toMatchObject({
      orderId: "Long SL",
      category: "exit",
      type: "stop",
      side: "sell",
      reduceOnly: true,
      stopPrice: 95,
      fromEntry: "Long",
      closeFraction: 1,
      qty: 0.95,
      placedAt: 4_500_000,
    });
    expect(position.direction).toBe("long");
  });

  it("keeps trades and metrics from the engine and drops internal plot buffers", () => {
    const result = run();
    expect(result.trades.map((trade) => trade.tradeId)).toEqual(["t0", "t1"]);
    expect(result.metrics).toMatchObject({
      netProfit: 3,
      netProfitPct: 0.3,
      closedTrades: 2,
      winRate: 50,
    });
    expect(Object.keys(result.plots ?? {})).toEqual(["EMA"]);
    expect(result.plots?.EMA?.data[1]?.value).toBeNull();
    expect(result.plots?.EMA?.kind).toBe("line");
  });

  it("omits fills when asked", () => {
    const result = normalizeStrategyRun(
      { ctx: ledger(), candles, symbol: "X", timeframe: "15" },
      { includeFills: false }
    );
    expect(result.fills).toBeNull();
    expect(result.actions).toHaveLength(3);
  });
});
