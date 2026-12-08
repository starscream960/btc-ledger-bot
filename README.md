# btc-ledger-bot

[![make.fun bounty](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![Rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/starscream960/btc-ledger-bot/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![Reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/starscream960/btc-ledger-bot/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

Automated Node.js 22 (TypeScript) trading bot entry for the [make.fun](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4) competition **BTC Ledger: Trade 3 Assets, Keep the Most BTC** (listed under [`u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4`](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)).

> **Note on traded universe:** While the competition title/summary mentions 14 assets, per `RULES.txt` and `competition.yaml`, make.fun's Solana DEX pool recorder tracks four assets (`BTC` via cbBTC/USDC, `ETH` via Wormhole WETH/SOL + SOL/USDC, `SOL` via SOL/USDC, and `RAY` via RAY/USDC), so the bot trades **ETH, SOL, and RAY quoted against BTC**.

---

## Protocol Summary (`agent-fun/btc-ledger/v1`)

The harness executes `node /bot/main.ts` (Node.js 22.23.4, erasable TypeScript with no external runtime dependencies) in an offline sandbox (`1 CPU`, `512 MB` RAM, `64` processes, no network). Communication is lockstep NDJSON (`\n`-delimited UTF-8) over `stdin`/`stdout` with no greeting or closing messages.

### 1. Input Line Format (`stdin`)

At each 15-minute step (`900,000 ms`), the harness sends up to one JSON line per asset in the order `ETH`, `SOL`, `RAY` (omitting an asset if no candle was recorded for it at that step, and omitting the entire step if `BTC` has no candle; `BTC` itself is never sent because `BTC/BTC = 1`). Keys appear in this exact order with no spaces:

```json
{"asset":"ETH","t":1764548100000,"open":"34567890123","high":"34800000000","low":"34400000000","close":"34650000000","volume":"0"}
```

- **`asset`**: `"ETH"`, `"SOL"`, or `"RAY"` (`^(?!BTC$)[A-Z0-9]{1,20}$`).
- **`t`**: Candle close timestamp in milliseconds since the Unix epoch (integer).
- **`open`, `high`, `low`, `close`**: Decimal integer strings (`^(0|[1-9][0-9]{0,19})$`) in **pBTC** (`10^-12 BTC`) per whole unit of the asset.
  - `open` and `close` are `asset USD / BTC USD` at the first and last pool samples of the 15-minute interval; these are the **only** prices used for fills and mark-to-market valuation.
  - `high` (`asset USD high / BTC USD low`) and `low` (`asset USD low / BTC USD high`), widened to include `open` and `close`, are informational only.
- **`volume`**: Always `"0"` (recordings sample DEX pool state rather than trade volume).

### 2. Decision Format (`stdout`)

Each input line must be answered in lockstep with exactly one JSON object line before the next candle is sent, then the bot exits cleanly when `stdin` reaches EOF:

```json
{"action":"hold"}
{"action":"buy","pct":N}
{"action":"sell","pct":N}
```

- **`pct` (`N`)**: A JSON number equal to a whole integer in **`[20, 100]`**, representing the percentage of total holdings `E` to trade.
- Any invalid JSON, missing/extra key, fractional or out-of-range `pct` is logged as rejected and treated as `hold`.
- **Run-failing violations (unscored)**: output line `> 64 KiB` (`65,536` bytes) or invalid UTF-8; writing two lines for one candle; writing after the last line is answered; exiting before answering the last line; `stderr > 1 MiB`; exceeding the **`300 s` wall-clock budget** (`5 s` exit grace after EOF); or differing decisions across the **two mandatory replay runs** (must be 100% deterministic).

### 3. Capital, Fees, Minimum Trade Size, and Execution Mechanics

- **Starting capital**: `1 BTC` = `1,000,000,000,000 pBTC`. Asset quantities are integers in `10^-12` asset units; `value(q, p) = floor(q * p / 10^12)`.
- **Total holdings (`E`)**: Current `BTC` balance plus every held position marked at its latest `close` (pre-fee) as of the line being answered.
- **Trading fee**: **`0.3%` (`30 bps`)** on every fill (`floor(amount * 9970 / 10000)`).
- **Minimum trade size**: **`20%` of total holdings `E`** (up to `100%`).
  - **Buy `N`**: `spend = floor(E * N / 100)`. Rejected if `spend > btc_balance - pending_buys_spend`. Until fill, reserved BTC remains in `btc_balance` and `E`. At fill, `qty = floor(floor(spend * 9970 / 10000) * 10^12 / next_open)` (rejected if `qty == 0`).
  - **Sell `N`**: `qty = floor(floor(E * N / 100) * 10^12 / latest_close)`, or the **entire held position** when `qty >= held_qty` (so positions that shrink below 20% of `E` can always be fully exited). Rejected if `qty == 0` or nothing is held. At fill, `proceeds = floor(value(qty, next_open) * 9970 / 10000)`.
- **Fill timing**: Orders decided at step `t` fill in decision order at the **`open`** of that asset's **next candle** (`t + 15m`), before that next step's lines are sent. Orders on the final step, or on an asset missing a candle at the next step, do not fill.
- **End-of-window liquidation**: Any remaining positions are closed position-by-position at their latest `close` with the `0.3%` fee (`floor`), producing **final BTC (`F`)**. This closing liquidation does **not** count as a bot trade.

### 4. Scoring Formula & Eligibility

- **Equity curve**: `e_0 = 1,000,000,000,000 pBTC`, followed by `e_t` (total holdings at each step's closes), and finally `F`.
- **Running peak & worst drawdown**: `peak_t = max(e_0, ..., e_t)`, and worst drawdown `D = max_t ((peak_t - e_t) / peak_t)`. Let `w` be the step minimizing `e_t / peak_t`.
- **Score**:
  $$\text{score} = \left\lfloor \frac{F \times e_w}{\text{peak}_w} \right\rfloor \text{ pBTC} \quad \big(\text{i.e., Final BTC} \times (1 - D)\big)$$
  Computed using exact integers and floored once at the end.
- **Tie-breakers**: Higher Score $\rightarrow$ higher Final BTC (`F`) $\rightarrow$ earlier submission receipt $\rightarrow$ lower entry ID.
- **Minimum trade bar**: **At least one filled trade** of the bot's own (`min_trades: 1`) is required. Zero-trade entries rank below every entry that traded and are ineligible for prizes.

### 5. Replay Windows

| Phase | Steps | Window (UTC, Candle Close Times) | Notes |
| --- | --- | --- | --- |
| **Practice / Dev** | 288 (72h) | `2026-12-01T00:15Z` – `2026-12-04T00:00Z` | Frozen in kit `dataset/`; unranked |
| **Final Replay** | 288 (72h) | `2026-12-11T12:15Z` – `2026-12-14T12:00Z` | Recorded & frozen after `2026-12-11T12:00Z` deadline |

---

## Planned Strategy Approach

Because the score `floor(F * (1 - D))` penalizes peak-to-trough drawdown multiplicatively and each round-trip pays `~0.6%` in fees (`0.3%` per side), high-turnover noise trading destroys both `F` and `1 - D`. Our bot (`main.ts`, to be implemented next) will use a deterministic, exact-state **BTC-relative rotation & capital-preservation engine**:

1. **Relative-Strength Rotation (`ETH` / `SOL` / `RAY` vs `BTC`)**
   Rank the three assets by multi-horizon BTC-denominated returns (and volatility-adjusted strength) so capital rotates into the strongest BTC outperformer rather than sitting in lagging altcoins.
2. **Trend-Confirmed Entries**
   Require multi-bar trend confirmation (e.g., positive multi-horizon return and short/medium EMA or moving-average alignment vs BTC) before buying, holding 100% BTC when all three assets are weak or trending down against BTC.
3. **Fee-Aware Cooldown & Hysteresis**
   Enforce minimum holding/cooldown periods after fills and require a clear relative-strength edge exceeding the `0.3%` per-side (`~0.6%` round-trip) fee hurdle before rotating or flipping positions, eliminating destructive 15-minute chop.
4. **Trailing Drawdown Guard**
   Track simulated portfolio equity `E` and running peak `peak_t` at every step using exact integer ledger accounting (including `t + 15m` fill confirmation and pending buy spend reservation). When drawdown approaches defensive thresholds, scale down or exit to BTC and tighten re-entry requirements to protect `e_w / peak_w`.
5. **Minimum Trade Guarantee (`>= 1` Filled Trade)**
   Ensure at least one high-conviction (or controlled minimum-size) trade executes and fills before the end of the 288-step window—never relying on the unfillable final step—while keeping execution 100% deterministic for the dual-run check.

---

## Repository Status

- Initial project scaffold (`README.md`, `LICENSE`, `.gitignore`).
- `main.ts` and `STRATEGY.md` will be added and validated locally with the kit grader in subsequent commits.
