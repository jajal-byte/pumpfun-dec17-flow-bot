# pumpfun-dec17-flow-bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/jajal-byte/pumpfun-dec17-flow-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/jajal-byte/pumpfun-dec17-flow-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Deterministic, zero-import Node.js paper-trading bot for the **Pump.fun 6H Paper Sprint (Dec 17)** bounty on make.fun:
https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123

## Protocol

Speaks `agent-fun/replay/v2` NDJSON over `stdin`/`stdout` with zero imports and deterministic sequential order IDs (`o1`, `o2`, ...):

- `hello`: captures caps (`max_open_positions`, `max_order_bps_of_real_reserve`, `max_orders_per_batch`), starting `capital.lamports`, and `fees` (`base_fee_lamports`, `priority_fee_lamports`). No reply is emitted.
- `batch`: ingests `events` (`CreateEvent`, `TradeEvent`, `CompleteEvent`), `marks`, `fills`, and the authoritative `account` snapshot (`cash_lamports`, `positions`), then emits exactly one `{"type":"reply","seq":N,"orders":[...]}` line.
- `done`: exits cleanly with status `0`.
- Orders:
  - Buy: `{"side":"buy","client_id":"oN","mint":"...","quote_lamports":"<int>","max_slippage_bps":1500}`
  - Sell: `{"side":"sell","client_id":"oN","mint":"...","token_amount":"<int>","max_slippage_bps":5000}`

## Strategy

Per mint, the bot tracks `BigInt` virtual/real reserves, bonding-curve completion status, `createdSlot`, up to `400` price samples (`virtualQuote / virtualToken`), and the last `40` trades (`is_buy`, quote SOL). Timestamps are normalized from milliseconds to seconds (`nowSec = max block_time`, `startTime = first timestamp`, `currentSlot = max slot`).

### Exits (evaluated first, mint-ascending)

Skips mints with pending sells or completed curves; sells the full position when any condition holds:

- **Probe exit:** mint is marked as a probe (immediate exit on the next batch).
- **Take-profit / stop-loss:** estimated proceeds ratio `>= 1.25` or `<= 0.88`, where `estProceeds = virtualQuote * tokens / (virtualToken + tokens) * 0.987` and `ratio = estProceeds / cost_lamports`.
- **Max hold time:** held `>= 1800` seconds since buy fill.

### Entries (momentum + net SOL flow)

Considers only mints traded in the current batch that are not held or pending, have not been entered before (at most `1` entry per mint ever), and have an incomplete curve:

- `real_quote_reserves >= 5 SOL` (`5000000000` lamports).
- Age `>= 500` slots when `createdSlot` is known.
- 1000-slot momentum (`currentPrice / priceAtOrBefore(slot - 1000) - 1`) within `[+0.15, +0.50]`.
- Net SOL flow over the last `20` trades (buys minus sells) `>= 3 SOL`.
- Ranked by momentum descending with mint ascending tiebreak.
- Ticket size `0.15 SOL` (`150000000` lamports), capped by `(max_order_bps_of_real_reserve / 10000) * real_quote_reserves`; skipped if below `0.01 SOL` (`10000000` lamports) or if free cash (`cash - pendingBuys * (ticket + txFee)`) is insufficient. Always respects `max_open_positions` and `max_orders_per_batch`.

### Probes (guardrail pacing)

Ensures the bounty guardrail (`>= 20` distinct mints bought, each `>= 0.01 SOL`) is satisfied smoothly over the 6-hour replay:

- Target distinct bought mints: `min(24, 4 + floor(elapsedSec / 900))`.
- If `distinct(bought + pending) < target` and capacity/cash allow, buys `0.01 SOL` (`10000000` lamports) of the first mint traded this batch that is not held, pending, or previously bought, with an incomplete curve, `real_quote_reserves >= 5 SOL`, and within the reserve cap.
- Marked as a probe so it exits on the next batch without consuming the mint's entry slot. At most `1` probe per batch.

## Run

```bash
node main.ts < replay.ndjson
```
