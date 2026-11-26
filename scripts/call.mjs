#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Call a running pine-runner with a Pine script. No dependencies; signs with
// PINE_RUNNER_SECRET when it is set (unsigned otherwise, for `pnpm dev`).
//
//   node scripts/call.mjs my-strategy.pine                       # backtest, Lighter BTC 15m, last 30 days
//   node scripts/call.mjs my-strategy.pine --from 2026-10-01 --timeframe 60 --symbol ETH
//   node scripts/call.mjs my-strategy.pine --inputs '{"Length":21}' --full
//   node scripts/call.mjs my-strategy.pine --compile
//
// URL: --url, else http://localhost:$PORT (Render sets PORT), else :10000.
import { createHash, createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    url: { type: "string" },
    venue: { type: "string", default: "lighter" },
    symbol: { type: "string", default: "BTC" },
    timeframe: { type: "string", default: "15" },
    from: { type: "string" },
    to: { type: "string" },
    "trade-from": { type: "string" },
    inputs: { type: "string" },
    compile: { type: "boolean", default: false },
    full: { type: "boolean", default: false },
  },
});

const file = positionals[0];
if (!file) {
  console.error(
    "usage: node scripts/call.mjs <script.pine> [--venue lighter] [--symbol BTC] [--timeframe 15] [--from YYYY-MM-DD] [--compile] [--full]"
  );
  process.exit(2);
}

const toMs = (value) =>
  value ? Date.parse(value.length === 10 ? `${value}T00:00:00Z` : value) : undefined;
const source = await readFile(file, "utf8").catch((error) => {
  console.error(`Can't read "${file}": ${error.code === "ENOENT" ? "no such file" : error.message}.`);
  console.error("Pass the path of a .pine file, e.g. test/fixtures/double-rsi.pine");
  process.exit(2);
});
const path = values.compile ? "/v1/compile" : "/v1/backtest";
const payload = values.compile
  ? { source, inputs: values.inputs ? JSON.parse(values.inputs) : undefined }
  : {
      source,
      inputs: values.inputs ? JSON.parse(values.inputs) : undefined,
      venue: values.venue,
      symbol: values.symbol,
      timeframe: values.timeframe,
      from: toMs(values.from) ?? Date.now() - 30 * 86_400_000,
      to: toMs(values.to),
      tradeFrom: toMs(values["trade-from"]),
    };
const body = JSON.stringify(payload);

const headers = { "content-type": "application/json" };
const secret = process.env.PINE_RUNNER_SECRET;
if (secret) {
  const timestamp = String(Date.now());
  const bodyHash = createHash("sha256").update(body).digest("hex");
  headers["x-pine-runner-timestamp"] = timestamp;
  headers["x-pine-runner-signature"] = createHmac("sha256", secret)
    .update(`${timestamp}\nPOST\n${path}\n${bodyHash}`)
    .digest("hex");
}

const base = values.url ?? `http://localhost:${process.env.PORT ?? 10000}`;
const started = Date.now();
const response = await fetch(`${base}${path}`, { method: "POST", headers, body });
const result = await response.json();

if (values.full || !result.ok) {
  console.log(response.status, JSON.stringify(result, null, 2));
  process.exit(result.ok ? 0 : 1);
}

if (values.compile) {
  console.log(
    `OK  Pine v${result.pineVersion} ${result.declaration}  "${result.title ?? ""}"  tradable=${result.tradable}`
  );
  for (const input of result.inputs)
    console.log(`  input ${input.title ?? input.name} = ${JSON.stringify(input.defval)}`);
  process.exit(0);
}

const time = (ms) => (ms ? new Date(ms).toISOString().slice(0, 16).replace("T", " ") : "-");
const m = result.metrics;
console.log(
  `OK  ${result.market.symbol} ${result.market.timeframe}  ${result.market.bars} bars  ${time(result.window.from)} → ${time(result.window.to)} UTC  (${Date.now() - started} ms)`
);
console.log(
  `    trades ${m.closedTrades}  net ${m.netProfitPct.toFixed(2)}%  win ${m.winRate?.toFixed(1) ?? "-"}%  maxDD ${m.maxDrawdownPct?.toFixed(2) ?? "-"}%  profit factor ${m.profitFactor?.toFixed(2) ?? "-"}`
);
console.log(
  `    position ${result.position.direction} ${result.position.size}  checks ${JSON.stringify(result.checks)}`
);
console.log("  last trades:");
for (const t of result.trades.slice(-5)) {
  console.log(
    `    ${t.direction.padEnd(5)} ${time(t.entryTime)} @ ${t.entryPrice} → ${time(t.exitTime)} @ ${t.exitPrice}  ${t.returnPct >= 0 ? "+" : ""}${t.returnPct.toFixed(2)}%`
  );
}
console.log("  open orders (what the script wants right now):");
if (result.openOrders.length === 0) console.log("    none");
for (const o of result.openOrders) {
  const price = o.stopPrice ?? o.limitPrice ?? "market";
  console.log(
    `    ${o.orderId}: ${o.type} ${o.side} @ ${price}${o.reduceOnly ? " (reduce-only)" : ""}`
  );
}
