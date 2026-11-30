// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic random-walk candles for any timeframe. Used to dry-run a script
// at compile time without touching a venue, and in tests.
import { firstBarOpenFrom, SUPPORTED_TIMEFRAMES, timeframeMs } from "../timeframes.ts";
import { type Bar, VenueProvider } from "./base.ts";
import type { HistoryWindow, MarketSpec } from "./types.ts";

export class SyntheticProvider extends VenueProvider {
  protected readonly nativeTimeframes: readonly string[] = SUPPORTED_TIMEFRAMES;
  constructor(
    window: HistoryWindow,
    private readonly seed = 42
  ) {
    super("synthetic", window);
  }

  protected async fetchBars(
    symbol: string,
    timeframe: string,
    from: number,
    to: number
  ): Promise<Bar[]> {
    const step = timeframeMs(timeframe);
    const scale = symbolScale(symbol);
    const bars: Bar[] = [];
    const first = firstBarOpenFrom(timeframe, from);
    for (let openTime = first; openTime + step <= to; openTime += step) {
      bars.push(syntheticBar(openTime, step, this.seed, scale));
    }
    return bars;
  }

  protected async fetchMarket(symbol: string): Promise<MarketSpec> {
    return { symbol, base: symbol, quote: "USD", tickSize: 0.1, qtyStep: 0.00001 };
  }
}

// Each symbol gets its own price level so request.security on another symbol is
// distinguishable: BTC trades around 50,000, any other symbol at a fixed fraction.
function symbolScale(symbol: string): number {
  if (symbol === "BTC") return 1;
  let hash = 0;
  for (const char of symbol) hash = (hash * 31 + char.charCodeAt(0)) % 1000;
  return 0.02 + hash / 10_000;
}

// Price is a pure function of time, so every timeframe sees the same market:
// a slow sine trend plus deterministic noise around 50,000.
function priceAt(timeMs: number, seed: number): number {
  const hours = timeMs / 3_600_000;
  const trend = Math.sin(hours / 50) * 4000 + Math.sin(hours / 9) * 900;
  return 50_000 + trend + noise(Math.floor(timeMs / 60_000), seed) * 120;
}

function syntheticBar(openTime: number, step: number, seed: number, scale: number): Bar {
  const samples = 8;
  const prices = Array.from(
    { length: samples + 1 },
    (_, i) => priceAt(openTime + (step * i) / samples, seed) * scale
  );
  const open = round1(prices[0] as number);
  const close = round1(prices[samples] as number);
  return {
    openTime,
    open,
    close,
    high: round1(Math.max(...prices)),
    low: round1(Math.min(...prices)),
    volume: 100 + Math.abs(noise(openTime, seed + 1)) * 50,
  };
}

function noise(n: number, seed: number): number {
  const x = Math.sin(n * 12.9898 + seed * 78.233) * 43758.5453;
  return (x - Math.floor(x)) * 2 - 1;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}
