// SPDX-License-Identifier: AGPL-3.0-only
import { runIdentity, validateRunWindow } from "./engine/run-identity.ts";
import type { RunRequest, RunResult } from "./protocol.ts";
import { RequestError } from "./protocol.ts";

// Shared across all worker threads of this service process. It owns no agent
// subscriptions, schedule, cursor or trading state. Not-ready results/errors
// are never cached, so a late candle can be fetched on the next retry.
export class RunCache {
  private readonly entries = new Map<
    string,
    { promise: Promise<RunResult>; expires: number; bytes: number }
  >();
  private bytes = 0;
  constructor(
    private readonly maxEntries = 256,
    private readonly maxBytes = 8 * 1024 * 1024,
    private readonly ttlMs = 300_000
  ) {}
  private remove(key: string): void {
    this.bytes -= this.entries.get(key)?.bytes ?? 0;
    this.entries.delete(key);
  }
  private evictCompleted(): boolean {
    const candidate = [...this.entries].find(([, entry]) => Number.isFinite(entry.expires));
    if (!candidate) return false;
    this.remove(candidate[0]);
    return true;
  }

  async run(
    request: RunRequest,
    compute: (request: RunRequest) => Promise<RunResult>
  ): Promise<RunResult> {
    return (await this.runDetailed(request, compute)).result;
  }

  async runDetailed(
    request: RunRequest,
    compute: (request: RunRequest) => Promise<RunResult>
  ): Promise<{ result: RunResult; cacheHit: boolean }> {
    validateRunWindow(request);
    const key = `${runIdentity(request)}:${request.until}`;
    for (const [key, entry] of this.entries) {
      if (entry.expires <= Date.now()) this.remove(key);
    }
    let entry = this.entries.get(key);
    const cacheHit = Boolean(entry);
    if (!entry) {
      while (this.entries.size >= this.maxEntries) {
        if (!this.evictCompleted())
          throw new RequestError("busy", "live computation cache is full; retry shortly");
      }
      // The cached result contains every action from tradeFrom. Subscribers
      // each apply their own cursor after the shared work completes.
      const promise = Promise.resolve().then(() =>
        compute({ ...request, cursor: request.tradeFrom })
      );
      entry = { promise, expires: Number.POSITIVE_INFINITY, bytes: 0 };
      this.entries.set(key, entry);
      const ownEntry = entry;
      void promise.then(
        (result) => {
          if (!result.ready) {
            this.remove(key);
            return;
          }
          const bytes = Buffer.byteLength(JSON.stringify(result));
          while (this.bytes + bytes > this.maxBytes) {
            if (!this.evictCompleted()) {
              this.remove(key);
              return;
            }
          }
          ownEntry.bytes = bytes;
          this.bytes += bytes;
          ownEntry.expires = Date.now() + this.ttlMs;
        },
        () => {
          this.remove(key);
        }
      );
    } else {
      this.entries.delete(key);
      this.entries.set(key, entry);
    }
    const result = await entry.promise;
    if (!result.ready) return { result: { ...result, cursor: request.cursor }, cacheHit };
    return {
      cacheHit,
      result: {
        ...result,
        newActions: result.newActions.filter((action) => action.candleClose > request.cursor),
      },
    };
  }
}
