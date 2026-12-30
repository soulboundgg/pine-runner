// SPDX-License-Identifier: AGPL-3.0-only
// Normalize a PineTS strategy run into one fixed shape, whatever the script.
//
// Scripts differ in variable names, plot titles, order ids and exit styles, but the
// PineTS strategy engine always leaves the same ledger behind: `closedtrades` and
// `opentrades` rows with entry/exit id, bar index, time, price and signed size, plus
// `pending_orders`. Everything below is derived from that ledger and the candles.
// No script variable is read and no signal is re-interpreted.
//
// Ported from poc/pinets-spike/normalize.mjs, which was checked trade-for-trade
// against TradingView (see that folder's README).

import type {
  Direction,
  Fill,
  NormalizedRun,
  OpenOrder,
  OpenTrade,
  OrderType,
  PlotKind,
  PlotPoint,
  PlotSeries,
  PriceKind,
  Transition,
} from "../protocol.ts";

const EPS = 1e-12;
const FLAT_TOLERANCE = 1e-9;

// ── PineTS ledger shapes (only the fields we read) ─────────────────────────────

export type EngineTrade = {
  id: string;
  entry_id: string;
  entry_price: number;
  entry_bar_index: number;
  entry_time: number;
  entry_comment?: string;
  exit_id?: string;
  exit_price?: number;
  exit_bar_index?: number;
  exit_time?: number;
  exit_comment?: string;
  size: number;
  profit?: number;
  commission?: number;
  max_drawdown?: number;
  status: "open" | "closed";
};

export type EngineOrder = {
  id: string;
  direction: number;
  qty: number;
  bar: number;
  time: number;
  status: "pending" | "filled" | "cancelled";
  category?: "entry" | "exit";
  limit?: number;
  stop?: number;
  oca_name?: string;
  comment?: string;
  from_entry?: string;
  qty_percent?: number;
  trail_price?: number;
  trail_offset?: number;
  trail_points?: number;
  _placedDir?: number;
};

export type EngineStrategy = {
  config?: Record<string, unknown>;
  closedtrades?: EngineTrade[];
  opentrades?: EngineTrade[];
  pending_orders?: EngineOrder[];
  position_size?: number;
  position_avg_price?: number;
  initial_capital?: number;
  netprofit?: number;
  grossprofit?: number;
  grossloss?: number;
  max_drawdown?: number;
  max_drawdown_percent_value?: number;
  wintrades?: number;
  sharpe_ratio?: number;
  sortino_ratio?: number;
  buy_and_hold_per_gain?: number;
};

export type EngineCandle = { openTime: number; open: number; close: number };

export type EngineContext = {
  strategy?: EngineStrategy;
  plots?: Record<string, EnginePlot>;
  indicator?: { overlay?: unknown };
};

type EnginePlot = {
  title?: string;
  plot1?: string;
  plot2?: string;
  options?: Record<string, unknown>;
  data?: Array<{ time: number; value: unknown; options?: Record<string, unknown> }>;
};

// ── Helpers ───────────────────────────────────────────────────────────────────

const isNum = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

function sign(value: number): -1 | 0 | 1 {
  if (value > EPS) return 1;
  if (value < -EPS) return -1;
  return 0;
}

/** long / short / flat: the vocabulary of strategy_agent_signals.action */
function directionOf(size: number): Direction {
  const s = sign(size);
  if (s > 0) return "long";
  if (s < 0) return "short";
  return "flat";
}

function transitionOf(before: number, after: number): Transition {
  const b = sign(before);
  const a = sign(after);
  if (b === 0 && a !== 0) return "open";
  if (b !== 0 && a === 0) return "close";
  if (b !== 0 && a !== 0 && b !== a) return "reverse";
  if (Math.abs(after) > Math.abs(before)) return "increase";
  return "reduce";
}

/**
 * How the engine priced a fill on its bar:
 *  - "open":     market order from the previous bar's close, filled at this bar's open
 *  - "close":    process_orders_on_close, filled at this bar's close
 *  - "intrabar": limit/stop (strategy.exit TP/SL, limit entries), filled inside the bar
 */
function classifyPrice(candle: EngineCandle | undefined, price: number): PriceKind {
  if (!candle) return "intrabar";
  const tolerance = Math.max(Math.abs(candle.open) * 1e-9, EPS);
  if (Math.abs(price - candle.open) <= tolerance) return "open";
  if (Math.abs(price - candle.close) <= tolerance) return "close";
  return "intrabar";
}

