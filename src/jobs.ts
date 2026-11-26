// SPDX-License-Identifier: AGPL-3.0-only
// Messages between the HTTP server and the worker threads.
import type {
  BacktestRequest,
  BacktestResult,
  CompileRequest,
  CompileResult,
  ErrorCode,
} from "./protocol.ts";

export type Job =
  | { kind: "compile"; payload: CompileRequest }
  | { kind: "backtest"; payload: BacktestRequest };

export type JobResult = CompileResult | BacktestResult;

export type JobRequestMessage = { id: number; job: Job };

export type JobResponseMessage =
  | { id: number; ok: true; result: JobResult }
  | { id: number; ok: false; error: { code: ErrorCode; message: string } };
