// SPDX-License-Identifier: AGPL-3.0-only
// Worker thread: runs one PineTS job at a time. The pool kills and replaces this
// thread when a job runs past its timeout or memory cap, since a synchronous
// runaway script cannot be interrupted from inside its own thread.
import { parentPort } from "node:worker_threads";
import { runBacktest } from "./engine/backtest.ts";
import { compileScript } from "./engine/compile.ts";
import { EngineError } from "./engine/errors.ts";
import { runPine } from "./engine/run.ts";
import { assertTradeWindowSupported } from "./engine/trade-window.ts";
import type { Job, JobRequestMessage, JobResponseMessage, JobResult } from "./jobs.ts";
import { RequestError } from "./protocol.ts";

assertTradeWindowSupported();

if (!parentPort) throw new Error("worker.ts must run as a worker thread");
const port = parentPort;

function runJob(job: Job): Promise<JobResult> {
  if (job.kind === "compile") return compileScript(job.payload);
  if (job.kind === "run") return runPine(job.payload);
  return runBacktest(job.payload);
}

function toErrorMessage(id: number, error: unknown): JobResponseMessage {
  if (error instanceof EngineError || error instanceof RequestError) {
    return { id, ok: false, error: { code: error.code, message: error.message } };
  }
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[pine-runner] job ${id} failed:`, error instanceof Error ? error.stack : error);
  return {
    id,
    ok: false,
    error: { code: "internal", message: message.split("\n")[0] ?? "internal error" },
  };
}

port.on("message", async ({ id, job }: JobRequestMessage) => {
  try {
    const result = await runJob(job);
    port.postMessage({ id, ok: true, result } satisfies JobResponseMessage);
  } catch (error) {
    port.postMessage(toErrorMessage(id, error));
  }
});
