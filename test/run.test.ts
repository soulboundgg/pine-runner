// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from "vitest";
import { SyntheticProvider } from "../src/engine/providers/synthetic.ts";
import { runPine } from "../src/engine/run.ts";
import { runIdentity } from "../src/engine/run-identity.ts";
import { parseRunRequest, type RunRequest, type RunResult } from "../src/protocol.ts";
import { RunCache } from "../src/run-cache.ts";

const STEP = 3_600_000;
const FROM = Date.UTC(2025, 0, 1);
const request: RunRequest = {
  source:
    '//@version=5\nstrategy("Live test", initial_capital=1000)\nif bar_index == 10\n    strategy.entry("L", strategy.long, qty=1)',
  venue: "lighter",
  symbol: "BTC",
  timeframe: "60",
  from: FROM,
  tradeFrom: FROM + 10 * STEP,
  until: FROM + 11 * STEP,
  cursor: FROM + 10 * STEP,
  engineVersion: "test",
};
const deps = {
  now: () => FROM + 100 * STEP,
  providerFactory: (_venue: unknown, window: ConstructorParameters<typeof SyntheticProvider>[0]) =>
    new SyntheticProvider(window),
};

describe("candle-close runs", () => {
  it("requires a fixed trading window, engine version and aligned cursor", async () => {
    expect(() => parseRunRequest({ ...request, cursor: undefined })).toThrow("required");
    await expect(runPine({ ...request, cursor: request.until + STEP }, deps)).rejects.toThrow(
      "window/cursor"
    );
    await expect(runPine({ ...request, from: FROM + 1 }, deps)).rejects.toThrow("window/cursor");
    await expect(runPine({ ...request, engineVersion: "new-engine" }, deps)).rejects.toThrow(
      "revalidation"
    );
  });
  it("exposes a market order immediately on its placement candle, before its simulated fill", async () => {
    const result = await runPine(request, deps);
    expect(result.ready).toBe(true);
    expect(result.position?.size).toBe(0);
    expect(result.newActions).toEqual([
      expect.objectContaining({ kind: "order", candleClose: request.until, action: "long" }),
    ]);
    expect(result.openOrders).toEqual([expect.objectContaining({ orderId: "L", type: "market" })]);
    const retry = await runPine(request, deps);
    expect(retry.newActions).toEqual(result.newActions);
    const consumed = await runPine({ ...request, cursor: request.until }, deps);
    expect(consumed.newActions).toEqual([]);
    const next = await runPine(
      { ...request, until: request.until + STEP, cursor: request.until },
      deps
    );
    expect(next.newActions).toEqual([
      expect.objectContaining({ kind: "fill", candleClose: request.until + STEP }),
    ]);
    expect(next.identity).toBe(result.identity);
  });
  it("anchors a market order signal at its placement candle's close", async () => {
    const result = await runPine(request, deps);
    const order = result.newActions[0];
    expect(order?.price).toBeNull();
    const bars = await new SyntheticProvider({
      chartTimeframe: "60",
      chartFrom: FROM,
      higherTimeframeFrom: FROM,
      until: request.until,
    }).getMarketData("LIGHTER:BTC", "60");
    expect(order?.referencePrice).toBe(bars.at(-1)?.close);
  });
  it("does not emit signals or advance the cursor if the latest candle is late", async () => {
    class LateProvider extends SyntheticProvider {
      override async getMarketData(ticker: string, timeframe: string) {
        return (await super.getMarketData(ticker, timeframe)).slice(0, -1);
      }
    }
    const result = await runPine(request, {
      ...deps,
      providerFactory: (_venue, window) => new LateProvider(window),
    });
    expect(result).toMatchObject({
      ready: false,
      cursor: request.cursor,
      newActions: [],
      position: null,
    });
  });
  it("fails closed if history contains gaps instead of accepting a shifted replay", async () => {
    class GapProvider extends SyntheticProvider {
      override async getMarketData(ticker: string, timeframe: string) {
        return (await super.getMarketData(ticker, timeframe)).filter((_bar, i) => i !== 3);
      }
    }
    await expect(
      runPine(request, { ...deps, providerFactory: (_venue, window) => new GapProvider(window) })
    ).rejects.toThrow("history is incomplete");
  });
  it("also fails closed when a request.security timeframe has a late candle", async () => {
    class LateHigherTimeframe extends SyntheticProvider {
      protected override async fetchBars(
        symbol: string,
        timeframe: string,
        from: number,
        to: number
      ) {
        const bars = await super.fetchBars(symbol, timeframe, from, to);
        return timeframe === "240" ? bars.slice(0, -1) : bars;
      }
    }
    const source =
      '//@version=5\nstrategy("HTF")\nx=request.security(syminfo.tickerid,"240",close)\nif close > x\n    strategy.entry("L",strategy.long)';
    const outcome = await runPine(
      { ...request, source },
      { ...deps, providerFactory: (_venue, window) => new LateHigherTimeframe(window) }
    ).catch((error) => error);
    expect(outcome.ready === false || outcome instanceof Error).toBe(true);
    expect(outcome.newActions ?? []).toEqual([]);
  });
  it("shares an identity across cursors and input ordering but never across history anchors", () => {
    expect(runIdentity({ ...request, inputs: { B: 2, A: 1 } })).toBe(
      runIdentity({ ...request, inputs: { A: 1, B: 2 }, cursor: request.until })
    );
    expect(runIdentity({ ...request, from: request.from - STEP })).not.toBe(runIdentity(request));
    expect(runIdentity({ ...request, tradeFrom: request.tradeFrom - STEP })).not.toBe(
      runIdentity(request)
    );
  });
  it("keys identity on cost overrides without changing runs that send none", () => {
    const { costs: _none, ...withoutCosts } = request;
    expect(runIdentity({ ...withoutCosts, costs: undefined })).toBe(runIdentity(withoutCosts));
    const charged = { ...withoutCosts, costs: { commissionPct: 0.035, slippagePct: 0.05 } };
    expect(runIdentity(charged)).not.toBe(runIdentity(withoutCosts));
  });
});

