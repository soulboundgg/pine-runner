// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import type { RunRequest, RunResult } from "../protocol.ts";
import { EngineError } from "./errors.ts";
import { timeframeMs } from "./timeframes.ts";
import { ENGINE } from "./version.ts";

export function runIdentity(request: RunRequest): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        source: request.source,
        inputs: Object.entries(request.inputs ?? {}).sort(([a], [b]) => a.localeCompare(b)),
        venue: request.venue,
        symbol: request.symbol,
        timeframe: request.timeframe,
        from: request.from,
        tradeFrom: request.tradeFrom,
        higherTimeframeFrom: request.higherTimeframeFrom ?? request.from - 730 * 86_400_000,
        engineVersion: request.engineVersion,
        ...(request.costs ? { costs: request.costs } : {}),
      })
    )
    .digest("hex");
}

/** The answer while the venue has not published the run's last candle. */
export function notReadyRun(request: RunRequest): RunResult {
  return {
    ok: true,
    ready: false,
    identity: runIdentity(request),
    until: request.until,
    cursor: request.cursor,
    newActions: [],
    openOrders: [],
    position: null,
    checks: null,
    engine: ENGINE,
  };
}

export function validateRunWindow(request: RunRequest, now = Date.now()): void {
  const step = timeframeMs(request.timeframe);
  if (request.engineVersion !== ENGINE.version)
    throw new EngineError("bad_request", "Pine engine version changed; revalidation is required");
  if (
    [request.from, request.tradeFrom, request.until, request.cursor].some(
      (time) => time % step !== 0
    ) ||
    request.from > request.tradeFrom ||
    request.tradeFrom > request.cursor ||
    request.cursor > request.until ||
    request.until > Math.floor(now / step) * step
  ) {
    throw new EngineError("bad_request", "invalid or unaligned live history window/cursor");
  }
}
