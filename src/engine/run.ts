// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from "node:crypto";
import type { BacktestResult, RunAction, RunRequest, RunResult } from "../protocol.ts";
import { type BacktestDeps, runBacktest } from "./backtest.ts";
import { EngineError } from "./errors.ts";
import { runIdentity, validateRunWindow } from "./run-identity.ts";
import { timeframeMs } from "./timeframes.ts";
import { ENGINE } from "./version.ts";

// Cursor filtering is done after shared computation, never in the cache key.
export function sinceCursor(result: RunResult, cursor: number): RunResult {
  if (!result.ready) return { ...result, cursor };
  return {
    ...result,
    newActions: result.newActions.filter((action) => action.candleClose > cursor),
  };
}

export async function runPine(request: RunRequest, deps: BacktestDeps = {}): Promise<RunResult> {
  const step = timeframeMs(request.timeframe);
  validateRunWindow(request, deps.now?.() ?? Date.now());
  const identity = runIdentity(request);
  let result: BacktestResult;
  try {
    result = await runBacktest(
      { ...request, to: request.until, include: { fills: false, plots: false } },
      { ...deps, requireCompleteHistory: true }
    );
  } catch (error) {
    if (error instanceof EngineError && error.code === "candle_not_ready")
      return {
        ok: true,
        ready: false,
        identity,
        until: request.until,
        cursor: request.cursor,
        newActions: [],
        openOrders: [],
        position: null,
        checks: null,
        engine: ENGINE,
      };
    throw error;
  }
  const actions: RunAction[] = result.actions.map((action) => ({
    actionId: `${identity}:fill:${createHash("sha256").update(JSON.stringify(action.fillIds)).digest("hex")}`,
    kind: "fill",
    candleClose: action.barTime + step,
    action: action.action,
    price: action.price,
    targetExposure: action.targetExposure,
    detail: action,
  }));
  for (const order of result.openOrders) {
    let action = result.position.direction;
    if (!order.reduceOnly) action = order.side === "buy" ? "long" : "short";
    if (order.reduceOnly && order.type === "market" && (order.closeFraction ?? 1) >= 1)
      action = "flat";
    actions.push({
      actionId: `${identity}:order:${order.placedAt}:${order.category}:${order.orderId}:${order.side}`,
      kind: "order",
      candleClose: order.placedAt + step,
      action,
      price: order.limitPrice ?? order.stopPrice,
      referencePrice:
        order.limitPrice ??
        order.stopPrice ??
        (result.lastBar && order.placedAt === result.lastBar.openTime
          ? result.lastBar.close
          : null),
      targetExposure: null,
      detail: order,
    });
  }
  return sinceCursor(
    {
      ok: true,
      ready: true,
      identity,
      until: request.until,
      cursor: request.until,
      newActions: actions
        .filter(
          (action) => action.candleClose > request.tradeFrom && action.candleClose <= request.until
        )
        .sort((a, b) => a.candleClose - b.candleClose || a.actionId.localeCompare(b.actionId)),
      openOrders: result.openOrders,
      position: result.position,
      checks: result.checks,
      engine: ENGINE,
    },
    request.cursor
  );
}
