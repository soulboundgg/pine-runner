// SPDX-License-Identifier: AGPL-3.0-only
// Market data for PineTS. A provider serves closed OHLCV bars for any timeframe
// the script asks for (chart series and request.security), plus the symbol's
// tick size and order-size step, which PineTS uses to snap prices and round qty.

import type { IProvider, ISymbolInfo, Kline } from "pinets";

export type { ISymbolInfo, Kline };

export type Venue = "pacifica" | "lighter" | "binance";

export const VENUES: readonly Venue[] = ["pacifica", "lighter", "binance"];

export type MarketSpec = {
  /** Venue symbol, e.g. "BTC" (Pacifica, Lighter) or "BTCUSDT" (Binance). */
  symbol: string;
  base: string;
  quote: string;
  /** Price increment. */
  tickSize: number;
  /** Order quantity increment. */
  qtyStep: number;
};

/**
 * Where each series starts. The chart series starts at the run's history anchor;
 * higher timeframes need their own, longer history (e.g. EMA55 on 1D).
 */
export type HistoryWindow = {
  requireCompleteHistory?: boolean;
  chartTimeframe: string;
  chartFrom: number;
  higherTimeframeFrom: number;
  /** Exclusive end: only bars that closed at or before this time are served. */
  until: number;
};

/** `rate` is the share of notional a long pays a short. */
export type FundingRate = { time: number; rate: number };

/** PineTS's provider interface (footprint data is optional and not served). */
export type PineProvider = IProvider;

export type ProviderStats = {
  requests: Array<{
    symbol: string;
    timeframe: string;
    from: number;
    to: number;
    bars: number;
    ms: number;
    cached?: boolean;
  }>;
};
