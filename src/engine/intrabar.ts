// SPDX-License-Identifier: AGPL-3.0-only
// Replays candles whose fill order is ambiguous on finer candles, by feeding them to
// the broker path PineTS uses for `calc_on_order_fills`. The script still runs once
// per chart candle. This patches private methods, so `pinets` stays pinned.
import { PineTS } from "pinets";
import type { EngineOrder, EngineTrade } from "./normalize.ts";
import type { Bar } from "./providers/base.ts";
import { timeframeMs } from "./timeframes.ts";
import { within } from "./within.ts";

export type IntrabarStats = {
  timeframe: string;
  ambiguous: number;
  resolved: number;
};

export type IntrabarOptions = {
  chartTimeframe: string;
  timeframe: string | null;
  load: (timeframe: string, atMs: number) => Promise<Bar[]>;
  maxBlocks: number;
  budgetMs: number;
};

type Prices = { open: number; high: number; low: number; close: number };
type SeriesData = { data: number[] };
type PendingOrder = EngineOrder & {
  type?: string;
  profit?: number;
  loss?: number;
  _trailByTrade?: Record<string, { armed: boolean; peak: number }>;
};
type PathSegment = { offset: number; scale: number };
type RunContext = {
  idx: number;
  data: Record<"open" | "high" | "low" | "close" | "openTime", SeriesData>;
  pine?: { syminfo?: { mintick?: number } };
  strategy?: {
    config?: Record<string, unknown>;
    pending_orders?: PendingOrder[];
    opentrades?: EngineTrade[];
  };
  _exc?: { bar: number; path: number[] };
  _excSeg?: PathSegment;
};
type ScriptFn = (context: RunContext) => Promise<unknown>;
type PineTSPrototype = {
  _snapBarForBroker?: (context: RunContext) => unknown;
  _processBarWithOrderFills?: (
    context: RunContext,
    script: ScriptFn,
    rawBar: Prices | null
  ) => Promise<void>;
};

class IntrabarRun {
  readonly stats: IntrabarStats;
  private readonly step: number;
  private readonly fineStep: number;
  private readonly fineBars = new Map<number, Bar>();
  private readonly missing = new Set<number>();
  private blocksLoaded = 0;
  private loadMs = 0;
  private lastIdx = -1;

  constructor(
    private readonly timeframe: string,
    private readonly options: IntrabarOptions
  ) {
    this.step = timeframeMs(options.chartTimeframe);
    this.fineStep = timeframeMs(timeframe);
    this.stats = { timeframe, ambiguous: 0, resolved: 0 };
  }

  isAmbiguousBar(context: RunContext): boolean {
    if (context.idx === this.lastIdx) return false;
    this.lastIdx = context.idx;
    if (!fillOrderIsAmbiguous(context)) return false;
    this.stats.ambiguous += 1;
    return true;
  }

  async barsWithin(openTime: number, chart: Prices, tick: number): Promise<Bar[] | null> {
    const known = this.collect(openTime, chart, tick);
    if (known || this.missing.has(openTime)) return known;
    const { maxBlocks, budgetMs } = this.options;
    if (this.blocksLoaded >= maxBlocks || this.loadMs >= budgetMs) return null;
    const started = Date.now();
    this.blocksLoaded += 1;
    const loaded = await this.loadInTime(openTime, budgetMs - this.loadMs);
    this.loadMs += Date.now() - started;
    for (const bar of loaded ?? []) this.fineBars.set(bar.openTime, bar);
    const bars = this.collect(openTime, chart, tick);
    if (!bars) this.missing.add(openTime);
    return bars;
  }

  // Venues publish no candle for a minute without trades, so gaps are normal: the
  // candles are complete when they reach the chart candle's own high and low.
  private collect(openTime: number, chart: Prices, tick: number): Bar[] | null {
    const bars: Bar[] = [];
    for (let time = openTime; time < openTime + this.step; time += this.fineStep) {
      const bar = this.fineBars.get(time);
      if (bar) bars.push(bar);
    }
    if (!bars.length) return null;
    const high = Math.max(...bars.map((bar) => bar.high));
    const low = Math.min(...bars.map((bar) => bar.low));
    const complete = Math.abs(high - chart.high) <= tick && Math.abs(low - chart.low) <= tick;
    return complete ? bars : null;
  }

  private async loadInTime(openTime: number, ms: number): Promise<Bar[] | null> {
    try {
      return await within(this.options.load(this.timeframe, openTime), ms);
    } catch {
      return null;
    }
  }
}

const last = (series: SeriesData): number => series.data.at(-1) as number;

