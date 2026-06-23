# Real Options Quote Replay (Phase 2)

The SPY 0DTE bot backtests with **modeled** option premiums by default (a coarse
intrinsic + sqrt-time extrinsic model with a fixed $0.06 spread). Phase 2 adds an
optional **real options quote replay engine**: when you supply real option quotes
for a session, the replay aligns each SPY candle to a real bid/ask quote, computes
a conservative fill, and reports a **model-vs-real fill comparison** side by side.

Real fills are **report-only** — they never change modeled P&L, sizing, or any
live trading behavior. With replay disabled (or no quote files present) the replay
reproduces the modeled baseline exactly: **netPnl $1688 / 26 trades** on
`SPY_2026-06-11_1min.csv`.

> Nothing in this feature places a live order or calls any live Tradier order
> endpoint. The only network access is the read-only `fetchOptionMark` quote
> lookup inside `script/export-option-quotes.ts`.

## File format

Quote files live under `BOT_OPTIONS_REPLAY_PATH` (default
`/home/user/workspace/market_data/options_replay`) and are named per session:

```text
SPY_<YYYY-MM-DD>.csv      # CSV, header-driven
SPY_<YYYY-MM-DD>.jsonl    # or JSONL, one JSON object per line
```

The session date is the UTC date of the SPY candle CSV being replayed.

### Columns

The CSV is **header-driven** (column order does not matter). Both `snake_case`
and `camelCase` keys are accepted in JSONL.

**Required** (a row missing any of these, or with a non-numeric value, is skipped):

| Column          | Meaning                                            |
|-----------------|----------------------------------------------------|
| `timestamp`     | Quote time — ISO 8601 (UTC; `Z` appended if no tz) **or** epoch ms |
| `option_symbol` | OCC symbol, e.g. `SPY260611C00735000`              |
| `strike`        | Strike price (number)                              |
| `type`          | `call`/`c` or `put`/`p`                            |
| `bid`           | Bid price (number)                                 |
| `ask`           | Ask price (number)                                 |

**Optional** (default to `null` when absent — never `0`):

| Column            | Meaning                                            |
|-------------------|----------------------------------------------------|
| `mid`             | Computed as `(bid+ask)/2` when absent              |
| `underlying`      | Defaults to `SPY`                                  |
| `expiration`      | Expiry date string                                 |
| `last`            | Last traded price                                  |
| `volume`          | Contract volume                                    |
| `open_interest`   | Open interest                                      |
| `implied_volatility` | IV                                              |
| `delta` `gamma` `theta` `vega` | Greeks                                |
| `quote_time`      | Effective quote time (overrides `timestamp` for alignment) |
| `source`          | Free-text provenance tag                           |

### Example (CSV, 2026-06-11)

```csv
timestamp,option_symbol,underlying,expiration,strike,type,bid,ask,volume,open_interest
2026-06-11T14:00:00,SPY260611C00735000,SPY,2026-06-11,735,call,1.20,1.30,5000,2000
2026-06-11T14:01:00,SPY260611C00735000,SPY,2026-06-11,735,call,1.40,1.50,5100,2000
2026-06-11T14:00:00,SPY260611P00727000,SPY,2026-06-11,727,put,0.80,0.90,3000,1500
```

### Example (JSONL)

```jsonl
{"timestamp":"2026-06-11T14:00:00","option_symbol":"SPY260611C00735000","strike":735,"type":"call","bid":1.20,"ask":1.30}
{"timestamp":1749650400000,"optionSymbol":"SPY260611P00727000","strike":727,"type":"put","bid":0.80,"ask":0.90,"openInterest":1500}
```

## Alignment & fill model

- **Alignment**: for each candle + selected contract, the engine picks the most
  recent quote whose effective time (`quote_time ?? timestamp`) is **at or before**
  the candle time. Quotes strictly after the candle are never used (no look-ahead).
  If the matched quote's age ≤ `BOT_OPTIONS_REPLAY_MAX_STALE_SEC` it is `real`,
  otherwise `stale`. If no quote exists at-or-before, it is `unavailable`.
- **Fill model** (`BOT_OPTIONS_FILL_MODE`):
  - `bidask` (default, conservative): entry buys the **ask**, exit sells the **bid**.
  - `mid`: both legs fill at mid.
  - `spreadFactor`: entry = `mid + f·half`, exit = `mid − f·half`,
    `half=(ask−bid)/2`, `f=BOT_OPTIONS_FILL_SPREAD_FACTOR`. Always entry ≥ mid ≥ exit.
- **Missing/stale handling** (`BOT_OPTIONS_REPLAY_ON_MISSING`):
  - `modeled` (default): fall back to the modeled premium (zero backtest regression).
  - `skip`: skip the entry entirely.

## Environment flags

| Flag | Default | Meaning |
|------|---------|---------|
| `BOT_OPTIONS_REPLAY_ENABLED` | `false` | Master on/off for real-quote replay |
| `BOT_OPTIONS_REPLAY_PATH` | `/home/user/workspace/market_data/options_replay` | Directory of `SPY_<date>.csv\|.jsonl` |
| `BOT_OPTIONS_REPLAY_MAX_STALE_SEC` | `60` | Max quote age (s) to count as fresh |
| `BOT_OPTIONS_FILL_MODE` | `bidask` | `mid` \| `bidask` \| `spreadFactor` |
| `BOT_OPTIONS_FILL_SPREAD_FACTOR` | `1.0` | Spread factor (only for `spreadFactor`) |
| `BOT_OPTIONS_REPLAY_ON_MISSING` | `modeled` | `modeled` (fall back) \| `skip` |

## Running

Modeled baseline (no quotes needed):

```bash
tsx script/replay-options.ts
# → netPnl $1688 / 26 trades; "Options replay: disabled ... coverage 0%"
```

With real quotes for a session:

```bash
BOT_OPTIONS_REPLAY_ENABLED=true \
  BOT_OPTIONS_REPLAY_PATH=/path/to/options_replay \
  SPY_CSV=/home/user/workspace/market_data/SPY_2026-06-11_1min.csv \
  tsx script/replay-options.ts
# → modeled summary (unchanged) + model-vs-real comparison block
```

The comparison block reports modeled vs real net P&L, delta, average
entry/exit slippage, spread-cost estimate, quote coverage %, missing/stale
counts, and per-source + per-contract verdict tables
(`model-understates` / `model-overstates` / `even` / `n/a`).

## Read-only quote export

`script/export-option-quotes.ts` fetches **current** marks via the read-only
Tradier quotes endpoint and emits degraded replay rows (`bid=ask=mid`, greeks
null, `source=tradier-mark`). Without a `TRADIER_TOKEN` the marks are empty —
it never places orders.

```bash
tsx script/export-option-quotes.ts SPY260611C00735000 SPY260611P00727000 > quotes.csv
```

**Limitation:** Tradier's live quotes endpoint only returns a single current
mark (no historical bid/ask depth). For a true backtest you must supply a full
historical chain dataset from your own provider — the loader
(`server/bot/optionsReplay.ts`) is ready to consume it in the format above.
