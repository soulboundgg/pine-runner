// SPDX-License-Identifier: AGPL-3.0-only
// Wire contract of the pine-runner service. Callers (agents fleet, web app, import
// jobs) sign requests with PINE_RUNNER_SECRET using the agents-RPC HMAC scheme:
// HMAC-SHA256 over `timestamp\nMETHOD\npath\nsha256(body)`, ±60 s.

import { VENUES, type Venue } from "./engine/providers/types.ts";
import { canonicalTimeframe, SUPPORTED_TIMEFRAMES } from "./engine/timeframes.ts";

export const PINE_RUNNER_PATHS = {
  health: "/health",
  compile: "/v1/compile",
  backtest: "/v1/backtest",
  run: "/v1/run",
  backtestJobs: "/v1/backtest/jobs",
  backtestJobStatus: "/v1/backtest/jobs/status",
} as const;

export const PINE_RUNNER_TIMESTAMP_HEADER = "x-pine-runner-timestamp";
export const PINE_RUNNER_SIGNATURE_HEADER = "x-pine-runner-signature";

export const MAX_SOURCE_BYTES = 256 * 1024;
export const MAX_BACKTEST_BARS = 50_000;

// ── Requests ──────────────────────────────────────────────────────────────────

export type InputOverrides = Record<string, string | number | boolean>;

/**
 * Trading costs that replace the script's own strategy() commission and
 * slippage, so a backtest charges what the caller's venue charges. Percent of
 * each fill's notional. Slippage is converted to the market's ticks at the
 * window's median close, since Pine expresses slippage in ticks.
 */
export type CostOverrides = { commissionPct: number; slippagePct: number };

export const MAX_COMMISSION_PCT = 1;
export const MAX_SLIPPAGE_PCT = 5;

export type CompileRequest = {
  source: string;
  inputs?: InputOverrides;
};

export type BacktestRequest = {
  source: string;
  inputs?: InputOverrides;
  venue: Venue;
  /** The venue's own symbol: "BTC" on Pacifica/Lighter, "BTCUSDT" on Binance. */
  symbol: string;
  /** Pine timeframe of the chart series: "15", "60", "1D", ... */
  timeframe: string;
  /** History anchor (ms). The chart series starts here; results depend on it. */
  from: number;
  /** End (ms, default now). Only bars closed at or before it are used. */
  to?: number;
  /** Orders that would open exposure before this time (ms) are dropped. */
  tradeFrom?: number;
  /** Start of higher-timeframe history for request.security (ms). Default: 2 years before `from`. */
  higherTimeframeFrom?: number;
  /** Replace the script's commission and slippage. Omitted: the script's own. */
  costs?: CostOverrides;
  /** Settle candles that reach both a stop and a target on finer candles. */
  intrabar?: boolean;
  /** Report the funding each position paid. Never changes a fill or `metrics`. */
  funding?: boolean;
  include?: { fills?: boolean; plots?: boolean };
};

// ── Responses ─────────────────────────────────────────────────────────────────

export type ErrorCode =
  | "bad_request"
  | "unauthorized"
  | "not_found"
  | "payload_too_large"
  | "busy"
  | "timeout"
  | "missing_version"
  | "unsupported_version"
  | "transpile_failed"
  | "runtime_failed"
  | "not_a_strategy"
  | "market_data_failed"
  | "self_check_failed"
  | "candle_not_ready"
  | "history_loading"
  | "internal";

export type ErrorBody = { ok: false; error: { code: ErrorCode; message: string } };

export type PineInputMeta = {
  id: string;
  name: string;
  title: string | null;
  type: string;
  defval: unknown;
  group: string | null;
  options: unknown[] | null;
  minval: number | null;
  maxval: number | null;
  step: number | null;
};

export type CompileResult = {
  ok: true;
  pineVersion: number;
  declaration: "strategy" | "indicator";
  /** Only strategy() scripts place orders, so only they can drive signals/trades. */
  tradable: boolean;
  title: string | null;
  inputs: PineInputMeta[];
  /** Dry run on synthetic candles: did the script execute without throwing? */
  dryRun: { bars: number; closedTrades: number | null };
  engine: EngineInfo;
};

export type EngineInfo = { name: "pinets"; version: string };