function fillOrderIsAmbiguous(context: RunContext): boolean {
  const orders = context.strategy?.pending_orders;
  if (!orders?.length) return false;
  const open = last(context.data.open);
  const high = last(context.data.high);
  const low = last(context.data.low);
  if (high <= low) return false;
  const tick = context.pine?.syminfo?.mintick || 0.01;
  const waiting = orders.filter((order) => order.status === "pending" && order.bar < context.idx);

  let above = 0;
  let below = 0;
  const count = (level: number | undefined): boolean => {
    if (level === undefined || !(level >= low && level <= high)) return false;
    if (level > open) above += 1;
    else below += 1;
    return true;
  };

  const held = (context.strategy?.opentrades ?? []).map((trade) => ({
    entryId: trade.entry_id,
    tradeId: trade.id as string | null,
    price: trade.entry_price,
    dir: Math.sign(trade.size),
    priced: false,
  }));
  const filling: typeof held = [];
  for (const order of waiting) {
    if ((order.category ?? "entry") === "exit") continue;
    const level = order.limit ?? order.stop;
    const priced = level !== undefined;
    if (priced && !count(level)) continue;
    filling.push({
      entryId: order.id,
      tradeId: null,
      price: level ?? open,
      dir: Math.sign(order.direction),
      priced,
    });
  }

  for (const order of waiting) {
    if ((order.category ?? "entry") !== "exit") continue;
    for (const target of [...held, ...filling]) {
      if (order.from_entry && order.from_entry !== target.entryId) continue;
      const ticks = (distance: number | undefined, sign: number) =>
        distance === undefined ? undefined : target.price + sign * target.dir * distance * tick;
      const levels = [order.limit, order.stop, ticks(order.profit, 1), ticks(order.loss, -1)];
      const reached = levels.map(count).some(Boolean);
      if (reached && target.priced) return true;
      if (trailCanFire(order, target, { high, low, tick })) return true;
    }
  }
  return above > 0 && below > 0;
}

function trailCanFire(
  order: PendingOrder,
  target: { tradeId: string | null; price: number; dir: number },
  { high, low, tick }: { high: number; low: number; tick: number }
): boolean {
  if (order.trail_offset === undefined) return false;
  if (order.trail_price === undefined && order.trail_points === undefined) return false;
  const offset = order.trail_offset * tick;
  const best = target.dir > 0 ? high : low;
  const worst = target.dir > 0 ? low : high;
  const state = target.tradeId ? order._trailByTrade?.[target.tradeId] : undefined;
  if (state?.armed) {
    const peak = target.dir > 0 ? Math.max(state.peak, high) : Math.min(state.peak, low);
    return target.dir * (peak - worst) >= offset;
  }
  const arms = [
    order.trail_price,
    order.trail_points === undefined
      ? undefined
      : target.price + target.dir * order.trail_points * tick,
  ].filter((level): level is number => level !== undefined);
  return arms.some((arm) => target.dir * (best - arm) >= 0) && high - low >= offset;
}

let active: IntrabarRun | null = null;
let installed = false;
const armedConfigs = new WeakMap<object, IntrabarRun>();

function prototypeOf(): PineTSPrototype {
  return PineTS.prototype as unknown as PineTSPrototype;
}

export function assertIntrabarSupported(): void {
  for (const name of ["_snapBarForBroker", "_processBarWithOrderFills"] as const) {
    if (typeof prototypeOf()[name] !== "function") {
      throw new Error(`pinets internals changed: PineTS.prototype.${name} is missing`);
    }
  }
}

function arm(context: RunContext, run: IntrabarRun): void {
  const config = context.strategy?.config;
  if (!config || armedConfigs.get(config) === run) return;
  if (config.calc_on_order_fills) return;
  Object.defineProperty(config, "calc_on_order_fills", {
    configurable: true,
    enumerable: true,
    get: () => run.isAmbiguousBar(context),
  });
  armedConfigs.set(config, run);
}

function chartBar({ data }: RunContext): Prices {
  return {
    open: last(data.open),
    high: last(data.high),
    low: last(data.low),
    close: last(data.close),
  };
}

function setBar(context: RunContext, bar: Prices): void {
  for (const key of ["open", "high", "low", "close"] as const) {
    const { data } = context.data[key];
    data[data.length - 1] = bar[key];
  }
}

