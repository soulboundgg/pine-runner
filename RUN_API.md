# Candle-close computation

`POST /v1/run` uses the same HMAC headers as compile/backtest. It is stateless:
agents own scheduling, subscriptions, cursor persistence, signals and execution.

Required fields: `source`, `venue`, `symbol`, `timeframe`, `from`, `tradeFrom`,
`until`, `cursor`, `engineVersion`. Optional: `inputs`, `higherTimeframeFrom`.
Times are epoch milliseconds, aligned to the selected timeframe. `until` and
`cursor` are candle-close boundaries; `from` and `tradeFrom` are candle-open
boundaries. Initial cursor is `tradeFrom`. `from <= tradeFrom <= cursor <= until`.
`engineVersion` must match `/health`. Fix history, trading window and engine
version across every retry; changing them changes action identity.

Ready responses contain `identity`, `cursor=until`, `newActions`, `openOrders`,
`position`, `checks` and `engine`. New actions have `candleClose > cursor` and
include both normalized fill transitions and newly placed pending orders.
Order placements and fills have distinct IDs; callers must distinguish intent
from simulated execution. Pending market orders are visible on the placement
candle, before the next-bar simulated fill. Conditional orders remain intents
until filled. This response does not authorize or submit any venue order.

Late candles return `ok:true, ready:false`, the unchanged cursor, no actions and
no position/checks. Missing chart or request.security history fails closed.
Callers must retry rather than advance their cursor. Engine-version changes,
history gaps, unsupported scripts and failed self-checks also fail closed.

One service process shares in-flight/completed computations across agent cursors
by source, inputs, venue, market, timeframe, history, trading window, engine and
closed candle. The cache is bounded to 64 entries/8 MiB, with completed-result LRU
eviction and a five-minute TTL. Errors and late-candle responses are never cached.
It contains no agent IDs, subscriptions, schedules or durable agent state.