export type Direction = "long" | "short" | "flat";
export type Transition = "open" | "close" | "reverse" | "increase" | "reduce";
export type PriceKind = "open" | "close" | "intrabar";
export type OrderType = "market" | "stop" | "limit" | "stop_limit" | "trailing_stop";

export type Fill = {
  fillId: string;
  kind: "entry" | "exit";
  orderId: string;
  comment: string | null;
  barIndex: number;
  barTime: number;
  side: "buy" | "sell";
  qty: number;
  price: number;
  priceKind: PriceKind;
  positionBefore: number;
  positionAfter: number;
  notionalFraction: number;
};

export type Action = {
  barIndex: number;
  barTime: number;
  fillIds: string[];
  orderIds: string[];
  priceKinds: PriceKind[];
  positionBefore: number;
  positionAfter: number;
  price: number;
  action: Direction;
  transition: Transition;
  /** Signed fraction of equity after the bar, e.g. 0.1 = long 10%. */
  targetExposure: number;
};

export type OpenOrder = {
  orderId: string;
  category: "entry" | "exit";
  type: OrderType;
  side: "buy" | "sell";
  reduceOnly: boolean;
  qty: number | null;
  stopPrice: number | null;
  limitPrice: number | null;
  trail: { price: number | null; points: number | null; offset: number | null } | null;
  ocaName: string | null;
  placedAt: number;
  comment: string | null;
  fromEntry: string | null;
  closeFraction: number | null;
  notionalFraction: number | null;
};

export type ClosedTrade = {
  tradeId: string;
  direction: "long" | "short";
  entryOrderId: string;
  exitOrderId: string | null;
  entryTime: number;
  exitTime: number | null;
  entryPrice: number;
  exitPrice: number | null;
  qty: number;
  profit: number;
  commission: number;
  returnPct: number;
  /** Worst unrealized loss while open, as a percent of entry value. */
  maxLossPct: number;
  fundingIndex?: { entry: number; exit: number };
};

/** A position open at the end; `profit` is unrealized, after entry costs. */
export type OpenTrade = Omit<ClosedTrade, "exitOrderId" | "exitTime" | "exitPrice">;

export type Mark = {
  time: number;
  close: number;
  /** Running total per unit held long. A trade paid (exit - entry) * qty, negated for a short. */
  fundingIndex: number;
};

export type NormalizedRun = {
  script: {
    title: string | null;
    initialCapital: number;
    currency: string | null;
    qtyType: string | null;
    qtyValue: number | null;
    pyramiding: number | null;
    commissionType: string | null;
    commissionValue: number | null;
    slippageTicks: number | null;
    processOrdersOnClose: boolean;
  };
  market: {
    symbol: string;
    timeframe: string;
    bars: number;
    fromTime: number | null;
    toTime: number | null;
  };
  position: { size: number; avgPrice: number | null; direction: Direction; exposure: number };
  actions: Action[];
  openOrders: OpenOrder[];
  fills: Fill[] | null;
  trades: ClosedTrade[];
  openTrades: OpenTrade[];
  metrics: {
    netProfit: number;
    netProfitPct: number;
    maxDrawdown: number | null;
    maxDrawdownPct: number | null;
    closedTrades: number;
    winRate: number | null;
    profitFactor: number | null;
    sharpe: number | null;
    sortino: number | null;
    buyAndHoldPct: number | null;
  };
  plots: Record<string, PlotSeries> | null;
  checks: { positionMatchesEngine: boolean; exitsOnlyReduce: boolean };
};

/**
 * One Pine visual, keyed by its plot key in `plots`. Display only: the chart
 * draws these the way TradingView does; nothing trades on them.
 *  - line:        plot() / hline(); `value` is the series value.
 *  - shape/char/arrow: plotshape() / plotchar() / plotarrow(); `value` 1 when drawn.
 *  - fill:        fill(plot1, plot2); `plot1`/`plot2` are keys of other plots.
 *  - background:  bgcolor(); `color` per bar.
 *  - barcolor:    barcolor(); `color` per bar.
 * A point's `color` is omitted when it equals the series `color`, and `null`
 * when the script set `na` (nothing drawn on that bar).
 */
