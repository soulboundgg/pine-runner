// SPDX-License-Identifier: AGPL-3.0-only
import type { Mark } from "../protocol.ts";
import type { FundingRate } from "./providers/types.ts";
import { timeframeMs } from "./timeframes.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// All divide a UTC day, so every day has a mark at 00:00.
const MARK_STEPS = [HOUR, 4 * HOUR, DAY];
const MAX_MARKS = 400;

type Candle = { openTime: number; close: number };

function markStep(chartStep: number, spanMs: number): number {
  const fits = MARK_STEPS.find((step) => step % chartStep === 0 && spanMs / step <= MAX_MARKS);
  return fits ?? DAY;
}

/** Funding as a running total per unit held long, in quote currency. */
export class FundingIndex {
  private readonly times: number[] = [];
  private readonly totals: number[] = [];

  constructor(rates: readonly FundingRate[], candles: readonly Candle[], chartStep: number) {
    let total = 0;
    let next = 0;
    let price = candles[0]?.close ?? 0;
    for (const { time, rate } of rates) {
      for (let candle = candles[next]; candle && candle.openTime + chartStep <= time; ) {
        price = candle.close;
        next += 1;
        candle = candles[next];
      }
      total += rate * price;
      this.times.push(time);
      this.totals.push(total);
    }
  }

  get payments(): number {
    return this.times.length;
  }

  at(time: number): number {
    let lo = 0;
    let hi = this.times.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((this.times[mid] as number) <= time) lo = mid + 1;
      else hi = mid;
    }
    return lo === 0 ? 0 : (this.totals[lo - 1] as number);
  }
}

export function priceMarks(
  candles: readonly Candle[],
  timeframe: string,
  from: number,
  funding: FundingIndex | null
): Mark[] {
  const chartStep = timeframeMs(timeframe);
  const traded = candles.filter((candle) => candle.openTime >= from);
  const lastCandle = traded.at(-1);
  if (!lastCandle) return [];
  const step = markStep(chartStep, lastCandle.openTime + chartStep - from);
  const marks: Mark[] = [];
  for (const candle of traded) {
    const time = candle.openTime + chartStep;
    if (time % step !== 0 && candle !== lastCandle) continue;
    marks.push({ time, close: candle.close, fundingIndex: funding?.at(time) ?? 0 });
  }
  return marks;
}