const PRICE_RANK: Record<PriceKind, number> = { open: 0, intrabar: 1, close: 2 };

type RankedTrade = EngineTrade & { key: string; rank: number };

/**
 * PineTS trade ids are NOT unique: an open trade reuses the id of the last closed
 * one ("trade_79" twice). So each trade gets its own key, ranked by entry bar
 * (closed rows first, then open rows, original order inside each).
 */
function rankTrades(closed: EngineTrade[], open: EngineTrade[]): RankedTrade[] {
  const rows = [
    ...closed.map((trade, index) => ({ trade, group: 0, index })),
    ...open.map((trade, index) => ({ trade, group: 1, index })),
  ].sort(
    (a, b) =>
      a.trade.entry_bar_index - b.trade.entry_bar_index || a.group - b.group || a.index - b.index
  );
  return rows.map(({ trade }, rank) => ({ ...trade, key: `t${rank}`, rank }));
}

type Leg = {
  kind: "entry" | "exit";
  orderId: string;
  comment: string | null;
  barIndex: number;
  time: number;
  side: "buy" | "sell";
  qty: number;
  price: number;
  tradeKeys: string[];
};

/**
 * Turn trade rows into fill legs. A trade split by a partial exit, or several
 * pyramided lots, share one entry order; legs of the same order on the same bar
 * are merged so each real order appears once.
 */
function collectLegs(trades: RankedTrade[]): Leg[] {
  const byKey = new Map<string, Leg>();
  const add = (key: string, leg: Omit<Leg, "tradeKeys">, tradeKey: string) => {
    const previous = byKey.get(key);
    if (!previous) {
      byKey.set(key, { ...leg, tradeKeys: [tradeKey] });
      return;
    }
    const qty = previous.qty + leg.qty;
    previous.price = (previous.price * previous.qty + leg.price * leg.qty) / qty;
    previous.qty = qty;
    previous.tradeKeys.push(tradeKey);
  };

  for (const trade of trades) {
    const qty = Math.abs(trade.size);
    const entrySide = trade.size > 0 ? "buy" : "sell";
    add(
      `entry|${trade.entry_id}|${trade.entry_bar_index}|${entrySide}`,
      {
        kind: "entry",
        orderId: trade.entry_id,
        comment: trade.entry_comment ?? null,
        barIndex: trade.entry_bar_index,
        time: trade.entry_time,
        side: entrySide,
        qty,
        price: trade.entry_price,
      },
      trade.key
    );
    if (trade.status !== "closed") continue;
    const exitSide = trade.size > 0 ? "sell" : "buy";
    add(
      `exit|${trade.exit_id}|${trade.exit_bar_index}|${exitSide}`,
      {
        kind: "exit",
        orderId: trade.exit_id ?? "",
        comment: trade.exit_comment ?? null,
        barIndex: trade.exit_bar_index ?? trade.entry_bar_index,
        time: trade.exit_time ?? trade.entry_time,
        side: exitSide,
        qty,
        price: trade.exit_price ?? trade.entry_price,
      },
      trade.key
    );
  }
  return [...byKey.values()];
}

/**
 * Within one bar and one price point, entry(T) sorts at rank(T) and exit(T) at
 * rank(T) + 0.5, which gives the real order exit(old) → entry(new) → exit(new),
 * e.g. a reversal whose fresh position is closed on the same open by a stale TP.
 *
 * An exit never sorts before the entry of a trade it closes, whatever the prices
 * suggest: with slippage a market entry fills off the open ("intrabar"), while a
 * TP already satisfied at the open still fills at the open exactly.
 */
function sortLegs(legs: Leg[], candles: EngineCandle[], rankByKey: Map<string, number>): Leg[] {
  const priceRank = (leg: Leg) => PRICE_RANK[classifyPrice(candles[leg.barIndex], leg.price)];
  const entryOf = new Map<string, Leg>();
  for (const leg of legs) {
    if (leg.kind === "entry") for (const key of leg.tradeKeys) entryOf.set(key, leg);
  }
  const rankOf = (key: string) => rankByKey.get(key) ?? Number.POSITIVE_INFINITY;
  const sortKey = (leg: Leg) => {
    let price = priceRank(leg);
    let rank = Math.min(...leg.tradeKeys.map(rankOf));
    if (leg.kind === "entry") return { bar: leg.barIndex, price, seq: rank };
    for (const key of leg.tradeKeys) {
      const entry = entryOf.get(key);
      if (!entry || entry.barIndex !== leg.barIndex) continue;
      price = Math.max(price, priceRank(entry));
      rank = Math.max(rank, rankOf(key));
    }
    return { bar: leg.barIndex, price, seq: rank + 0.5 };
  };
  return legs
    .map((leg) => ({ leg, key: sortKey(leg) }))
    .sort((a, b) => a.key.bar - b.key.bar || a.key.price - b.key.price || a.key.seq - b.key.seq)
    .map(({ leg }) => leg);
}

