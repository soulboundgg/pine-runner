// SPDX-License-Identifier: AGPL-3.0-only
// Lighter perps: GET /candles returns at most 500 bars counted back from
// end_timestamp, so we page backwards. Tick size and qty step come from
// /orderBookDetails (price_decimals / size_decimals). GET /fundings takes seconds,
// serves at most 750 hours, and reports the rate in percent with the paying side.
import type { SharedMarketCache } from "../../market-cache.ts";
import { type Bar, fetchJson, sleep, VenueProvider } from "./base.ts";
import type { FundingRate, HistoryWindow, MarketSpec } from "./types.ts";

const DEFAULT_REST = "https://mainnet.zklighter.elliot.ai/api/v1";
const PAGE_BARS = 500;
const MAX_PAGES = 200;
const HOUR_MS = 3_600_000;
const PAGE_FUNDING_HOURS = 700;
const DETAILS_TTL_MS = 300_000;
const MINUTE_MS = 60_000;
// Lighter allows an IP 60 requests in any minute (docs.lighter.xyz, rate limits).
// Each kind stops at its own count, so live runs always have room.
const PER_MINUTE = { live: 56, history: 48, finer: 30 };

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
type FundingRow = { timestamp: number; rate: string; direction: "long" | "short" };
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
  private sent: number[] = [];

  constructor(
    window: HistoryWindow,
    private readonly restUrl = process.env.LIGHTER_REST_URL ?? DEFAULT_REST,
    sharedCache?: SharedMarketCache
  ) {
    super("lighter", window, sharedCache);
  }

  private async get<T>(path: string, kind: keyof typeof PER_MINUTE): Promise<T> {
    const limit = PER_MINUTE[kind];
    for (;;) {
      const now = Date.now();
      this.sent = this.sent.filter((at) => now - at < MINUTE_MS);
      const blocking = this.sent[this.sent.length - limit];
      if (blocking === undefined) break;
      await sleep(blocking + MINUTE_MS - now);
    }
    this.sent.push(Date.now());
    return fetchJson<T>(`${this.restUrl}${path}`, "lighter");
  }

  override loadRawBlock(
    symbol: string,
    timeframe: string,
    from: number,
    to: number
  ): Promise<Bar[]> {
    return this.loadPages(symbol, timeframe, from, to, "finer");
  }

  protected fetchBars(
    symbol: string,
    timeframe: string,
    from: number,
    to: number,
    live = false
  ): Promise<Bar[]> {
    return this.loadPages(symbol, timeframe, from, to, live ? "live" : "history");
  }

  private async loadPages(
    symbol: string,
    timeframe: string,
    from: number,
    to: number,
    kind: keyof typeof PER_MINUTE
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
      const body = await this.get<{ c?: CandleRow[] }>(`/candles?${query}`, kind);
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

  protected override async fetchFunding(
    symbol: string,
    from: number,
    to: number
  ): Promise<FundingRate[]> {
    const { market_id } = await this.detail(symbol);
    const rates = new Map<number, number>();
    for (let start = from; start < to; start += PAGE_FUNDING_HOURS * HOUR_MS) {
      const end = Math.min(start + PAGE_FUNDING_HOURS * HOUR_MS, to);
      const query = new URLSearchParams({
        market_id: String(market_id),
        resolution: "1h",
        start_timestamp: String(Math.floor(start / 1000)),
        end_timestamp: String(Math.floor(end / 1000)),
        count_back: "0",
      });
      const body = await this.get<{ fundings?: FundingRow[] }>(`/fundings?${query}`, "history");
      for (const row of body.fundings ?? []) {
        const time = row.timestamp * 1000;
        if (time <= from || time > to) continue;
        rates.set(time, (Number(row.rate) / 100) * (row.direction === "short" ? -1 : 1));
      }
    }
    return [...rates].map(([time, rate]) => ({ time, rate })).sort((a, b) => a.time - b.time);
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
      this.details = this.get<{ order_book_details?: OrderBookDetail[] }>(
        "/orderBookDetails",
        "live"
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
