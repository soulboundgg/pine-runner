// SPDX-License-Identifier: AGPL-3.0-only
// Messages between the HTTP server and the worker threads.
import type {
  BacktestRequest,
  BacktestResult,
  CompileRequest,
  CompileResult,
  ErrorCode,
  RunRequest,
  RunResult,
} from "./protocol.ts";

export type Job =
  | { kind: "compile"; payload: CompileRequest }
  | { kind: "backtest"; payload: BacktestRequest }
  | { kind: "run"; payload: RunRequest };

export type JobResult = CompileResult | BacktestResult | RunResult;

export type CandleSeries = { symbol: string; timeframe: string; from: number };

export type JobRunMeta = {
  marketDataMs: number;
  runMs: number;
  bars: number;
  cacheHits: number;
  cacheMisses: number;
  series?: CandleSeries[];
};

export type TimedJobResult = {
  result: JobResult;
  queueMs: number;
  meta?: JobRunMeta;
};

export type JobRequestMessage = { id: number; job: Job };

export type JobResponseMessage =
  | { id: number; ok: true; result: JobResult; meta?: JobRunMeta }
  | { id: number; ok: false; error: { code: ErrorCode; message: string } };
