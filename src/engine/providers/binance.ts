// SPDX-License-Identifier: AGPL-3.0-only
// Binance USDT-M perps: the feed behind TradingView's BINANCE:<SYMBOL>.P charts.
// Not a venue we trade on; it exists to check results against TradingView.
import type { SharedMarketCache } from "../../market-cache.ts";
import { timeframeMs } from "../timeframes.ts";
import { type Bar, fetchJson, VenueProvider } from "./base.ts";
import type { HistoryWindow, MarketSpec } from "./types.ts";

const DEFAULT_REST = "https://fapi.binance.com/fapi/v1";
const PAGE_BARS = 1500;

const INTERVALS: Record<string, string> = {
  "1": "1m",
  "3": "3m",
  "5": "5m",
  "15": "15m",
  "30": "30m",
  "60": "1h",
  "120": "2h",
  "240": "4h",
  "480": "8h",
  "720": "12h",
  "1D": "1d",
  "1W": "1w",
};

// TradingView sizes BINANCE:*.P strategy orders to 6 decimals, not to Binance's
// LOT_SIZE (0.001 for BTCUSDT). Matching it is the point of this provider.
const TRADINGVIEW_QTY_STEP = 0.000001;

type KlineRow = [number, string, string, string, string, string, ...unknown[]];
type ExchangeInfo = {
  symbols: Array<{
    symbol: string;
    baseAsset: string;
    quoteAsset: string;
    filters: Array<{ filterType: string; tickSize?: string }>;
  }>;
};

export class BinancePerpProvider extends VenueProvider {
  protected readonly nativeTimeframes = Object.keys(INTERVALS);
  constructor(
    window: HistoryWindow,
    private readonly restUrl = process.env.BINANCE_FUTURES_REST_URL ?? DEFAULT_REST,
    sharedCache?: SharedMarketCache
  ) {
    super("binance", window, sharedCache);
  }

  protected async fetchBars(
    symbol: string,
    timeframe: string,
    from: number,
    to: number
  ): Promise<Bar[]> {
    const interval = INTERVALS[timeframe];
    if (!interval) throw new Error(`binance: no ${timeframe} candles`);
    const step = timeframeMs(timeframe);
    const bars: Bar[] = [];
    for (let start = from; start < to; start += PAGE_BARS * step) {
      const query = new URLSearchParams({
        symbol,
        interval,
        startTime: String(start),
        endTime: String(to - 1),
        limit: String(PAGE_BARS),
      });
      const rows = await fetchJson<KlineRow[]>(`${this.restUrl}/klines?${query}`, "binance");
      for (const row of rows) {
        bars.push({
          openTime: row[0],
          open: Number(row[1]),
          high: Number(row[2]),
          low: Number(row[3]),
          close: Number(row[4]),
          volume: Number(row[5]),
        });
      }
      if (rows.length < PAGE_BARS) break;
    }
    return bars;
  }

  protected async fetchMarket(symbol: string): Promise<MarketSpec> {
    const info = await fetchJson<ExchangeInfo>(`${this.restUrl}/exchangeInfo`, "binance");
    const row = info.symbols.find((market) => market.symbol === symbol);
    if (!row) throw new Error(`binance: unknown market "${symbol}"`);
    const tickSize = Number(
      row.filters.find((filter) => filter.filterType === "PRICE_FILTER")?.tickSize
    );
    return {
      symbol,
      base: row.baseAsset,
      quote: row.quoteAsset,
      tickSize: Number.isFinite(tickSize) && tickSize > 0 ? tickSize : 0.01,
      qtyStep: TRADINGVIEW_QTY_STEP,
    };
  }
}