/**
 * Realized equity just before a bar's fills: initial capital plus the profit of
 * every trade closed on an earlier bar. Sizes are expressed against it, which is
 * what makes the output portable to any account size.
 */
function realizedEquity(
  initialCapital: number,
  closed: EngineTrade[]
): (barIndex: number) => number {
  const exits = closed
    .map((trade) => ({ bar: trade.exit_bar_index ?? 0, profit: trade.profit ?? 0 }))
    .sort((a, b) => a.bar - b.bar);
  const cumulative: number[] = [];
  let running = 0;
  for (const exit of exits) {
    running += exit.profit;
    cumulative.push(running);
  }
  return (barIndex) => {
    let lo = 0;
    let hi = exits.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((exits[mid] as { bar: number }).bar < barIndex) lo = mid + 1;
      else hi = mid;
    }
    return initialCapital + (lo === 0 ? 0 : (cumulative[lo - 1] as number));
  };
}

function orderTypeOf(order: EngineOrder): OrderType {
  const trailing =
    isNum(order.trail_offset) || isNum(order.trail_points) || isNum(order.trail_price);
  if (trailing) return "trailing_stop";
  if (isNum(order.stop) && isNum(order.limit)) return "stop_limit";
  if (isNum(order.stop)) return "stop";
  if (isNum(order.limit)) return "limit";
  return "market";
}

function exitCloseFraction(order: EngineOrder, position: number): number {
  if (isNum(order.qty_percent)) return order.qty_percent / 100;
  if (order.qty > 0 && position !== 0) return Math.min(1, order.qty / Math.abs(position));
  return 1;
}

/**
 * An order the script has working right now: what a live executor mirrors on a venue.
 *  - market: placed on the last closed bar, fills at the next bar's open. This IS the
 *    newest signal; acting on it now (not after the fill shows up) avoids a one-bar lag.
 *  - stop / limit / stop_limit / trailing_stop: resting orders (strategy.exit TP/SL,
 *    limit entries). Place them on the venue in advance, reduce-only for exits.
 * Exits with qty 0 close everything opened by `fromEntry` (closeFraction 1).
 */
function toOpenOrder(
  order: EngineOrder,
  context: {
    position: number;
    lastClose: number | null;
    equityNow: number;
    candles: EngineCandle[];
  }
): OpenOrder {
  const category = order.category ?? (order.from_entry ? "exit" : "entry");
  const type = orderTypeOf(order);
  const base = {
    orderId: order.id,
    category,
    type,
    stopPrice: isNum(order.stop) ? order.stop : null,
    limitPrice: isNum(order.limit) ? order.limit : null,
    trail:
      type === "trailing_stop"
        ? {
            price: order.trail_price ?? null,
            points: order.trail_points ?? null,
            offset: order.trail_offset ?? null,
          }
        : null,
    ocaName: order.oca_name ?? null,
    placedAt: context.candles[order.bar]?.openTime ?? order.time,
    comment: order.comment ?? null,
  } as const;

  if (category === "exit") {
    const direction = sign(context.position) || sign(order._placedDir ?? 0);
    const closeFraction = exitCloseFraction(order, context.position);
    return {
      ...base,
      category: "exit",
      fromEntry: order.from_entry ?? null,
      side: direction > 0 ? "sell" : "buy",
      reduceOnly: true,
      closeFraction,
      qty: closeFraction * Math.abs(context.position),
      notionalFraction: null,
    };
  }

  const referencePrice = order.limit ?? order.stop ?? context.lastClose;
  const notionalFraction =
    isNum(order.qty) && order.qty > 0 && referencePrice
      ? (order.qty * referencePrice) / context.equityNow
      : null;
  return {
    ...base,
    category: "entry",
    fromEntry: null,
    side: order.direction > 0 ? "buy" : "sell",
    reduceOnly: false,
    closeFraction: null,
    qty: isNum(order.qty) ? order.qty : null,
    notionalFraction,
  };
}

