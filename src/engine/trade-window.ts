// SPDX-License-Identifier: AGPL-3.0-only
// Host-level trading window, like TradingView's Strategy Tester date range:
// every bar still runs (indicators warm up on full history), but orders that
// would OPEN exposure (strategy.entry / strategy.order) are dropped before
// `tradeFromMs`. The Pine source is not modified.
//
// PineTS builds the per-run Context, including `ctx.pine.strategy`, in the
// private `PineTS.prototype._initializeContext`. We wrap it once. This relies on
// a private method: `pinets` is pinned to an exact version and
// `assertTradeWindowSupported()` runs at worker start.
//
// One job runs per worker thread at a time, so a module-level window is safe.

import { PineTS } from "pinets";

const GATED_METHODS = ["entry", "order"] as const;

type StrategyNamespace = Record<string, unknown> & { __tradeWindowGated?: boolean };
type RunContext = {
  idx: number;
  marketData?: Array<{ openTime?: number; time?: number }>;
  pine?: { strategy?: StrategyNamespace };
};
type PineTSPrototype = { _initializeContext?: (...args: unknown[]) => unknown };

let activeTradeFrom: number | null = null;
let installed = false;

function prototypeOf(): PineTSPrototype {
  return PineTS.prototype as unknown as PineTSPrototype;
}

export function assertTradeWindowSupported(): void {
  if (typeof prototypeOf()._initializeContext !== "function") {
    throw new Error("pinets internals changed: PineTS.prototype._initializeContext is missing");
  }
}

function findContext(values: unknown[]): RunContext | null {
  for (const value of values) {
    if (!value || typeof value !== "object") continue;
    const candidate = value as RunContext;
    if (candidate.pine?.strategy && "idx" in candidate) return candidate;
  }
  return null;
}

function gate(ctx: RunContext, tradeFrom: number): void {
  const namespace = ctx.pine?.strategy;
  if (!namespace || namespace.__tradeWindowGated) return;
  for (const name of GATED_METHODS) {
    const original = namespace[name];
    if (typeof original !== "function") continue;
    namespace[name] = function gated(this: unknown, ...args: unknown[]) {
      const bar = ctx.marketData?.[ctx.idx];
      const barTime = bar?.openTime ?? bar?.time;
      if (barTime !== undefined && barTime < tradeFrom) return undefined;
      return (original as (...a: unknown[]) => unknown).apply(this, args);
    };
  }
  namespace.__tradeWindowGated = true;
}

function install(): void {
  if (installed) return;
  assertTradeWindowSupported();
  const proto = prototypeOf();
  const original = proto._initializeContext as (...args: unknown[]) => unknown;
  proto._initializeContext = function wrapped(this: unknown, ...args: unknown[]) {
    const result = original.apply(this, args);
    const tradeFrom = activeTradeFrom;
    if (tradeFrom === null) return result;
    const ctx = findContext([result, ...args]);
    if (!ctx) throw new Error("trade window: PineTS context not found (pinets internals changed?)");
    gate(ctx, tradeFrom);
    return result;
  };
  installed = true;
}

/** Run `fn` with position-opening orders dropped before `tradeFromMs` (null = no window). */
export async function withTradeWindow<T>(
  tradeFromMs: number | null,
  fn: () => Promise<T>
): Promise<T> {
  install();
  activeTradeFrom = tradeFromMs;
  try {
    return await fn();
  } finally {
    activeTradeFrom = null;
  }
}
