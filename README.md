# pine-runner

Runs Pine Script® strategies **unchanged** with [PineTS](https://github.com/LuxAlgo/PineTS) and returns one normalized output, whatever the script: signals, the orders the script has working, and backtest results. It holds no keys and places no orders. Callers (trading agents) act on what it returns.

**License: [AGPL-3.0-only](LICENSE)** (see [NOTICE](NOTICE)). PineTS is AGPL-3.0, so this service is too.

## How it stays AGPL-compliant

This repository is the complete source of the service. The rules that keep it that way:

1. **It's a separate program.** Callers talk to it only over HTTP/JSON. Nothing in this repo imports a caller's code, and no caller imports this repo's code or `pinets`.
2. **Everything is public.** Source, lockfile and build script are all here. That includes the runtime hook on PineTS in `src/engine/trade-window.ts`.
3. **Production runs published commits only.** The Render service is connected to this public repo and deploys from `main`. Never deploy from a local folder or a private fork.
4. **Users are offered the source.** `GET /health` returns `source` (set `PINE_RUNNER_SOURCE_URL` to this repo's URL). Products built on it should link to the repo wherever Pine strategies appear.
5. **No proprietary logic goes in here.** Order sizing, execution and risk controls belong in the callers.

Pine scripts sent to the service are input data it runs, not part of this program.

## Deploy

Deployed from the Render dashboard; there is no blueprint or CI workflow. Run `pnpm check` before pushing to `main`.

1. **Push** this folder to a **public** GitHub repo.
2. **Create the service:** in Render, choose **New → Private Service** and connect the repo. Use these settings:

   | Setting | Value |
   |---|---|
   | Region | **Frankfurt**: must match the callers for private networking |
   | Branch | `main`, auto-deploy on |
   | Runtime | Node |
   | Build command | `mkdir -p ~/.local/bin && COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack enable --install-directory ~/.local/bin && export PATH="$HOME/.local/bin:$PATH" && pnpm install --frozen-lockfile --prod=false && pnpm build` |
   | Start command | `node dist/server.mjs` |
   | Instance type | Standard |

3. **Set environment variables:**

   | Variable | Value |
   |---|---|
   | `NODE_ENV` | `production` (this also blocks the unsigned dev mode) |
   | `NODE_VERSION` | `22` |
   | `PINE_RUNNER_SECRET` | shared with callers; generate with `openssl rand -hex 32` |
   | `PINE_RUNNER_SOURCE_URL` | this repo's public URL, returned by `/health` |
   | `PINE_RUNNER_WORKERS` | `2` (optional; the default is `min(4, cores)`) |
   | `PACIFICA_API_CONFIG_KEY` | optional; sent as `PF-API-KEY` to raise Pacifica's per-IP candle limit |

Keep it a **Private Service**. A web service would give it a public URL. Callers in the same Render workspace and region reach it at `http://pine-runner:10000`.

## Try it

`scripts/call.mjs` sends a `.pine` file to a running service and prints a summary. It has no dependencies and signs automatically when `PINE_RUNNER_SECRET` is set.

**On Render.** The service is private, so run the client from inside it: open **Shell** on the `pine-runner` service in the dashboard, or use `render ssh <service-id>`. The secret and `PORT` are already set there.

```bash
node scripts/call.mjs test/fixtures/double-rsi.pine --from 2026-10-01      # backtest, Lighter BTC 15m
node scripts/call.mjs test/fixtures/double-rsi.pine --compile               # check a script, list its inputs

# your own script: paste it into a file first
cat > /tmp/mine.pine <<'PINE'
//@version=5
strategy("Mine", overlay=true)
...
PINE
node scripts/call.mjs /tmp/mine.pine --symbol ETH --timeframe 60 --from 2026-09-01
```

**Locally.** Run `pnpm dev`, which serves unsigned on `:10000`, then `node scripts/call.mjs my.pine`. Candles come from the same public Lighter API, so results match Render.

Options: `--venue pacifica|lighter|binance`, `--symbol`, `--timeframe`, `--from` / `--to` (dates), `--trade-from`, `--inputs '{"Length":21}'`, `--compile`, `--full` (raw JSON).

## API

`GET /health` is unsigned. Every `POST` must be signed:

- **Headers:** `x-pine-runner-timestamp` (epoch ms) and `x-pine-runner-signature`.
- **Signature:** hex `HMAC-SHA256(secret, "${timestamp}\n${METHOD}\n${path}\n${sha256hex(body)}")`. The timestamp must be within ±60 s.
- **Helper:** `signPineRunnerRequest()` in `src/auth.ts` builds the headers.

| Route               | Body                                                                                                   | Returns                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| `GET /health`       |                                                                                                        | `{ ok, engine: { name, version }, pool, license, source }`        |
| `POST /v1/compile`  | `{ source, inputs? }`                                                                                  | `{ pineVersion, declaration, tradable, title, inputs[], dryRun }` |
| `POST /v1/backtest` | `{ source, inputs?, venue, symbol, timeframe, from, to?, tradeFrom?, higherTimeframeFrom?, costs?, intrabar?, funding?, include? }` | normalized run (below) + `venue`, `window`, `engine`, `timing`, `costs`, `marks`, `funding`, `intrabar`, `lastGapEnd` |
| `POST /v1/backtest/jobs` | same as `/v1/backtest` | `202 { jobId, status: "queued", createdAt }` |
| `POST /v1/backtest/jobs/status` | `{ jobId }` | `{ jobId, status, createdAt, startedAt, finishedAt, result?, error? }` |

- `venue`: `pacifica` \| `lighter` \| `binance`. Binance USDT-M perps is the feed behind TradingView's `BINANCE:*.P` charts; it's there for checking results against TradingView.
- `symbol`: the venue's own symbol (`BTC` on Pacifica and Lighter, `BTCUSDT` on Binance).
- `timeframe`: a Pine timeframe: `1 3 5 15 30 60 120 240 480 720 1D 1W`.
- `from`: the **history anchor**. Results depend on where history starts, so a deployment must keep it fixed.
- `tradeFrom`: position-opening orders before it are dropped, while indicators still warm up. Plots, marks, funding and the slippage price cover the traded part only.
- `higherTimeframeFrom`: where `request.security` series start. The default is 2 years before `from`.
- `include`: `{ fills: true, plots: false }` by default.
- `costs`: `{ commissionPct, slippagePct }`, both percent of each fill's notional. Replaces the script's own `strategy()` commission and slippage through PineTS's `.prop` layer; the source is not changed. Pine expresses slippage in ticks, so `slippagePct` becomes ticks at the traded window's median close; the response's `costs.slippageTicks` says how many. `/v1/run` accepts `costs` too, and they are part of the run's identity.
- `intrabar`: settle candles whose order of high and low decides a fill (a stop and a target both in reach, a priced entry with its own exits, a trailing stop) on the venue's finer candles, like TradingView's Bar Magnifier. Only the order of fills changes; each order still fills at its own price. The finer timeframe is 1m where the window allows it and coarser for long windows. A candle the venue has no complete finer data for keeps PineTS's assumed path. `intrabar.ambiguous` and `intrabar.resolved` in the response count both. Off for `/v1/run`.
- `funding`: adds what each position paid (`fundingIndex` on trades and marks). It never changes a fill or `metrics`; the response's `funding` is null when the venue publishes none or didn't answer in time. Off for `/v1/run`.

`history_loading` means the venue's request limit made the candles take longer than half the timeout. They keep loading in the background, so the same request works a little later. `lastGapEnd` is the open time of the chart candle after the last missing one, or null; `/v1/run` needs every candle from its `from`, so don't start a run before it.

**Background jobs.** Long windows can outlast a held-open request. `POST /v1/backtest/jobs` starts the same backtest and returns a `jobId` at once; poll `POST /v1/backtest/jobs/status` until `status` is `completed` (with `result`) or `failed` (with `error`). Jobs run on their own worker pool with a longer timeout, so they never delay live `/v1/run` candles. They are held in memory: a restart loses them (status returns `not_found`), and finished jobs expire after the TTL. Settings: `PINE_RUNNER_JOB_WORKERS` (default 1), `PINE_RUNNER_JOB_TIMEOUT_MS` (240000), `PINE_RUNNER_MAX_JOBS` (32), `PINE_RUNNER_JOB_TTL_MS` (900000).

Errors are `{ ok: false, error: { code, message } }`:

| HTTP                  | Codes                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------ |
| 422                   | `missing_version`, `unsupported_version` (Pine < v5), `transpile_failed`, `runtime_failed`, `not_a_strategy` |
| 400 / 401 / 404 / 413 | `bad_request`, `unauthorized`, `not_found`, `payload_too_large`                                              |
| 502                   | `market_data_failed`                                                                                         |
| 503 / 504             | `busy`, `history_loading`, `timeout`                                                                         |
| 500                   | `self_check_failed`, `internal`                                                                              |

### Normalized run

The full field list is in `src/protocol.ts` (`NormalizedRun`).

| Field                 | Meaning                                                                                                                                                                                                              |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `actions[]`           | One entry per bar with fills: `action` (`long`/`short`/`flat`), `transition`, and `targetExposure` (signed fraction of equity).                                                                                      |
| `openOrders[]`        | What the script has working now. `type: "market"` is the newest signal, which fills at the next bar's open, so act on it at once. `stop`/`limit`/`trailing_stop` are the script's own TP/SL; place them reduce-only. |
| `fills[]`             | Every Pine order fill. `fillId` is stable across re-runs from the same anchor.                                                                                                                                       |
| `trades[]`, `metrics` | The engine's own results; nothing is recomputed.                                                                                                                                                                     |
| `openTrades[]`        | Positions still open at the end, valued at the last close. |
| `marks[]`             | Closing prices through the traded window, with the funding paid so far per unit held long. Use them to value open positions day by day. |
| `plots`               | Display only, and only when `include.plots` is set. Keyed by plot key: `{ title, kind, overlay, style, color, linewidth, display, plot1, plot2, gradient, data: [{ time, value, color, topValue, bottomValue, topColor, bottomColor }] }`; see `PlotSeries` in `src/protocol.ts`.                                                                                                                                                                  |
| `checks`              | `positionMatchesEngine` and `exitsOnlyReduce`. If either fails, the request returns `self_check_failed`, and the caller must not act on the run.                                                                     |

## What's covered

Each feature has a test in `test/` with exact expected positions, fills or open orders. The tests run the real engine on deterministic synthetic candles.

| Feature                                                           | What the test checks                                                                         |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Entries, exits, reversals, same-bar TP after a reversal           | Fill order, transitions, stable fill ids (`normalize.test.ts`, `engine.test.ts`)             |
| Pyramiding                                                        | Positions 1 → 2 → 3 → 0; one exit fill of qty 3; entries past the limit ignored              |
| Partial exits (`qty_percent`)                                     | 4 → 2 → 0; a resting partial TP is reported with `closeFraction: 0.5`                        |
| Trailing stops (`trail_points`, `trail_offset`)                   | Exits inside the bar via the trailing order; the working stop is reported as `trailing_stop` |
| Limit and stop entries                                            | Pending orders carry the exact limit/stop price; fills at or better than it                  |
| `strategy.order`                                                  | Raw orders net against the position: open 2, reverse to −1, close                            |
| `process_orders_on_close`                                         | Fills on the signal bar's close, not the next open                                           |
| `request.security` on another symbol and a higher timeframe       | The other symbol's own candles reach the script                                              |
| Pine < v5, missing version, undeclared identifiers, `indicator()` | Clear error codes instead of output                                                          |

These tests were checked by breaking the normalizer on purpose (wrong transitions, ignoring `qty_percent`, mislabelled trailing stops, lost merged quantities). Each break failed at least one test.

**Not covered:**

- `indicator()` scripts that signal through `alert()` / `alertcondition()`. They return `not_a_strategy`.
- `calc_on_every_tick`: only closed bars are run.
- OCA groups: PineTS doesn't cancel OCA siblings.

## Runtime

- Each job runs in a `worker_threads` worker with a timeout (`PINE_RUNNER_TIMEOUT_MS`, default 30 s) and a heap cap (`PINE_RUNNER_MAX_HEAP_MB`, default 512). A runaway script gets its thread killed and replaced.
- `PINE_RUNNER_WORKERS` sets pool size (default `min(4, cores)`). `PINE_RUNNER_MAX_QUEUE` (default 64) caps waiting jobs; past it, requests get `busy`.
- **Market data:** only closed bars, with retries. `429` and `5xx` responses are retried, honouring `Retry-After` or the `RateLimit` reset.
  - Pacifica allows 1000 credits per 60 s per IP, and each `/kline` call costs 120 whatever its size, so pages are 4000 candles. Finer candles for `intrabar` wait while less than half the limit is left, and later pages of a long history while less than a quarter is, so backtests never starve live runs. One run waits at most 30% of its timeout for them.
  - Lighter pages backwards, 500 candles per call, and allows 60 requests a minute per IP. Long histories and funding stop at 48 and finer candles at 30, so live runs always have room. Over the limit it answers `405` as well as `429`; both are retried.
  - Candles are cached and shared between requests. Live runs keep their own copy, so they never wait for a long history to load. A backtest's cached history with an old missing candle is reloaded once a day.
- **Order rounding:** `syminfo.mintick` and `mincontract` come from each venue's market info. PineTS snaps fills to the tick and rounds quantity to the step.
- `src/engine/trade-window.ts` wraps the private `PineTS.prototype._initializeContext`. `pinets` is pinned to an exact version, and the worker checks for that method at startup.

## Develop

```bash
pnpm install
pnpm check       # typecheck, lint, test (offline, synthetic candles), build
pnpm dev         # build, then serve on :10000 with signing DISABLED (refused when NODE_ENV=production)
```

## Not built yet

- `POST /v1/run` for live agents: one closed bar at a time, from a fixed anchor plus `tradeFrom = deployedAt`.
- A shared candle cache across worker threads and requests, and caching identical runs.
- An Ekiden provider.