describe("shared candle computation cache", () => {
  const result: RunResult = {
    ok: true,
    ready: true,
    identity: runIdentity(request),
    until: request.until,
    cursor: request.until,
    newActions: [
      {
        actionId: "example",
        kind: "order",
        candleClose: request.until,
        action: "long",
        price: null,
        targetExposure: null,
        detail: {} as never,
      },
    ],
    openOrders: [],
    position: { size: 0, avgPrice: null, exposure: 0, direction: "flat" },
    checks: { positionMatchesEngine: true, exitsOnlyReduce: true },
    engine: { name: "pinets", version: "test" },
  };
  it("computes once for concurrent agents and filters separately by each cursor", async () => {
    const cache = new RunCache();
    const compute = vi.fn(async (_request: RunRequest) => result);
    const [a, b] = await Promise.all([
      cache.run(request, compute),
      cache.run({ ...request, cursor: request.until }, compute),
    ]);
    expect(compute).toHaveBeenCalledTimes(1);
    expect(compute.mock.calls[0]?.[0].cursor).toBe(request.tradeFrom);
    expect(a.newActions).toHaveLength(1);
    expect(b.newActions).toHaveLength(0);
  });
  it("does not cache missing candles or errors", async () => {
    const cache = new RunCache();
    const compute = vi
      .fn()
      .mockResolvedValueOnce({ ...result, ready: false, newActions: [], cursor: request.cursor })
      .mockRejectedValueOnce(new Error("venue down"))
      .mockResolvedValueOnce(result);
    expect((await cache.run(request, compute)).ready).toBe(false);
    await expect(cache.run(request, compute)).rejects.toThrow("venue down");
    expect((await cache.run(request, compute)).ready).toBe(true);
    expect(compute).toHaveBeenCalledTimes(3);
  });
  it("validates cursor/window even on a cache hit", async () => {
    const cache = new RunCache();
    await cache.run(request, async () => result);
    await expect(
      cache.run({ ...request, cursor: request.until + STEP }, async () => result)
    ).rejects.toThrow("window/cursor");
  });
  it("evicts completed work rather than starving later candles when the cache fills", async () => {
    const cache = new RunCache(1);
    const compute = vi.fn(async (_request: RunRequest) => result);
    await cache.run(request, compute);
    await cache.run({ ...request, until: request.until + STEP }, compute);
    expect(compute).toHaveBeenCalledTimes(2);
  });
});
