// SPDX-License-Identifier: AGPL-3.0-only
// Loads a live run's candles into the shared cache before the run takes a worker
// thread. A venue's rate limit can hold a download for up to a minute, and a
// thread that waits for it delays every other market's runs too.
import { EngineError } from "./engine/errors.ts";
import { symbolFromTickerId } from "./engine/providers/base.ts";
import { runIdentity } from "./engine/run-identity.ts";
import { canonicalTimeframe, lastClosedBarOpen } from "./engine/timeframes.ts";
import type { CandleSeries } from "./jobs.ts";
import type { SharedMarketCache } from "./market-cache.ts";
import type { RunRequest } from "./protocol.ts";

export class LiveCandles {
  /** Which series each script asked for last time: only running it reveals `request.security`. */
  private readonly known = new Map<string, CandleSeries[]>();

  constructor(
    private readonly cache: SharedMarketCache,
    private readonly timeoutMs: number,
    private readonly maxScripts = 1024
  ) {}

  remember(request: RunRequest, series: CandleSeries[]): void {
    const key = runIdentity(request);
    this.known.delete(key);
    this.known.set(key, series);
    const oldest = this.known.keys().next().value;
    if (this.known.size > this.maxScripts && oldest) this.known.delete(oldest);
  }

  /** False when the venue has not published the run's last candle yet. */
  async load(request: RunRequest): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new EngineError("timeout", `candles took longer than ${this.timeoutMs} ms`)),
        this.timeoutMs
      );
    });
    try {
      return await Promise.race([this.loadAll(request), timeout]);
    } catch (error) {
      if (error instanceof EngineError) throw error;
      throw new EngineError(
        "market_data_failed",
        error instanceof Error ? error.message : String(error)
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async loadAll(request: RunRequest): Promise<boolean> {
    const { venue, until } = request;
    const symbol = symbolFromTickerId(request.symbol);
    const chartTimeframe = canonicalTimeframe(request.timeframe);
    const others = (this.known.get(runIdentity(request)) ?? []).filter(
      (series) => series.symbol !== symbol || series.timeframe !== chartTimeframe
    );
    const [chart] = await Promise.all([
      this.cache.getBars(venue, symbol, request.timeframe, request.from, until, true),
      this.cache.getMarket(venue, symbol),
      ...others.map((series) =>
        this.cache.getBars(venue, series.symbol, series.timeframe, series.from, until, true)
      ),
    ]);
    return chart.bars.at(-1)?.openTime === lastClosedBarOpen(request.timeframe, until);
  }
}