export type PlotKind =
  | "line"
  | "shape"
  | "char"
  | "arrow"
  | "fill"
  | "background"
  | "barcolor"
  | "bar"
  | "candle";

export type PlotPoint = {
  time: number;
  value: number | null;
  color?: string | null;
  // Gradient fill(top_value, bottom_value, top_color, bottom_color)
  topValue?: number | null;
  bottomValue?: number | null;
  topColor?: string | null;
  bottomColor?: string | null;
  // plotshape()/plotchar() per-bar text
  text?: string;
};

export type PlotSeries = {
  title: string;
  kind: PlotKind;
  /** The script's own overlay flag: true draws on the price pane. */
  overlay: boolean;
  /** plot.style_* for lines, shape.* / char for shapes. */
  style?: string;
  color?: string;
  linewidth?: number;
  linestyle?: string;
  /** Pine display.* value; "none" still lets a fill() use the plot. */
  display?: string;
  location?: string;
  size?: string;
  text?: string;
  textcolor?: string;
  plot1?: string;
  plot2?: string;
  gradient?: boolean;
  data: PlotPoint[];
};

export type BacktestResult = NormalizedRun & {
  ok: true;
  venue: Venue;
  window: { from: number; to: number; tradeFrom: number | null; higherTimeframeFrom: number };
  engine: EngineInfo;
  timing: { marketDataMs: number; runMs: number; totalMs: number };
  marks: Mark[];
  /** Hourly payments found of those expected; null when not charged. */
  funding: { payments: number; expected: number } | null;
  /** Null when not requested, or on a 1m chart. */
  intrabar: { timeframe: string; ambiguous: number; resolved: number } | null;
  /**
   * Open time of the chart candle after the last missing one, null when none is
   * missing. `/v1/run` needs every candle from its `from`, so start runs from here on.
   */
  lastGapEnd: number | null;
  /** The last closed bar of the chart window. */
  lastBar: { openTime: number; close: number } | null;
  /** The cost overrides applied, with slippage as the ticks Pine used. Null: the script's own. */
  costs: (CostOverrides & { slippageTicks: number }) | null;
};

export type RunRequest = Omit<BacktestRequest, "to" | "include" | "intrabar" | "funding"> & {
  tradeFrom: number;
  until: number;
  cursor: number;
  engineVersion: string;
};
export type RunAction = {
  actionId: string;
  kind: "fill" | "order";
  candleClose: number;
  action: Direction;
  price: number | null;
  /**
   * Orders only: the price the signal is anchored at. The limit or stop price,
   * else (market orders) the close of the candle the order was placed on.
   */
  referencePrice?: number | null;
  targetExposure: number | null;
  detail: Action | OpenOrder;
};
export type RunResult = {
  ok: true;
  ready: boolean;
  identity: string;
  until: number;
  cursor: number;
  newActions: RunAction[];
  openOrders: OpenOrder[];
  position: NormalizedRun["position"] | null;
  checks: NormalizedRun["checks"] | null;
  engine: EngineInfo;
};

export function parseRunRequest(body: unknown): RunRequest {
  if (!isRecord(body)) throw new RequestError("bad_request", "body must be a JSON object");
  const until = optionalTime(body, "until");
  const tradeFrom = optionalTime(body, "tradeFrom");
  const cursor = optionalTime(body, "cursor");
  if (
    until === undefined ||
    tradeFrom === undefined ||
    cursor === undefined ||
    typeof body.engineVersion !== "string" ||
    !body.engineVersion
  ) {
    throw new RequestError(
      "bad_request",
      "until, tradeFrom, cursor and engineVersion are required"
    );
  }
  const request = parseBacktestRequest({ ...body, to: until });
  const { to: _to, include: _include, intrabar: _intrabar, funding: _funding, ...base } = request;
  return { ...base, tradeFrom, until, cursor, engineVersion: body.engineVersion };
}

// ── Validation ────────────────────────────────────────────────────────────────

