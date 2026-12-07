// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { BacktestJobs, type RunJob } from "../src/backtest-jobs.ts";
import type { TimedJobResult } from "../src/jobs.ts";
import { PoolError } from "../src/pool.ts";
import type { BacktestRequest } from "../src/protocol.ts";

const payload = {
  source: "//@version=5\nstrategy('x')\n",
  venue: "lighter",
  symbol: "BTC",
  timeframe: "15",
  from: 1_790_000_000_000,
} as BacktestRequest;

type Controlled = {
  start: () => void;
  resolve: (value: TimedJobResult) => void;
  reject: (error: Error) => void;
};

function controlledRunner() {
  const calls: Controlled[] = [];
  const run: RunJob = (_job, hooks) =>
    new Promise<TimedJobResult>((resolve, reject) => {
      calls.push({ start: hooks.onStart, resolve, reject });
    });
  return { run, calls };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const done = { result: { ok: true, metrics: { closedTrades: 3 } }, queueMs: 0 } as TimedJobResult;

describe("BacktestJobs", () => {
  it("moves a job from queued to running to completed and returns its result", async () => {
    const { run, calls } = controlledRunner();
    let clock = 1_000;
    const jobs = new BacktestJobs(run, { ttlMs: 60_000, maxJobs: 4, now: () => clock });
    const started = jobs.start(payload);
    expect(started).toMatchObject({ ok: true, status: "queued", startedAt: null });

    clock = 2_000;
    calls[0]?.start();
    expect(jobs.get(started.jobId)).toMatchObject({ status: "running", startedAt: 2_000 });

    clock = 5_000;
    calls[0]?.resolve(done);
    await flush();
    expect(jobs.get(started.jobId)).toMatchObject({
      status: "completed",
      finishedAt: 5_000,
      result: { metrics: { closedTrades: 3 } },
    });
  });

  it("reports the engine's error code when a job fails", async () => {
    const { run, calls } = controlledRunner();
    const jobs = new BacktestJobs(run, { ttlMs: 60_000, maxJobs: 4 });
    const { jobId } = jobs.start(payload);
    calls[0]?.reject(new PoolError("timeout", "script ran longer than 240000 ms"));
    await flush();
    expect(jobs.get(jobId)).toMatchObject({
      status: "failed",
      error: { code: "timeout", message: "script ran longer than 240000 ms" },
    });
  });

  it("forgets finished jobs after the TTL and unknown ids", async () => {
    const { run, calls } = controlledRunner();
    let clock = 0;
    const jobs = new BacktestJobs(run, { ttlMs: 1_000, maxJobs: 4, now: () => clock });
    const { jobId } = jobs.start(payload);
    calls[0]?.resolve(done);
    await flush();
    clock = 999;
    expect(jobs.get(jobId)).not.toBeNull();
    clock = 1_000;
    expect(jobs.get(jobId)).toBeNull();
    expect(jobs.get("00000000-0000-0000-0000-000000000000")).toBeNull();
  });

  it("makes room by dropping finished jobs, and refuses when every slot is busy", async () => {
    const { run, calls } = controlledRunner();
    const jobs = new BacktestJobs(run, { ttlMs: 60_000, maxJobs: 2 });
    const first = jobs.start(payload);
    jobs.start(payload);
    expect(() => jobs.start(payload)).toThrow(PoolError);

    calls[0]?.resolve(done);
    await flush();
    const third = jobs.start(payload);
    expect(third.status).toBe("queued");
    expect(jobs.get(first.jobId)).toBeNull();
  });
});
