// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it } from "vitest";
import type { Job } from "../src/jobs.ts";
import { PoolError, WorkerPool } from "../src/pool.ts";

const workerUrl = new URL("./fixtures/fake-worker.mjs", import.meta.url);
const job = (source: string): Job => ({ kind: "compile", payload: { source } });

let pool: WorkerPool | null = null;
afterEach(async () => {
  await pool?.close();
  pool = null;
});

function makePool(overrides: { size?: number; timeoutMs?: number; maxQueue?: number } = {}) {
  pool = new WorkerPool({
    workerUrl,
    size: 1,
    timeoutMs: 300,
    maxHeapMb: 128,
    maxQueue: 8,
    ...overrides,
  });
  return pool;
}

async function codeOf(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    return error instanceof PoolError ? error.code : "other";
  }
}

describe("WorkerPool", () => {
  it("runs jobs", async () => {
    expect(await makePool().run(job("hello"))).toEqual({ echo: "hello" });
  });

  it("kills a runaway job at the timeout and keeps serving", async () => {
    const p = makePool();
    expect(await codeOf(p.run(job("spin")))).toBe("timeout");
    expect(await p.run(job("after"))).toEqual({ echo: "after" });
  });

  it("replaces a crashed thread", async () => {
    const p = makePool();
    expect(await codeOf(p.run(job("boom")))).toBe("internal");
    expect(await p.run(job("after"))).toEqual({ echo: "after" });
  });

  it("queues behind a busy thread and refuses past the queue limit", async () => {
    const p = makePool({ maxQueue: 1, timeoutMs: 200 });
    const spinning = p.run(job("spin"));
    const queued = p.run(job("queued"));
    expect(await codeOf(p.run(job("rejected")))).toBe("busy");
    expect(await codeOf(spinning)).toBe("timeout");
    expect(await queued).toEqual({ echo: "queued" });
  });
});