export class RequestError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string
  ) {
    super(message);
    this.name = "RequestError";
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function requireSource(body: Record<string, unknown>): string {
  const { source } = body;
  if (typeof source !== "string" || source.trim() === "") {
    throw new RequestError("bad_request", "`source` must be a non-empty string");
  }
  if (Buffer.byteLength(source, "utf8") > MAX_SOURCE_BYTES) {
    throw new RequestError(
      "payload_too_large",
      `\`source\` is larger than ${MAX_SOURCE_BYTES} bytes`
    );
  }
  return source;
}

function optionalInputs(body: Record<string, unknown>): InputOverrides | undefined {
  const { inputs } = body;
  if (inputs === undefined) return undefined;
  if (!isRecord(inputs)) throw new RequestError("bad_request", "`inputs` must be an object");
  for (const [key, value] of Object.entries(inputs)) {
    const ok = typeof value === "string" || typeof value === "boolean" || Number.isFinite(value);
    if (!ok)
      throw new RequestError("bad_request", `input "${key}" must be a string, number or boolean`);
  }
  return inputs as InputOverrides;
}

function optionalTime(body: Record<string, unknown>, key: string): number | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new RequestError("bad_request", `\`${key}\` must be a positive epoch-ms number`);
  }
  return value;
}

function optionalCosts(body: Record<string, unknown>): CostOverrides | undefined {
  const { costs } = body;
  if (costs === undefined) return undefined;
  if (!isRecord(costs)) throw new RequestError("bad_request", "`costs` must be an object");
  const { commissionPct, slippagePct } = costs;
  const inRange = (value: unknown, max: number): value is number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max;
  if (!inRange(commissionPct, MAX_COMMISSION_PCT) || !inRange(slippagePct, MAX_SLIPPAGE_PCT)) {
    throw new RequestError(
      "bad_request",
      `\`costs\` needs commissionPct 0..${MAX_COMMISSION_PCT} and slippagePct 0..${MAX_SLIPPAGE_PCT} (percent)`
    );
  }
  return { commissionPct, slippagePct };
}

export function parseJobStatusRequest(body: unknown): { jobId: string } {
  if (!isRecord(body) || typeof body.jobId !== "string" || !/^[0-9a-f-]{36}$/.test(body.jobId)) {
    throw new RequestError("bad_request", "`jobId` must be the id a job was started with");
  }
  return { jobId: body.jobId };
}

export function parseCompileRequest(body: unknown): CompileRequest {
  if (!isRecord(body)) throw new RequestError("bad_request", "body must be a JSON object");
  return { source: requireSource(body), inputs: optionalInputs(body) };
}

export function parseBacktestRequest(body: unknown): BacktestRequest {
  if (!isRecord(body)) throw new RequestError("bad_request", "body must be a JSON object");
  const venue = body.venue;
  if (typeof venue !== "string" || !(VENUES as readonly string[]).includes(venue)) {
    throw new RequestError("bad_request", `\`venue\` must be one of ${VENUES.join(", ")}`);
  }
  const symbol = body.symbol;
  if (typeof symbol !== "string" || !/^[A-Z0-9]{1,20}$/i.test(symbol)) {
    throw new RequestError("bad_request", "`symbol` must be the venue symbol, e.g. BTC");
  }
  const timeframe = typeof body.timeframe === "string" ? canonicalTimeframe(body.timeframe) : null;
  if (!timeframe) {
    throw new RequestError(
      "bad_request",
      `\`timeframe\` must be one of ${SUPPORTED_TIMEFRAMES.join(", ")}`
    );
  }
  const from = optionalTime(body, "from");
  if (from === undefined) throw new RequestError("bad_request", "`from` is required (epoch ms)");
  const to = optionalTime(body, "to");
  if (to !== undefined && to <= from)
    throw new RequestError("bad_request", "`to` must be after `from`");
  const include = isRecord(body.include) ? body.include : {};
  return {
    source: requireSource(body),
    inputs: optionalInputs(body),
    venue: venue as Venue,
    symbol: symbol.toUpperCase(),
    timeframe,
    from,
    to,
    tradeFrom: optionalTime(body, "tradeFrom"),
    higherTimeframeFrom: optionalTime(body, "higherTimeframeFrom"),
    costs: optionalCosts(body),
    ...(body.intrabar === true ? { intrabar: true } : {}),
    ...(body.funding === true ? { funding: true } : {}),
    include: { fills: include.fills !== false, plots: include.plots === true },
  };
}
