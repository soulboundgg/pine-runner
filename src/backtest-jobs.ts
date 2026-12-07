// SPDX-License-Identifier: AGPL-3.0-only
// Background backtests. `POST /v1/backtest` holds the request open for the whole
// run, which long windows outlast. A job starts the same backtest and returns an
// id at once; the caller polls for its status and result.
//
// Jobs run on their own worker pool with a longer timeout, so long backtests
// never take the threads that serve live `/v1/run` candles. Jobs live in memory
// only: a restart loses them and callers start again. Finished jobs are kept for
// a TTL so a caller that polls late still gets the result.
import { randomUUID } from "node:crypto";
import type { Job, TimedJobResult } from "./jobs.ts";
import { PoolError } from "./pool.ts";
import type { BacktestRequest, BacktestResult, ErrorCode } from "./protocol.ts";

export type BacktestJobStatus = "queued" | "running" | "completed" | "failed";

export type BacktestJobView = {
  ok: true;
  jobId: string;
  status: BacktestJobStatus;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  result?: BacktestResult;
  error?: { code: ErrorCode; message: string };
};

type JobEntry = Omit<BacktestJobView, "ok">;

export type RunJob = (job: Job, hooks: { onStart: () => void }) => Promise<TimedJobResult>;

export type BacktestJobsOptions = {
  /** How long a finished job's result stays available. */
  ttlMs: number;
  /** Jobs held at once (queued, running and finished). */
  maxJobs: number;
  now?: () => number;
};

export class BacktestJobs {
  private readonly jobs = new Map<string, JobEntry>();
  private readonly now: () => number;

  constructor(
    private readonly runJob: RunJob,
    private readonly options: BacktestJobsOptions
  ) {
    this.now = options.now ?? Date.now;
  }

  get stats() {
    const counts = { queued: 0, running: 0, completed: 0, failed: 0 };
    for (const job of this.jobs.values()) counts[job.status] += 1;
    return counts;
  }

  start(payload: BacktestRequest, onSettled?: (job: BacktestJobView) => void): BacktestJobView {
    this.evictExpired();
    if (this.jobs.size >= this.options.maxJobs) this.evictOldestFinished();
    if (this.jobs.size >= this.options.maxJobs) {
      throw new PoolError("busy", "too many backtest jobs in progress; retry later");
    }
    const entry: JobEntry = {
      jobId: randomUUID(),
      status: "queued",
      createdAt: this.now(),
      startedAt: null,
      finishedAt: null,
    };
    this.jobs.set(entry.jobId, entry);
    const onStart = () => {
      entry.status = "running";
      entry.startedAt = this.now();
    };
    this.runJob({ kind: "backtest", payload }, { onStart })
      .then((timed) => {
        entry.status = "completed";
        entry.result = timed.result as BacktestResult;
      })
      .catch((error: unknown) => {
        entry.status = "failed";
        entry.error = toJobError(error);
      })
      .finally(() => {
        entry.finishedAt = this.now();
        onSettled?.(view(entry));
      });
    return view(entry);
  }

  get(jobId: string): BacktestJobView | null {
    this.evictExpired();
    const entry = this.jobs.get(jobId);
    return entry ? view(entry) : null;
  }

  private evictExpired(): void {
    const cutoff = this.now() - this.options.ttlMs;
    for (const [id, job] of this.jobs) {
      if (job.finishedAt !== null && job.finishedAt <= cutoff) this.jobs.delete(id);
    }
  }

  private evictOldestFinished(): void {
    for (const [id, job] of this.jobs) {
      if (job.finishedAt === null) continue;
      this.jobs.delete(id);
      return;
    }
  }
}

function view(entry: JobEntry): BacktestJobView {
  return { ok: true, ...entry };
}

function toJobError(error: unknown): { code: ErrorCode; message: string } {
  const coded = error as { code?: unknown; message?: unknown };
  const hasCode = error instanceof Error && typeof coded.code === "string" && coded.code.length > 0;
  if (hasCode) return { code: coded.code as ErrorCode, message: String(coded.message) };
  return { code: "internal", message: error instanceof Error ? error.message : String(error) };
}
