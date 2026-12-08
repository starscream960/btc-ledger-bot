# Trading Strategy (`main.ts`)

## Overview

`main.ts` implements a deterministic, single-position **Multi-Horizon Risk-Adjusted Relative-Strength BTC Rotation** bot on 15-minute candles for `ETH`, `SOL`, and `RAY` quoted in `BTC` (`pBTC`). Because the competition scores entries as $\lfloor \text{Final BTC} \times (1 - \text{Worst Drawdown}) \rfloor$ and charges a `0.3%` (`30 bps`) fee per side (`~0.6%` round-trip), the strategy filters out 15-minute noise and rotates selectively into confirmed, low-chop outperformers.

## Decision Architecture

1. **Exact BigInt Portfolio Ledger**
   - Tracks `btc` balance, held quantities per asset (`10^-12` units), pending order resolution at `t + 15m` open (including missing-candle `no_candle` handling across both single-asset gaps and full-step BTC gaps), mark-to-market equity `E`, running peak equity, and filled trade count identically to `sim/btc-ledger/ledger.ts`.
   - Never issues an overlapping order while a previous order is unresolved, never buys above available `btc`, and ensures zero rejected orders.

2. **Warmup & Edge-Case Handling**
   - Returns `{"action":"hold"}` during initial warmup until `LONG_BARS` (`36` bars = `9h`) of history exist and all tracked assets have data.
   - Uses timestamp-aligned lookbacks (`t - W * 900_000`) with a 4-bar tolerance window so missing asset lines do not shift lookback horizons.
   - Answers malformed/empty lines with `{"action":"hold"}` and processes an EOF line without a trailing newline cleanly.

3. **Multi-Horizon Relative Strength & Trend Confirmation**
   - Evaluates three lookback windows on every asset:
     - Short: `8` bars (`2h`), minimum return `+0.95%` (`> 0.3%` single-side fee)
     - Medium: `20` bars (`5h`), minimum return `+2.00%` (`> 3x` round-trip fee hurdle)
     - Long: `36` bars (`9h`), minimum return `+1.80%`
   - Requires `close > SMA(8)`, `close > SMA(20)`, current bar return `>= -0.4%`, and Kaufman Efficiency Ratio `>= 0.25` over the medium window to reject choppy mean-reverting bursts.
   - Ranks assets by volatility-adjusted strength (`return / vol_20`) and enters **at most one position** only when the candidate ranks #1 across **all three** windows simultaneously.

4. **Conviction-Based Sizing (`20%`–`100%`)**
   - Starts at `45%` of total equity `E` and adds size up to `100%` only when all three windows align, medium/long momentum exceed `1.4x` their minimum hurdles (`>= +2.80%` and `>= +2.52%`), and directional efficiency reaches `>= 0.45`.
   - Scales down sizing if portfolio drawdown exceeds half the halt threshold (`1.75%`) or very late in the window (`step >= 270`), clamped to whole-number percentages in `[20, 100]` within available `btc`.

5. **Minimum Hold, Cooldown, Exits & Portfolio Drawdown Guard**
   - **Minimum hold**: `4` steps (`1h`), overridden only by a `2.5%` emergency trailing stop from the position peak close in BTC terms.
   - **Trailing stop**: `1.2%` drop from the highest BTC-denominated price observed since entry fill.
   - **Trend-break & rotation exits**: Exits `100%` if short momentum breaks below `-0.4%` with `close < SMA(8)`, medium momentum breaks below `-0.2%` with `close < SMA(20)`, or a peer outperforms by `>= 0.80%` on both short and medium windows while the held asset stalls (`retShort <= +0.1%`).
   - **Cooldown**: `3` steps (`45m`) after a sell fills before opening a new position.
   - **Portfolio drawdown halt**: Halts new entries if mark-to-market portfolio drawdown from running peak reaches `3.5%`.
   - **Minimum-trade compliance guard**: If `filledTrades === 0` late in the window (`step >= 245`), opens a `20%` minimum-size position in the short-term relative-strength leader on confirmation (`barRet > 0`, or unconditionally at `step >= 278`) so the entry never finishes prize-ineligible with `0` trades.
