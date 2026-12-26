// SPDX-License-Identifier: AGPL-3.0-only
// Fixed-size pool of worker threads, one job per thread. A job that outlives its
// timeout (or a thread that dies, e.g. out of memory) gets its thread terminated
// and replaced; the caller receives a `timeout` / `internal` error.
import { MessageChannel, Worker } from "node:worker_threads";
import type { DataBudgets } from "./engine/backtest.ts";
import type {
  Job,
  JobRequestMessage,
  JobResponseMessage,
  JobResult,
  TimedJobResult,
} from "./jobs.ts";
import { attachMarketCacheHost, type SharedMarketCache } from "./market-cache.ts";
import type { ErrorCode } from "./protocol.ts";

export class PoolError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string
  ) {
    super(message);
    this.name = "PoolError";
  }
}

export type PoolOptions = {
  workerUrl: URL;
  size: number;
  timeoutMs: number;
  maxHeapMb: number;
  maxQueue: number;
  marketCache?: SharedMarketCache;
  budgets?: DataBudgets;
};

type Pending = {
  id: number;
  job: Job;
  enqueuedAt: number;
  onStart?: () => void;
  resolve: (result: TimedJobResult) => void;
  reject: (error: Error) => void;
};

type Slot = {
  worker: Worker;
  closePort: (() => void) | null;
  current: (Pending & { queueMs: number; timer: NodeJS.Timeout }) | null;
};

export class WorkerPool {
  private readonly slots: Slot[] = [];
  private readonly queue: Pending[] = [];
  private nextId = 1;
  private closed = false;

  constructor(private readonly options: PoolOptions) {
    for (let index = 0; index < options.size; index += 1) this.slots.push(this.spawn());
  }

  get stats() {
    return {
      size: this.slots.length,
      busy: this.slots.filter((slot) => slot.current).length,
      queued: this.queue.length,
    };
  }

  async run(job: Job): Promise<JobResult> {
    return (await this.runTimed(job)).result;
  }

  /** `onStart` runs when a thread picks the job up, after any time in the queue. */
  runTimed(job: Job, hooks: { onStart?: () => void } = {}): Promise<TimedJobResult> {
    if (this.closed) return Promise.reject(new PoolError("internal", "pool is shut down"));
    if (this.queue.length >= this.options.maxQueue) {
      return Promise.reject(new PoolError("busy", "too many queued jobs; retry later"));
    }
    return new Promise<TimedJobResult>((resolve, reject) => {
      this.queue.push({
        id: this.nextId++,
        job,
        enqueuedAt: Date.now(),
        onStart: hooks.onStart,
        resolve,
        reject,
      });
      this.dispatch();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const pending of this.queue.splice(0))
      pending.reject(new PoolError("internal", "pool is shut down"));
    await Promise.all(
      this.slots.map(async (slot) => {
        this.failCurrent(slot, new PoolError("internal", "pool is shut down"));
        slot.closePort?.();
        await slot.worker.terminate();
      })
    );
  }

  private spawn(): Slot {
    let closePort: (() => void) | null = null;
    const workerOptions: ConstructorParameters<typeof Worker>[1] = {
      resourceLimits: { maxOldGenerationSizeMb: this.options.maxHeapMb },
    };
    const { budgets } = this.options;
    workerOptions.workerData = { budgets };
    if (this.options.marketCache) {
      const { port1, port2 } = new MessageChannel();
      closePort = attachMarketCacheHost(port1, this.options.marketCache);
      workerOptions.workerData = { budgets, marketCachePort: port2 };
      workerOptions.transferList = [port2];
    }
    const worker = new Worker(this.options.workerUrl, workerOptions);
    const slot: Slot = { worker, closePort, current: null };
    worker.on("message", (message: JobResponseMessage) => this.onMessage(slot, message));
    worker.on("error", (error) =>
      this.replace(slot, new PoolError("internal", `worker crashed: ${error.message}`))
    );
    worker.on("exit", (code) => {
      if (this.closed) return;
      this.replace(slot, new PoolError("internal", `worker exited with code ${code}`));
    });
    return slot;
  }

  private dispatch(): void {
    const now = Date.now();
    for (const slot of this.slots) {
      if (slot.current) continue;
      const next = this.takeNext();
      if (!next) return;
      const timer = setTimeout(() => {
        this.replace(
          slot,
          new PoolError("timeout", `script ran longer than ${this.options.timeoutMs} ms`)
        );
      }, this.options.timeoutMs);
      slot.current = { ...next, queueMs: Math.max(0, now - next.enqueuedAt), timer };
      slot.worker.postMessage({ id: next.id, job: next.job } satisfies JobRequestMessage);
      next.onStart?.();
    }
  }

  /**
   * Live runs and compiles go ahead of backtests, which can hold a thread for most
   * of their timeout, so one thread is always kept for the others.
   */
  private takeNext(): Pending | undefined {
    const urgent = this.queue.findIndex(({ job }) => job.kind !== "backtest");
    if (urgent !== -1) return this.queue.splice(urgent, 1)[0];
    const backtests = this.slots.filter((slot) => slot.current?.job.kind === "backtest").length;
    if (backtests >= Math.max(1, this.slots.length - 1)) return undefined;
    return this.queue.shift();
  }

  private onMessage(slot: Slot, message: JobResponseMessage): void {
    const current = slot.current;
    if (!current || current.id !== message.id) return;
    clearTimeout(current.timer);
    slot.current = null;
    if (message.ok) {
      current.resolve({ result: message.result, queueMs: current.queueMs, meta: message.meta });
    } else {
      current.reject(new PoolError(message.error.code, message.error.message));
    }
    this.dispatch();
  }

  private failCurrent(slot: Slot, error: Error): void {
    const current = slot.current;
    if (!current) return;
    clearTimeout(current.timer);
    slot.current = null;
    current.reject(error);
  }

  /** Terminate a slot's thread (if alive), fail its job, and start a fresh thread. */
  private replace(slot: Slot, error: Error): void {
    const index = this.slots.indexOf(slot);
    if (index === -1) return;
    this.failCurrent(slot, error);
    slot.worker.removeAllListeners();
    slot.closePort?.();
    void slot.worker.terminate();
    if (this.closed) return;
    this.slots[index] = this.spawn();
    this.dispatch();
  }
}
