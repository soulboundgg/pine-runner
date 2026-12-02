// SPDX-License-Identifier: AGPL-3.0-only
// Pacifica perps: GET /kline (public), GET /info for tick_size / lot_size.
// Rate limit: 1000 credits / 60 s per IP, and every /kline call costs 120 credits
// whatever its size, so pages are as large as Pacifica allows (4000 candles).
// PACIFICA_API_CONFIG_KEY (sent as PF-API-KEY, as the app does server-side)
// raises the limit.
import type { SharedMarketCache } from "../../market-cache.ts";
import { timeframeMs } from "../timeframes.ts";
import { type Bar, fetchJson, VenueProvider } from "./base.ts";
import type { HistoryWindow, MarketSpec } from "./types.ts";

const DEFAULT_REST = "https://api.pacifica.fi/api/v1";
const PAGE_BARS = 4000;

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
};

type KlineRow = { t: number; o: string; h: string; l: string; c: string; v: string };
type InfoRow = { symbol: string; tick_size: string; lot_size: string };

export class PacificaProvider extends VenueProvider {
  protected readonly nativeTimeframes = Object.keys(INTERVALS);
  private readonly headers: Record<string, string>;

  constructor(
    window: HistoryWindow,
    private readonly restUrl = process.env.PACIFICA_REST_URL ?? DEFAULT_REST,
    apiConfigKey = process.env.PACIFICA_API_CONFIG_KEY?.trim(),
    sharedCache?: SharedMarketCache
  ) {
    super("pacifica", window, sharedCache);
    this.headers = apiConfigKey ? { "PF-API-KEY": apiConfigKey } : {};
  }

  protected async fetchBars(
    symbol: string,
    timeframe: string,
    from: number,
    to: number
  ): Promise<Bar[]> {
    const interval = INTERVALS[timeframe];
    if (!interval) throw new Error(`pacifica: no ${timeframe} candles`);
    const step = timeframeMs(timeframe);
    const bars: Bar[] = [];
    for (let start = from; start < to; start += PAGE_BARS * step) {
      const end = Math.min(start + PAGE_BARS * step - 1, to);
      const query = new URLSearchParams({
        symbol,
        interval,
        start_time: String(start),
        end_time: String(end),
      });
      const body = await fetchJson<{ success: boolean; data?: KlineRow[] }>(
        `${this.restUrl}/kline?${query}`,
        "pacifica",
        this.headers
      );
      for (const row of body.data ?? []) {
        bars.push({
          openTime: row.t,
          open: Number(row.o),
          high: Number(row.h),
          low: Number(row.l),
          close: Number(row.c),
          volume: Number(row.v),
        });
      }
    }
    return bars;
  }

  protected async fetchMarket(symbol: string): Promise<MarketSpec> {
    const body = await fetchJson<{ data?: InfoRow[] }>(
      `${this.restUrl}/info`,
      "pacifica",
      this.headers
    );
    const row = (body.data ?? []).find((market) => market.symbol === symbol);
    if (!row) throw new Error(`pacifica: unknown market "${symbol}"`);
    return {
      symbol,
      base: symbol,
      quote: "USD",
      tickSize: Number(row.tick_size),
      qtyStep: Number(row.lot_size),
    };
  }
}
