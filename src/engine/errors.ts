// SPDX-License-Identifier: AGPL-3.0-only
import type { ErrorCode } from "../protocol.ts";

/** An expected failure with a code callers can act on (e.g. mark a script unsupported). */
export class EngineError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string
  ) {
    super(message);
    this.name = "EngineError";
  }
}

const PATTERNS: Array<{ code: ErrorCode; test: RegExp }> = [
  { code: "unsupported_version", test: /Unsupported Pine Script version/i },
  { code: "missing_version", test: /version marker required/i },
  {
    code: "transpile_failed",
    test: /Failed to transpile|ClosedWorldViolation|Unresolved Pine Script import|Undeclared identifier|not available in Pine scripts/i,
  },
];

/** Classify an error thrown while transpiling or running a script. */
export function classifyScriptError(error: unknown, fallback: ErrorCode): EngineError {
  if (error instanceof EngineError) return error;
  const message =
    error instanceof Error
      ? `${error.name === "Error" ? "" : `${error.name}: `}${error.message}`
      : String(error);
  const match = PATTERNS.find((pattern) => pattern.test.test(message));
  return new EngineError(match?.code ?? fallback, firstLine(message));
}

function firstLine(message: string): string {
  const line = message.split("\n")[0] ?? message;
  return line.length > 500 ? `${line.slice(0, 500)}…` : line;
}
