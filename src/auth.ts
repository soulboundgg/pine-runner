// SPDX-License-Identifier: AGPL-3.0-only
// Request signing. Wire-compatible with the HMAC scheme callers already use for
// other internal services: hex HMAC-SHA256 over
//   `${timestamp}\n${METHOD}\n${path}\n${sha256hex(body)}`
// with the timestamp (epoch ms) accepted within ±60 s. Self-contained: no code
// from callers lives in this repository.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { PINE_RUNNER_SIGNATURE_HEADER, PINE_RUNNER_TIMESTAMP_HEADER } from "./protocol.ts";

export const MAX_SKEW_MS = 60_000;

export type AuthResult = { ok: true } | { ok: false; reason: string };

type SignInput = { secret: string; method: string; path: string; body: string };

function signature(input: SignInput & { timestamp: string }): string {
  const bodyHash = createHash("sha256").update(input.body, "utf8").digest("hex");
  const payload = `${input.timestamp}\n${input.method.toUpperCase()}\n${input.path}\n${bodyHash}`;
  return createHmac("sha256", input.secret).update(payload, "utf8").digest("hex");
}

/** Headers a caller attaches to a signed request. */
export function signPineRunnerRequest(
  input: SignInput & { nowMs?: number }
): Record<string, string> {
  const timestamp = String(input.nowMs ?? Date.now());
  return {
    [PINE_RUNNER_TIMESTAMP_HEADER]: timestamp,
    [PINE_RUNNER_SIGNATURE_HEADER]: signature({ ...input, timestamp }),
  };
}

export function verifyPineRunnerRequest(
  input: SignInput & { headers: Headers; nowMs?: number }
): AuthResult {
  if (!input.secret) return { ok: false, reason: "secret_not_configured" };
  const timestamp = input.headers.get(PINE_RUNNER_TIMESTAMP_HEADER);
  const provided = input.headers.get(PINE_RUNNER_SIGNATURE_HEADER);
  if (!timestamp || !provided) return { ok: false, reason: "missing_signature" };
  const timestampMs = Number(timestamp);
  if (!Number.isFinite(timestampMs)) return { ok: false, reason: "bad_timestamp" };
  if (Math.abs((input.nowMs ?? Date.now()) - timestampMs) > MAX_SKEW_MS) {
    return { ok: false, reason: "stale_timestamp" };
  }
  const expected = Buffer.from(signature({ ...input, timestamp }), "utf8");
  const actual = Buffer.from(provided.toLowerCase(), "utf8");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return { ok: false, reason: "bad_signature" };
  }
  return { ok: true };
}