function readNumber(config: Record<string, unknown>, key: string): number | null {
  const value = config[key];
  return isNum(value) ? value : null;
}

function readString(config: Record<string, unknown>, key: string): string | null {
  const value = config[key];
  return typeof value === "string" ? value : null;
}

// ── Main ──────────────────────────────────────────────────────────────────────

export type NormalizeOptions = {
  includeFills?: boolean;
  includePlots?: boolean;
  plotsFrom?: number;
};

function tradeEntry(trade: RankedTrade) {
  const entryValue = Math.abs(trade.size * trade.entry_price);
  return {
    tradeId: trade.key,
    direction: (trade.size > 0 ? "long" : "short") as "long" | "short",
    entryOrderId: trade.entry_id,
    entryTime: trade.entry_time,
    entryPrice: trade.entry_price,
    qty: Math.abs(trade.size),
    commission: trade.commission ?? 0,
    maxLossPct: entryValue > 0 ? ((trade.max_drawdown ?? 0) / entryValue) * 100 : 0,
  };
}

function toOpenTrade(trade: RankedTrade, lastClose: number): OpenTrade {
  const profit = (lastClose - trade.entry_price) * trade.size - (trade.commission ?? 0);
  return {
    ...tradeEntry(trade),
    profit,
    returnPct: (profit / Math.abs(trade.size * trade.entry_price)) * 100,
  };
}

