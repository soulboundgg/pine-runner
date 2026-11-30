// SPDX-License-Identifier: AGPL-3.0-only
// Pine timeframe strings ("15", "60", "1D", ...) and their bar lengths.
// Every venue here is a 24/7 crypto market, so a bar's close is open + length.

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const TIMEFRAME_MS: Record<string, number> = {
  "1": MINUTE,
  "3": 3 * MINUTE,
  "5": 5 * MINUTE,
  "15": 15 * MINUTE,
  "30": 30 * MINUTE,
  "60": 60 * MINUTE,
  "120": 120 * MINUTE,
  "240": 240 * MINUTE,
  "480": 480 * MINUTE,
  "720": 720 * MINUTE,
  "1D": DAY,
  "1W": 7 * DAY,
};

const ALIASES: Record<string, string> = {
  D: "1D",
  W: "1W",
  "1H": "60",
  "2H": "120",
  "4H": "240",
  "8H": "480",
  "12H": "720",
};

/** Canonical Pine timeframe ("D" → "1D", "4h" → "240"), or null if unsupported. */
export function canonicalTimeframe(timeframe: string): string | null {
  const upper = String(timeframe).trim().toUpperCase();
  const canonical = ALIASES[upper] ?? upper;
  if (!(canonical in TIMEFRAME_MS)) return null;
  return canonical;
}

export function timeframeMs(timeframe: string): number {
  const canonical = canonicalTimeframe(timeframe);
  if (!canonical) throw new Error(`unsupported timeframe "${timeframe}"`);
  return TIMEFRAME_MS[canonical] as number;
}

// The Unix epoch fell on a Thursday; TradingView weeks open Monday 00:00 UTC.
const WEEK_OFFSET_MS = 4 * DAY;

/** Where a timeframe's bar grid starts relative to the epoch. */
export function barOffsetMs(timeframe: string): number {
  return canonicalTimeframe(timeframe) === "1W" ? WEEK_OFFSET_MS : 0;
}

/** Open time of the bar that contains `atMs`. */
export function barOpenAt(timeframe: string, atMs: number): number {
  const step = timeframeMs(timeframe);
  const offset = barOffsetMs(timeframe);
  return Math.floor((atMs - offset) / step) * step + offset;
}

/** Open time of the first bar that opens at or after `atMs`. */
export function firstBarOpenFrom(timeframe: string, atMs: number): number {
  const open = barOpenAt(timeframe, atMs);
  return open === atMs ? open : open + timeframeMs(timeframe);
}

/** Open time of the last bar that has fully closed at or before `atMs`. */
export function lastClosedBarOpen(timeframe: string, atMs: number): number {
  return barOpenAt(timeframe, atMs) - timeframeMs(timeframe);
}

export const SUPPORTED_TIMEFRAMES = Object.keys(TIMEFRAME_MS);
