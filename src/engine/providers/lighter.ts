// SPDX-License-Identifier: AGPL-3.0-only
// Lighter perps: GET /candles returns at most 500 bars counted back from
// end_timestamp, so we page backwards. Tick size and qty step come from
// /orderBookDetails (price_decimals / size_decimals).
import type { SharedMarketCache } from "../../market-cache.ts";
import { type Bar, fetchJson, VenueProvider } from "./base.ts";
import type { HistoryWindow, MarketSpec } from "./types.ts";

const DEFAULT_REST = "https://mainnet.zklighter.elliot.ai/api/v1";
const PAGE_BARS = 500;
const MAX_PAGES = 200;
const DETAILS_TTL_MS = 300_000;

const RESOLUTIONS: Record<string, string> = {
  "1": "1m",
  "5": "5m",
  "15": "15m",
  "30": "30m",
  "60": "1h",
  "240": "4h",
  "720": "12h",
  "1D": "1d",
};

type CandleRow = { t: number; o: number; h: number; l: number; c: number; v: number };
type OrderBookDetail = {
  symbol: string;
  market_id: number;
  size_decimals: number;
  price_decimals: number;
};

export class LighterProvider extends VenueProvider {
  protected readonly nativeTimeframes = Object.keys(RESOLUTIONS);
  private details: Promise<OrderBookDetail[]> | null = null;
  private detailsFetchedAt = 0;

  constructor(
    window: HistoryWindow,
    private readonly restUrl = process.env.LIGHTER_REST_URL ?? DEFAULT_REST,
    sharedCache?: SharedMarketCache
  ) {
    super("lighter", window, sharedCache);
  }

  protected async fetchBars(
    symbol: string,
    timeframe: string,
    from: number,
    to: number
  ): Promise<Bar[]> {
    const resolution = RESOLUTIONS[timeframe];
    if (!resolution) throw new Error(`lighter: no ${timeframe} candles`);
    const detail = await this.detail(symbol);
    const bars: Bar[] = [];
    let end = to;
    for (let page = 0; page < MAX_PAGES && end > from; page += 1) {
      const query = new URLSearchParams({
        market_id: String(detail.market_id),
        resolution,
        start_timestamp: String(from),
        end_timestamp: String(end),
        count_back: String(PAGE_BARS),
      });
      const body = await fetchJson<{ c?: CandleRow[] }>(
        `${this.restUrl}/candles?${query}`,
        "lighter"
      );
      const rows = body.c ?? [];
      if (rows.length === 0) break;
      for (const row of rows) {
        bars.push({
          openTime: row.t,
          open: row.o,
          high: row.h,
          low: row.l,
          close: row.c,
          volume: row.v,
        });
      }
      const earliest = Math.min(...rows.map((row) => row.t));
      if (rows.length < PAGE_BARS || earliest <= from) break;
      end = earliest - 1;
    }
    return bars;
  }

  protected async fetchMarket(symbol: string): Promise<MarketSpec> {
    const detail = await this.detail(symbol);
    return {
      symbol,
      base: symbol,
      quote: "USD",
      tickSize: 10 ** -detail.price_decimals,
      qtyStep: 10 ** -detail.size_decimals,
    };
  }

  private async detail(symbol: string): Promise<OrderBookDetail> {
    const now = Date.now();
    if (!this.details || now - this.detailsFetchedAt > DETAILS_TTL_MS) {
      this.detailsFetchedAt = now;
      this.details = fetchJson<{ order_book_details?: OrderBookDetail[] }>(
        `${this.restUrl}/orderBookDetails`,
        "lighter"
      )
        .then((body) => body.order_book_details ?? [])
        .catch((error) => {
          this.details = null;
          throw error;
        });
    }
    const detail = (await this.details).find((market) => market.symbol === symbol);
    if (!detail) throw new Error(`lighter: unknown market "${symbol}"`);
    return detail;
  }
}
