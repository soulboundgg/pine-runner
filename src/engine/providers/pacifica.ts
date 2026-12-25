// SPDX-License-Identifier: AGPL-3.0-only
// Pacifica perps: GET /kline (public), GET /info for tick_size / lot_size.
// Rate limit: 1000 credits / 60 s per IP, and every /kline call costs 120 credits
// whatever its size, so pages are as large as Pacifica allows (4000 candles).
// PACIFICA_API_CONFIG_KEY (sent as PF-API-KEY, as the app does server-side)
// raises the limit. GET /funding_rate/history pages back from the newest payment.
import type { SharedMarketCache } from "../../market-cache.ts";
import { timeframeMs } from "../timeframes.ts";
import { type Bar, fetchJson, sleep, VenueProvider } from "./base.ts";
import type { FundingRate, HistoryWindow, MarketSpec } from "./types.ts";

const DEFAULT_REST = "https://api.pacifica.fi/api/v1";
const PAGE_BARS = 4000;
const PAGE_FUNDING = 4000;
const MAX_FUNDING_PAGES = 10;
const MINUTE_MS = 60_000;
const KLINE_CREDITS = 120;
// Shares of the rate limit left for live runs, which need one page each.
const LONG_HISTORY_RESERVE = 0.25;
const FINER_CANDLES_RESERVE = 0.5;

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
type FundingRow = { funding_rate: string; created_at: number };
type InfoRow = { symbol: string; tick_size: string; lot_size: string };

export class PacificaProvider extends VenueProvider {
  protected readonly nativeTimeframes = Object.keys(INTERVALS);
  // Every request costs the same; 480 * 8 stays aligned with every chart timeframe.
  protected override readonly blockBars = 3840;
  override readonly maxBlocks = 12;
  private credits: { left: number; limit: number; resetAt: number } | null = null;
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

  /** From the last response, e.g. `"credits";r=910;t=38` of `q=1000`. */
  private readonly noteCredits = ({ headers }: Response) => {
    const left = /;\s*r=(\d+)/.exec(headers.get("ratelimit") ?? "")?.[1];
    const reset = /;\s*t=(\d+)/.exec(headers.get("ratelimit") ?? "")?.[1];
    const limit = /;\s*q=(\d+)/.exec(headers.get("ratelimit-policy") ?? "")?.[1];
    if (!left || !reset || !limit) return;
    const resetAt = Date.now() + Number(reset) * 1000;
    this.credits = { left: Number(left), limit: Number(limit), resetAt };
  };

  protected override async spareCapacity(reserve = FINER_CANDLES_RESERVE): Promise<void> {
    while (this.credits && Date.now() < this.credits.resetAt) {
      const { left, limit, resetAt } = this.credits;
      if (left - KLINE_CREDITS >= limit * reserve) {
        // Counted now, so blocks requested together don't see the same credits.
        this.credits.left -= KLINE_CREDITS;
        return;
      }
      await sleep(resetAt - Date.now() + 250);
    }
  }

  protected async fetchBars(
    symbol: string,
    timeframe: string,
    from: number,
    to: number,
    live = false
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
      if (!live && start > from) await this.spareCapacity(LONG_HISTORY_RESERVE);
      const body = await fetchJson<{ success: boolean; data?: KlineRow[] }>(
        `${this.restUrl}/kline?${query}`,
        "pacifica",
        this.headers,
        this.noteCredits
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

  protected override async fetchFunding(
    symbol: string,
    from: number,
    to: number
  ): Promise<FundingRate[]> {
    const rates: FundingRate[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_FUNDING_PAGES; page += 1) {
      const query = new URLSearchParams({ symbol, limit: String(PAGE_FUNDING) });
      if (cursor) query.set("cursor", cursor);
      const body = await fetchJson<{
        data?: FundingRow[];
        next_cursor?: string;
        has_more?: boolean;
      }>(`${this.restUrl}/funding_rate/history?${query}`, "pacifica", this.headers);
      const rows = body.data ?? [];
      let oldest = Number.POSITIVE_INFINITY;
      for (const row of rows) {
        // Payments are recorded a second or two after their hour.
        const time = Math.round(row.created_at / MINUTE_MS) * MINUTE_MS;
        oldest = Math.min(oldest, time);
        if (time > from && time <= to) rates.push({ time, rate: Number(row.funding_rate) });
      }
      cursor = body.next_cursor;
      if (!rows.length || oldest <= from || !body.has_more || !cursor) break;
    }
    return rates.sort((a, b) => a.time - b.time);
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
