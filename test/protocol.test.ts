// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { signPineRunnerRequest, verifyPineRunnerRequest } from "../src/auth.ts";
import {
  MAX_SOURCE_BYTES,
  parseBacktestRequest,
  parseCompileRequest,
  RequestError,
} from "../src/protocol.ts";

const source = "//@version=5\nstrategy('x')\n";
const valid = { source, venue: "lighter", symbol: "btc", timeframe: "15", from: 1_790_000_000_000 };

function codeOf(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof RequestError ? error.code : "other";
  }
}

describe("request validation", () => {
  it("accepts a backtest request and normalizes symbol, timeframe and include", () => {
    const parsed = parseBacktestRequest({ ...valid, timeframe: "D" });
    expect(parsed).toMatchObject({
      symbol: "BTC",
      timeframe: "1D",
      include: { fills: true, plots: false },
    });
  });

  it("accepts cost overrides in percent and rejects out-of-range ones", () => {
    const costs = { commissionPct: 0.035, slippagePct: 0.05 };
    expect(parseBacktestRequest({ ...valid, costs }).costs).toEqual(costs);
    expect(parseBacktestRequest(valid).costs).toBeUndefined();
    for (const bad of [
      "0.1",
      { commissionPct: 0.1 },
      { commissionPct: -0.1, slippagePct: 0 },
      { commissionPct: 2, slippagePct: 0 },
      { commissionPct: 0.1, slippagePct: 10 },
    ]) {
      expect(codeOf(() => parseBacktestRequest({ ...valid, costs: bad }))).toBe("bad_request");
    }
  });

  it("rejects bad venues, timeframes and windows", () => {
    expect(codeOf(() => parseBacktestRequest({ ...valid, venue: "kraken" }))).toBe("bad_request");
    expect(codeOf(() => parseBacktestRequest({ ...valid, timeframe: "7" }))).toBe("bad_request");
    expect(codeOf(() => parseBacktestRequest({ ...valid, from: undefined }))).toBe("bad_request");
    expect(codeOf(() => parseBacktestRequest({ ...valid, to: valid.from - 1 }))).toBe(
      "bad_request"
    );
    expect(codeOf(() => parseBacktestRequest({ ...valid, symbol: "BTC/USD" }))).toBe("bad_request");
  });

  it("limits source size and input value types", () => {
    expect(codeOf(() => parseCompileRequest({ source: "x".repeat(MAX_SOURCE_BYTES + 1) }))).toBe(
      "payload_too_large"
    );
    expect(codeOf(() => parseCompileRequest({ source, inputs: { len: { nested: true } } }))).toBe(
      "bad_request"
    );
    expect(parseCompileRequest({ source, inputs: { len: 21, useTP: true } }).inputs).toEqual({
      len: 21,
      useTP: true,
    });
  });
});

describe("request signing", () => {
  const secret = "test-secret";
  const body = JSON.stringify(valid);
  const nowMs = 1_790_000_000_000;

  async function verify(overrides: { body?: string; nowMs?: number; secret?: string }) {
    const headers = new Headers(
      await signPineRunnerRequest({ secret, method: "POST", path: "/v1/backtest", body, nowMs })
    );
    return await verifyPineRunnerRequest({
      secret: overrides.secret ?? secret,
      method: "POST",
      path: "/v1/backtest",
      body: overrides.body ?? body,
      headers,
      nowMs: overrides.nowMs ?? nowMs,
    });
  }

  it("matches the signature callers' existing HMAC signer produces (wire compatibility)", () => {
    // Vector produced by Squadz's signAgentsRpcRequest() for these exact inputs.
    const headers = signPineRunnerRequest({
      secret: "vector-secret",
      method: "post",
      path: "/v1/backtest",
      body: '{"venue":"lighter"}',
      nowMs: 1_790_000_000_000,
    });
    expect(headers).toEqual({
      "x-pine-runner-timestamp": "1790000000000",
      "x-pine-runner-signature": "230d91c073b3137b3cd216dd159ee25d95b5957b6e17bfa6d26f261f9d846de7",
    });
  });

  it("accepts a correctly signed request", async () => {
    expect(await verify({})).toEqual({ ok: true });
  });

  it("rejects tampered bodies, wrong secrets and stale timestamps", async () => {
    expect(await verify({ body: body.replace("lighter", "binance") })).toEqual({
      ok: false,
      reason: "bad_signature",
    });
    expect(await verify({ secret: "other" })).toEqual({ ok: false, reason: "bad_signature" });
    expect(await verify({ nowMs: nowMs + 120_000 })).toEqual({
      ok: false,
      reason: "stale_timestamp",
    });
  });
});