export function normalizeStrategyRun(
  input: { ctx: EngineContext; candles: EngineCandle[]; symbol: string; timeframe: string },
  options: NormalizeOptions = {}
): NormalizedRun {
  const { ctx, candles, symbol, timeframe } = input;
  const strategy = ctx.strategy;
  if (!strategy) throw new Error("normalize: run has no strategy state");

  const config = strategy.config ?? {};
  const initialCapital = strategy.initial_capital ?? readNumber(config, "initial_capital") ?? 0;
  if (!(initialCapital > 0)) throw new Error("normalize: strategy has no initial capital");

  const closed = strategy.closedtrades ?? [];
  const open = strategy.opentrades ?? [];
  const ranked = rankTrades(closed, open);
  const rankByKey = new Map(ranked.map((trade) => [trade.key, trade.rank]));
  const legs = sortLegs(collectLegs(ranked), candles, rankByKey);
  const equityBefore = realizedEquity(initialCapital, closed);

  let position = 0;
  const seen = new Map<string, number>();
  const fills: Fill[] = legs.map((leg) => {
    const positionBefore = position;
    const next = position + (leg.side === "buy" ? leg.qty : -leg.qty);
    // Adding up partial fills leaves float dust after a full close, and it grows with
    // size. Read as a position, it looks like the exit flipped direction.
    position = Math.abs(next) <= leg.qty * FLAT_TOLERANCE ? 0 : next;
    const candle = candles[leg.barIndex];
    const barTime = candle?.openTime ?? leg.time;
    // Stable across re-runs from the same history anchor: bar time, kind, Pine
    // order id and side only, never PineTS trade ids or array positions.
    const baseId = `${barTime}:${leg.kind}:${leg.orderId}:${leg.side}`;
    const repeat = seen.get(baseId) ?? 0;
    seen.set(baseId, repeat + 1);
    return {
      fillId: repeat === 0 ? baseId : `${baseId}#${repeat}`,
      kind: leg.kind,
      orderId: leg.orderId,
      comment: leg.comment,
      barIndex: leg.barIndex,
      barTime,
      side: leg.side,
      qty: leg.qty,
      price: leg.price,
      priceKind: classifyPrice(candle, leg.price),
      positionBefore,
      positionAfter: position,
      notionalFraction: (leg.qty * leg.price) / equityBefore(leg.barIndex),
    };
  });

  // One action per bar: the net effect of that bar's fills, as the target
  // exposure after the bar. Maps 1:1 onto strategy_agent_signals.action.
  const actions: NormalizedRun["actions"] = [];
  for (const fill of fills) {
    const last = actions.at(-1);
    if (last && last.barIndex === fill.barIndex) {
      last.fillIds.push(fill.fillId);
      if (!last.orderIds.includes(fill.orderId)) last.orderIds.push(fill.orderId);
      if (!last.priceKinds.includes(fill.priceKind)) last.priceKinds.push(fill.priceKind);
      last.positionAfter = fill.positionAfter;
      last.price = fill.price;
      continue;
    }
    actions.push({
      barIndex: fill.barIndex,
      barTime: fill.barTime,
      fillIds: [fill.fillId],
      orderIds: [fill.orderId],
      priceKinds: [fill.priceKind],
      positionBefore: fill.positionBefore,
      positionAfter: fill.positionAfter,
      price: fill.price,
      action: "flat",
      transition: "reduce",
      targetExposure: 0,
    });
  }
  for (const action of actions) {
    action.action = directionOf(action.positionAfter);
    action.transition = transitionOf(action.positionBefore, action.positionAfter);
    action.targetExposure = (action.positionAfter * action.price) / equityBefore(action.barIndex);
  }

  const trades = ranked
    .filter((trade) => trade.status === "closed")
    .map((trade) => ({
      ...tradeEntry(trade),
      exitOrderId: trade.exit_id ?? null,
      exitTime: trade.exit_time ?? null,
      exitPrice: trade.exit_price ?? null,
      profit: trade.profit ?? 0,
      returnPct: ((trade.profit ?? 0) / Math.abs(trade.size * trade.entry_price)) * 100,
    }));

  const positionSize = strategy.position_size ?? 0;
  const lastClose = candles.at(-1)?.close ?? null;
  const openTrades =
    lastClose === null
      ? []
      : ranked.filter((trade) => trade.status !== "closed").map((t) => toOpenTrade(t, lastClose));
  const equityNow = equityBefore(Number.POSITIVE_INFINITY);
  const openOrders = (strategy.pending_orders ?? [])
    .filter((order) => order.status === "pending")
    .map((order) => toOpenOrder(order, { position: positionSize, lastClose, equityNow, candles }));

  // Self-checks. A run that fails either is not safe to act on.
  const positionMatchesEngine = Math.abs(position - positionSize) < 1e-9;
  const exitsOnlyReduce = fills
    .filter((fill) => fill.kind === "exit")
    .every(
      (fill) =>
        sign(fill.positionBefore) !== 0 &&
        Math.abs(fill.positionAfter) <= Math.abs(fill.positionBefore) + EPS &&
        sign(fill.positionAfter) !== -sign(fill.positionBefore)
    );

  const grossProfit = strategy.grossprofit ?? 0;
  const grossLoss = Math.abs(strategy.grossloss ?? 0);
  const netProfit = strategy.netprofit ?? 0;

  return {
    script: {
      title: readString(config, "title"),
      initialCapital,
      currency: readString(config, "currency"),
      qtyType: readString(config, "default_qty_type"),
      qtyValue: readNumber(config, "default_qty_value"),
      pyramiding: readNumber(config, "pyramiding"),
      commissionType: readString(config, "commission_type"),
      commissionValue: readNumber(config, "commission_value"),
      slippageTicks: readNumber(config, "slippage"),
      processOrdersOnClose: config.process_orders_on_close === true,
    },
    market: {
      symbol,
      timeframe,
      bars: candles.length,
      fromTime: candles[0]?.openTime ?? null,
      toTime: candles.at(-1)?.openTime ?? null,
    },
    position: {
      size: positionSize,
      avgPrice: strategy.position_avg_price || null,
      direction: directionOf(positionSize),
      exposure: lastClose ? (positionSize * lastClose) / equityNow : 0,
    },
    actions,
    openOrders,
    fills: options.includeFills === false ? null : fills,
    trades,
    openTrades,
    metrics: {
      netProfit,
      netProfitPct: (netProfit / initialCapital) * 100,
      maxDrawdown: strategy.max_drawdown ?? null,
      maxDrawdownPct: strategy.max_drawdown_percent_value ?? null,
      closedTrades: closed.length,
      winRate: closed.length ? ((strategy.wintrades ?? 0) / closed.length) * 100 : null,
      profitFactor: grossLoss > 0 ? grossProfit / grossLoss : null,
      sharpe: strategy.sharpe_ratio ?? null,
      sortino: strategy.sortino_ratio ?? null,
      buyAndHoldPct: strategy.buy_and_hold_per_gain ?? null,
    },
    plots: options.includePlots ? normalizePlots(ctx, options.plotsFrom) : null,
    checks: { positionMatchesEngine, exitsOnlyReduce },
  };
}

