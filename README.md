# btc-ledger-bot

[![make.fun bounty](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![Rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/starscream960/btc-ledger-bot/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![Reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/starscream960/btc-ledger-bot/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

Automated, deterministic Node.js 22 (erasable TypeScript) trading bot entry for the [make.fun](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4) competition **BTC Ledger: Trade 14 Assets, Keep the Most BTC** (`u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4`, trading **ETH, SOL, and RAY quoted against BTC** on 15-minute candles).

---

## Strategy (`main.ts`)

`main.ts` runs with zero external dependencies, zero network access, zero randomness, and zero wall-clock reads, speaking `agent-fun/btc-ledger/v1` in lockstep over `stdin`/`stdout`. Full strategy rationale is documented in [STRATEGY.md](STRATEGY.md).

### Key Mechanics
1. **Exact BigInt Ledger Mirror**: Tracks `btc` balance, held quantities, pending fills at `t + 15m` open (handling both missing asset lines and full BTC step gaps), exact equity `E`, and running peak equity matching `sim/btc-ledger/ledger.ts`.
2. **Multi-Window Risk-Adjusted Relative Strength**: Ranks `ETH`, `SOL`, and `RAY` by volatility-adjusted return (`return / vol_20`) over short (`8` bars / `2h`), medium (`20` bars / `5h`), and long (`36` bars / `9h`) lookbacks; holds **at most one position**, and only enters when all three lookback windows agree on the #1 asset.
3. **Confirmed Trend & Fee-Hurdle Gate**: Requires positive returns across all three windows clearly exceeding the `0.3%` per-side (`~0.6%` round-trip) fee hurdle, price above `SMA(8)` and `SMA(20)`, and medium-window Kaufman Efficiency Ratio `>= 0.25`.
4. **Conviction Sizing (`20%`–`100%`)**: Starts at `45%` base allocation and scales up to `100%` only on unanimous multi-window alignment, `>= 1.4x` hurdle momentum strength, and high directional efficiency (`>= 0.45`).
5. **Hold, Cooldown & Risk Protection**: Enforces `4`-bar (`1h`) minimum hold and `3`-bar (`45m`) post-exit cooldown; exits on `1.2%` trailing stop from position peak in BTC terms (`2.5%` emergency stop), short/medium trend breaks, or clear peer overtaking; halts new positions after a `3.5%` portfolio drawdown from peak.
6. **Compliance & Edge Cases**: Holds during initial warmup, handles missing candles and malformed/EOF lines cleanly, and includes a late-window (`step >= 245`) `20%` minimum-size fallback if `filledTrades === 0`.

### Final Parameters

| Parameter | Value | Description |
| --- | --- | --- |
| `SHORT_BARS` / `MED_BARS` / `LONG_BARS` | `8` / `20` / `36` | Multi-horizon lookbacks (`2h`, `5h`, `9h`) |
| `MIN_SHORT_RET` / `MIN_MED_RET` / `MIN_LONG_RET` | `0.95%` / `2.00%` / `1.80%` | Confirmed trend return thresholds (`> 0.3%` fee) |
| `MIN_EFFICIENCY` | `0.25` | Minimum Kaufman Efficiency Ratio over `20` bars |
| `MIN_HOLD_STEPS` / `COOLDOWN_STEPS` | `4` / `3` | Minimum hold (`1h`) and post-exit cooldown (`45m`) |
| `TRAIL_STOP_PCT` / `EMERGENCY_STOP_PCT` | `1.2%` / `2.5%` | Trailing stops from position peak in BTC terms |
| `EXIT_SHORT_BREAK` / `EXIT_MED_BREAK` | `-0.4%` / `-0.2%` | Trend-break exit thresholds (with `close < SMA`) |
| `ROTATE_EDGE` | `0.80%` | Peer outperformance required for rotation exit |
| `MAX_PORTFOLIO_DD_PCT` | `3.5%` | Portfolio drawdown threshold halting new entries |
| `BASE_SIZE_PCT` / `MAX_SIZE_PCT` | `45%` / `100%` | Whole-number allocation bounds (`[20, 100]` clamped) |

---

## Local Backtest & Grading Results

Backtested on the frozen kit practice window (`btc-ledger-01-dev`, 288 steps of 15 minutes from `2026-12-01T00:15Z` to `2026-12-04T00:00Z`, 864 candle lines) using [`tools/backtest.ts`](tools/backtest.ts) (which replays exact `BigInt` ledger fills, `0.3%` fees, and forced end-of-window liquidation in lockstep over `stdin`/`stdout`) and verified with `makefun grade-local --driver docker`.

### Full Practice Window (`288` Steps)

| Entry | Final BTC (pBTC) | Worst Drawdown | Score (pBTC) | Trades | Rejected | Fees (pBTC) | Eligible (`trades >= 1`) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **`our-bot (main.ts)`** | **1.052760** (`1,052,760,032,628`) | **1.3669%** (`13,669 ppm`) | **1.038369** (`1,038,369,155,333`) | **6** | **0** | **0.016668** (`16,668,142,794`) | **Yes** |
| `baseline/hold` | 1.000000 (`1,000,000,000,000`) | 0.0000% (`0 ppm`) | 1.000000 (`1,000,000,000,000`) | 0 | 0 | 0.000000 (`0`) | No (ineligible) |
| `baseline/momentum` | 0.787967 (`787,967,223,127`) | 21.2032% (`212,032 ppm`) | 0.620892 (`620,892,344,722`) | 440 | 3 | 0.232408 (`232,407,921,365`) | Yes |
| `baseline/momentum-python` | 0.787967 (`787,967,223,127`) | 21.2032% (`212,032 ppm`) | 0.620892 (`620,892,344,722`) | 440 | 3 | 0.232408 (`232,407,921,365`) | Yes |

### Sub-Period Stability (`our-bot` vs `baseline/momentum`)

| Sub-Period | `our-bot` Score | `our-bot` Final BTC | `our-bot` DD | `our-bot` Trades | `baseline/momentum` Score |
| --- | ---: | ---: | ---: | ---: | ---: |
| Choppy Early (`0..143`) | `0.982634` | `0.995879` | `1.3299%` | 2 | `0.757463` |
| Mid-Late Transition (`72..215`) | `0.982634` | `0.995879` | `1.3299%` | 2 | `0.754784` |
| Pure Chop (`0..215`) | `0.982634` | `0.995879` | `1.3299%` | 2 | `0.659540` |
| Late Breakout (`144..287`) | `1.042665` | `1.057115` | `1.3669%` | 4 | `0.816143` |
| Pre-Breakout + Rally (`192..287`) | `1.042665` | `1.057115` | `1.3669%` | 4 | `0.902521` |

### Kit Local Grader Verification (`makefun grade-local --driver docker`)
- **Score**: `1038369155333 pBTC`
- **Final BTC**: `1052760032628 pBTC`
- **Worst Drawdown**: `13669 millionths` (`keep 1050258684158 / 1064814339797`)
- **Trades**: `6` (`ETH 2, SOL 0, RAY 4`), `0` of `864` decisions rejected, fees `16668142794 pBTC`
- **Minimum bar**: `met (trades ok)`
- **L1 regrade**: `reproduced byte for byte` (`action_log_sha256 21da80e47a2affbd8a16ae48df2e3fb27b7a128de0bc8f8bde0e478936783d06`)

---

## Reproducing Locally

```bash
# Run full backtest, baseline comparison, sub-periods, and edge-case tests
node tools/backtest.ts --subperiods --verify-edges

# Run parameter tuning / sensitivity sweep
node tools/tune.ts

# Run official kit local grader in Docker sandbox
node /path/to/kit/cli/makefun.mjs grade-local \
  --kit /path/to/kit \
  --bot . \
  --driver docker
```