// PineTS puts fills on a 0..3 scale (open, first extreme, second extreme, close) to
// work out drawdown. This maps the finer candles onto it in their real order.
function realPath(bar: Prices, bars: readonly Prices[]) {
  const highAt = bars.findIndex((fine) => fine.high >= bar.high);
  const lowAt = bars.findIndex((fine) => fine.low <= bar.low);
  const sameBar = highAt === lowAt;
  const fine = bars[highAt];
  const highFirst = sameBar
    ? !fine || Math.abs(fine.high - fine.open) <= Math.abs(fine.open - fine.low)
    : highAt < lowAt;
  const first = Math.min(highAt, lowAt) + (sameBar ? 1 / 3 : 1 / 2);
  const second = Math.max(highAt, lowAt) + (sameBar ? 2 / 3 : 1 / 2);
  const knots = [0, first, second, bars.length];
  return {
    path: highFirst
      ? [bar.open, bar.high, bar.low, bar.close]
      : [bar.open, bar.low, bar.high, bar.close],
    at(progress: number): number {
      for (let i = 1; i < knots.length; i += 1) {
        const from = knots[i - 1] as number;
        const to = knots[i] as number;
        if (progress <= to) return i - 1 + (to > from ? (progress - from) / (to - from) : 0);
      }
      return 3;
    },
  };
}

async function processOnFinerBars(
  context: RunContext,
  bars: Bar[],
  processBar: () => Promise<void>
): Promise<void> {
  const bar = chartBar(context);
  const tick = context.pine?.syminfo?.mintick || 0;
  const onGrid = (price: number) => {
    const snapped = tick > 0 ? Number((Math.round(price / tick) * tick).toPrecision(12)) : price;
    return Math.min(bar.high, Math.max(bar.low, snapped));
  };
  // PineTS fills an order jumped between two candles at its own gap price, so join
  // the pieces: they decide only the order of fills.
  const fine: Prices[] = [];
  for (const [i, source] of bars.entries()) {
    const open = fine.at(-1)?.close ?? bar.open;
    const close = i === bars.length - 1 ? bar.close : onGrid(source.close);
    const high = Math.max(open, close, onGrid(source.high));
    const low = Math.min(open, close, onGrid(source.low));
    fine.push({ open, high, low, close });
  }

  const { path, at } = realPath(bar, fine);
  if (context._exc?.bar === context.idx) context._exc.path = path;
  let index = 0;
  let segment: PathSegment | undefined;
  Object.defineProperty(context, "_excSeg", {
    configurable: true,
    enumerable: true,
    get: () => segment,
    set: (value: PathSegment | undefined) => {
      if (!value) {
        segment = undefined;
        return;
      }
      const start = at(index + value.offset / 3);
      const end = at(index + (value.offset + 3 * value.scale) / 3);
      // PineTS reads scale 0 as the candle's open.
      const scale = Math.max((end - start) / 3, index > 0 ? 1e-12 : 0);
      segment = { offset: start, scale };
    },
  });
  try {
    for (const piece of fine) {
      setBar(context, piece);
      await processBar();
      index += 1;
    }
  } finally {
    Object.defineProperty(context, "_excSeg", {
      configurable: true,
      enumerable: true,
      writable: true,
      value: undefined,
    });
    setBar(context, bar);
  }
}

// The main loop already runs the script once per candle.
const skipScript: ScriptFn = async () => undefined;

function install(): void {
  if (installed) return;
  assertIntrabarSupported();
  const proto = prototypeOf();
  const snapBar = proto._snapBarForBroker as NonNullable<PineTSPrototype["_snapBarForBroker"]>;
  const processBar = proto._processBarWithOrderFills as NonNullable<
    PineTSPrototype["_processBarWithOrderFills"]
  >;
  proto._snapBarForBroker = function wrapped(this: unknown, context: RunContext) {
    if (active) arm(context, active);
    return snapBar.call(this, context);
  };
  proto._processBarWithOrderFills = async function wrapped(
    this: unknown,
    context: RunContext,
    script: ScriptFn,
    rawBar: Prices | null
  ) {
    const run = context.strategy?.config ? armedConfigs.get(context.strategy.config) : undefined;
    if (!run || run !== active) return processBar.call(this, context, script, rawBar);
    const tick = context.pine?.syminfo?.mintick ?? 0;
    const bars = await run.barsWithin(last(context.data.openTime), chartBar(context), tick);
    if (!bars) return processBar.call(this, context, skipScript, rawBar);
    run.stats.resolved += 1;
    await processOnFinerBars(context, bars, () =>
      processBar.call(this, context, skipScript, rawBar)
    );
  };
  installed = true;
}

export async function withIntrabarFills<T>(
  options: IntrabarOptions | null,
  fn: () => Promise<T>
): Promise<{ value: T; stats: IntrabarStats | null }> {
  if (!options?.timeframe) return { value: await fn(), stats: null };
  install();
  const run = new IntrabarRun(options.timeframe, options);
  active = run;
  try {
    return { value: await fn(), stats: run.stats };
  } finally {
    active = null;
  }
}