/** Plot series by key with their style; display only. Internal drawing buffers (__labels__ …) dropped. */
function normalizePlots(ctx: EngineContext, from = 0): Record<string, PlotSeries> {
  const plots: Record<string, PlotSeries> = {};
  // Pine draws a plot on the price pane when the script declares overlay=true
  // or the plot sets force_overlay=true.
  const scriptOverlay = ctx.strategy?.config?.overlay === true || ctx.indicator?.overlay === true;
  for (const [key, plot] of Object.entries(ctx.plots ?? {})) {
    if (key.startsWith("__")) continue;
    const data = from ? plot.data?.filter((point) => point.time >= from) : plot.data;
    const series = normalizePlotSeries(key, { ...plot, data }, scriptOverlay);
    if (series) plots[key] = series;
  }
  return plots;
}

const PLOT_KIND_BY_STYLE: Record<string, PlotKind> = {
  shape: "shape",
  char: "char",
  arrow: "arrow",
  fill: "fill",
  background: "background",
  barcolor: "barcolor",
  bar: "bar",
  candle: "candle",
};

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

// Pine `na` colors reach us as undefined, null, NaN or "na".
function colorOf(value: unknown): string | null {
  if (typeof value !== "string" || value === "" || value === "na" || value === "NaN") return null;
  return value;
}

function displayOf(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" && value === 0) return "none";
  return undefined;
}

function shapeDrawn(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  return isNum(value) && value !== 0;
}

function normalizePlotSeries(
  key: string,
  plot: EnginePlot,
  scriptOverlay: boolean
): PlotSeries | null {
  const options = plot.options ?? {};
  const rawStyle = str(options.style);
  const kind: PlotKind = (rawStyle && PLOT_KIND_BY_STYLE[rawStyle]) || "line";
  const baseColor = colorOf(options.color) ?? undefined;
  const series: PlotSeries = {
    title: str(plot.title) ?? key,
    kind,
    overlay: scriptOverlay || options.force_overlay === true,
    data: [],
  };
  const style = kind === "shape" ? str(options.shape) : kind === "line" ? rawStyle : undefined;
  if (style) series.style = style;
  if (baseColor) series.color = baseColor;
  if (isNum(options.linewidth)) series.linewidth = options.linewidth;
  const linestyle = str(options.linestyle);
  if (linestyle) series.linestyle = linestyle;
  const display = displayOf(options.display);
  if (display) series.display = display;
  for (const field of ["location", "size", "text", "textcolor"] as const) {
    const value = str(options[field]);
    if (value) series[field] = value;
  }
  if (kind === "fill") {
    const plot1 = str(plot.plot1 ?? options.plot1);
    const plot2 = str(plot.plot2 ?? options.plot2);
    if (!plot1 || !plot2) return null;
    series.plot1 = plot1;
    series.plot2 = plot2;
    if (options.gradient === true) series.gradient = true;
  }
  series.data = (plot.data ?? []).map((point) => normalizePlotPoint(series, point));
  return series;
}

function normalizePlotPoint(
  series: PlotSeries,
  point: { time: number; value: unknown; options?: Record<string, unknown> }
): PlotPoint {
  const options = point.options ?? {};
  if (series.kind === "fill" && series.gradient) {
    return {
      time: point.time,
      value: null,
      topValue: isNum(options.top_value) ? options.top_value : null,
      bottomValue: isNum(options.bottom_value) ? options.bottom_value : null,
      topColor: colorOf(options.top_color),
      bottomColor: colorOf(options.bottom_color),
    };
  }

  const out: PlotPoint = { time: point.time, value: null };
  if (series.kind === "line" || series.kind === "bar" || series.kind === "candle") {
    out.value = isNum(point.value) ? point.value : null;
  } else if (series.kind === "shape" || series.kind === "char" || series.kind === "arrow") {
    // plotarrow's sign picks the direction; absolute shapes keep their price.
    if (series.kind === "arrow" && isNum(point.value) && point.value !== 0) out.value = point.value;
    else if (series.location === "absolute" && isNum(point.value)) out.value = point.value;
    else out.value = shapeDrawn(point.value) ? 1 : null;
    const text = str(options.text);
    if (text && text !== series.text) out.text = text;
  }

  // A per-bar color is only meaningful where the script passed one.
  if (!("color" in options)) return out;
  const color = colorOf(options.color);
  if (color === null || color !== series.color) out.color = color;
  return out;
}
