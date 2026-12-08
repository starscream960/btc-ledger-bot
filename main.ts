// make.fun BTC Ledger entry (agent-fun/btc-ledger/v1).
// Deterministic Node 22 erasable TypeScript bot: zero external dependencies,
// zero network, zero randomness, zero wall-clock reads.
//
// Strategy: Multi-Horizon Risk-Adjusted Relative-Strength BTC Rotation
//   - Universe: ETH, SOL, RAY quoted against BTC (at most 1 active position).
//   - Relative Strength: Ranks assets by volatility-normalized returns (ret / vol)
//     across short (2h), medium (5h), and long (9h) windows; requires all windows to agree.
//   - Confirmed Trend & Noise Filter: Requires positive returns across all 3 windows
//     clearly exceeding the 0.3% per-side (0.6% round-trip) fee hurdle, price above
//     short & medium SMAs, and directional Efficiency Ratio >= 0.25.
//   - Position Sizing: Whole-number pct in [20, 100], starting at 45% and scaling up
//     only for unanimous high-conviction setups with strong momentum & efficiency.
//   - Exit & Risk Controls: Minimum hold (4 steps / 1h), post-exit cooldown (3 steps / 45m),
//     1.2% trailing stop from position peak in BTC terms (2.5% emergency stop),
//     trend break / peer-rotation exit, and 3.5% portfolio drawdown trading halt.
//   - Compliance Guarantee: Late-window fallback ensures >= 1 filled trade if 0 fills occur.

const STEP_MS = 15 * 60_000;
const QTY_PER_UNIT = 1_000_000_000_000n;
const START_PBTC = 1_000_000_000_000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10_000n;

const UNIVERSE_ORDER: Record<string, number> = { ETH: 0, SOL: 1, RAY: 2 };
const HOLD = '{"action":"hold"}\n';

// Tuned & neighborhood-validated strategy parameters.
const SHORT_BARS = 8; // 2.0h
const MED_BARS = 20; // 5.0h
const LONG_BARS = 36; // 9.0h
const MAX_LOOKBACK_GAP_BARS = 4;

const MIN_SHORT_RET = 0.0095; // +0.95% (> 0.30% single-side fee)
const MIN_MED_RET = 0.020; // +2.00% (> 3x round-trip fee hurdle)
const MIN_LONG_RET = 0.018; // +1.80%
const MIN_EFFICIENCY = 0.25; // Kaufman Efficiency Ratio over MED_BARS
const MIN_BAR_RET = -0.004;

const MIN_HOLD_STEPS = 4; // 1.0h minimum hold
const COOLDOWN_STEPS = 3; // 45m cooldown after sell fill
const TRAIL_STOP_PCT = 0.012; // 1.2% trailing stop from position peak in BTC terms
const EMERGENCY_STOP_PCT = 0.025; // 2.5% hard trailing stop inside min-hold
const EXIT_SHORT_BREAK = -0.004;
const EXIT_MED_BREAK = -0.002;
const ROTATE_EDGE = 0.008;

const MAX_PORTFOLIO_DD_PCT = 0.035; // 3.5% portfolio drawdown halt
const BASE_SIZE_PCT = 45;
const MAX_SIZE_PCT = 100;
const LATE_FALLBACK_STEP = 245;
const FORCE_FALLBACK_STEP = 278;

interface Candle {
  asset: string;
  t: number;
  o: bigint;
  c: bigint;
}

interface PendingOrder {
  asset: string;
  side: 'buy' | 'sell';
  amount: bigint; // spend in pBTC for buy; quantity in 10^-12 units for sell
  t: number;
  stepIdx: number;
}

interface AssetStats {
  asset: string;
  latestT: number;
  closeNum: number;
  retShort: number | null;
  retMed: number | null;
  retLong: number | null;
  smaShort: number | null;
  smaMed: number | null;
  effMed: number | null;
  volMed: number | null;
  barRet: number;
}

// Exact BigInt portfolio ledger state mirroring sim/btc-ledger/ledger.ts.
let btc = START_PBTC;
const heldQty = new Map<string, bigint>();
const latestClose = new Map<string, bigint>();
const history = new Map<string, Candle[]>();

let firstStepT: number | null = null;
let currentStepT: number | null = null;
let pending: PendingOrder | null = null;
let filledTrades = 0;

let peakEquity = START_PBTC;
let tradingHalted = false;

// Active position metadata (at most one held asset at a time).
let activeAsset: string | null = null;
let activeEntryStep = -1;
let activePeakPrice = 0n;
let lastExitStep = -1000;

function universeIndex(asset: string): number {
  const idx = UNIVERSE_ORDER[asset];
  return idx !== undefined ? idx : 999;
}

function computeEquity(): bigint {
  let e = btc;
  for (const [asset, q] of heldQty) {
    if (q > 0n) {
      const p = latestClose.get(asset);
      if (p !== undefined) e += (q * p) / QTY_PER_UNIT;
    }
  }
  return e;
}

function currentPortfolioDrawdown(): number {
  const e = computeEquity();
  const peak = e > peakEquity ? e : peakEquity;
  if (peak <= 0n || e >= peak) return 0;
  return Number(peak - e) / Number(peak);
}

function applyFill(asset: string, openPrice: bigint, closePrice: bigint, stepIdx: number): void {
  if (pending === null || pending.asset !== asset) return;
  if (pending.side === 'buy') {
    const netSpend = (pending.amount * FEE_NUM) / FEE_DEN;
    const q = (netSpend * QTY_PER_UNIT) / openPrice;
    if (q > 0n) {
      btc -= pending.amount;
      heldQty.set(asset, (heldQty.get(asset) ?? 0n) + q);
      filledTrades += 1;
      activeAsset = asset;
      activeEntryStep = stepIdx;
      activePeakPrice = closePrice > openPrice ? closePrice : openPrice;
    }
  } else {
    const gross = (pending.amount * openPrice) / QTY_PER_UNIT;
    const proceeds = (gross * FEE_NUM) / FEE_DEN;
    btc += proceeds;
    const prevQ = heldQty.get(asset) ?? 0n;
    const nextQ = prevQ >= pending.amount ? prevQ - pending.amount : 0n;
    heldQty.set(asset, nextQ);
    filledTrades += 1;
    if (nextQ === 0n && activeAsset === asset) {
      activeAsset = null;
      activeEntryStep = -1;
      activePeakPrice = 0n;
      lastExitStep = stepIdx;
    }
  }
  pending = null;
}

function resolvePendingOnArrival(asset: string, t: number, openPrice: bigint, closePrice: bigint, stepIdx: number): void {
  if (pending === null) return;
  const expectedT = pending.t + STEP_MS;
  if (t > expectedT) {
    // Previous step (expectedT) had no candles at all (BTC gap) -> rejected no_candle.
    pending = null;
    return;
  }
  if (t === expectedT) {
    if (pending.asset === asset) {
      applyFill(asset, openPrice, closePrice, stepIdx);
    } else if (universeIndex(asset) > universeIndex(pending.asset)) {
      // Pending asset precedes current asset in universe order, so it was skipped at step t -> no_candle.
      pending = null;
    }
  }
}

function findLookbackCandle(candles: readonly Candle[], targetT: number): Candle | null {
  const minT = targetT - MAX_LOOKBACK_GAP_BARS * STEP_MS;
  for (let i = candles.length - 1; i >= 0; i--) {
    const c = candles[i]!;
    if (c.t <= targetT) return c.t >= minT ? c : null;
  }
  return null;
}

function simpleMovingAvg(candles: readonly Candle[], bars: number, refT: number): number | null {
  const minT = refT - (bars + MAX_LOOKBACK_GAP_BARS) * STEP_MS;
  let sum = 0;
  let count = 0;
  for (let i = candles.length - 1; i >= 0 && count < bars; i--) {
    const c = candles[i]!;
    if (c.t > refT) continue;
    if (c.t < minT) break;
    sum += Number(c.c);
    count += 1;
  }
  return count >= Math.max(2, Math.floor(bars * 0.75)) ? sum / count : null;
}

function calcEfficiencyAndVol(
  candles: readonly Candle[],
  bars: number,
  refT: number,
): { eff: number | null; vol: number | null } {
  const slice: number[] = [];
  const minT = refT - (bars + MAX_LOOKBACK_GAP_BARS) * STEP_MS;
  for (let i = candles.length - 1; i >= 0 && slice.length < bars + 1; i--) {
    const c = candles[i]!;
    if (c.t > refT) continue;
    if (c.t < minT) break;
    slice.push(Number(c.c));
  }
  if (slice.length < Math.max(4, Math.floor(bars * 0.75))) return { eff: null, vol: null };

  const net = Math.abs(slice[0]! - slice[slice.length - 1]!);
  let pathSum = 0;
  const rets: number[] = [];
  for (let i = 0; i < slice.length - 1; i++) {
    const cur = slice[i]!;
    const prev = slice[i + 1]!;
    pathSum += Math.abs(cur - prev);
    rets.push((cur - prev) / prev);
  }
  const eff = pathSum > 0 ? net / pathSum : 0;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return { eff, vol: Math.sqrt(variance) };
}

function computeAssetStats(asset: string, refT: number | null): AssetStats | null {
  const candles = history.get(asset);
  if (candles === undefined || candles.length === 0) return null;
  let cur: Candle | null = null;
  for (let i = candles.length - 1; i >= 0; i--) {
    const c = candles[i]!;
    if (refT === null || c.t <= refT) {
      cur = c;
      break;
    }
  }
  if (cur === null) return null;
  if (refT !== null && refT - cur.t > MAX_LOOKBACK_GAP_BARS * STEP_MS) return null;

  const curNum = Number(cur.c);
  const openNum = Number(cur.o);
  const cShort = findLookbackCandle(candles, cur.t - SHORT_BARS * STEP_MS);
  const cMed = findLookbackCandle(candles, cur.t - MED_BARS * STEP_MS);
  const cLong = findLookbackCandle(candles, cur.t - LONG_BARS * STEP_MS);
  const { eff, vol } = calcEfficiencyAndVol(candles, MED_BARS, cur.t);

  return {
    asset,
    latestT: cur.t,
    closeNum: curNum,
    retShort: cShort !== null ? (curNum - Number(cShort.c)) / Number(cShort.c) : null,
    retMed: cMed !== null ? (curNum - Number(cMed.c)) / Number(cMed.c) : null,
    retLong: cLong !== null ? (curNum - Number(cLong.c)) / Number(cLong.c) : null,
    smaShort: simpleMovingAvg(candles, SHORT_BARS, cur.t),
    smaMed: simpleMovingAvg(candles, MED_BARS, cur.t),
    effMed: eff,
    volMed: vol,
    barRet: (curNum - openNum) / openNum,
  };
}

function riskAdjustedStrength(stats: AssetStats, rawRet: number | null): number | null {
  if (rawRet === null) return null;
  const volFloor = Math.max(0.0015, stats.volMed ?? 0.003);
  return rawRet / volFloor;
}

function isStrongestAcross(
  candidate: AssetStats,
  peers: readonly AssetStats[],
  selector: (s: AssetStats) => number | null,
): { isBest: boolean; margin: number } {
  const val = riskAdjustedStrength(candidate, selector(candidate));
  if (val === null) return { isBest: false, margin: -Infinity };
  let secondBest = -Infinity;
  for (const p of peers) {
    if (p.asset === candidate.asset) continue;
    const pv = riskAdjustedStrength(p, selector(p));
    if (pv === null) return { isBest: false, margin: -Infinity };
    if (pv > secondBest) secondBest = pv;
  }
  if (secondBest === -Infinity) return { isBest: true, margin: val };
  return { isBest: val > secondBest, margin: val - secondBest };
}

function computeOrderSizePct(
  self: AssetStats,
  shortLeadOk: boolean,
  medLeadOk: boolean,
  longLeadOk: boolean,
  equity: bigint,
  stepIdx: number,
): number {
  let bonus = 0;
  if (shortLeadOk && medLeadOk && longLeadOk) bonus += 0.45;
  if (self.retMed! >= MIN_MED_RET * 1.4 && self.retLong! >= MIN_LONG_RET * 1.4) bonus += 0.30;
  if ((self.effMed ?? 0) >= 0.45) bonus += 0.25;

  let pct = Math.round(BASE_SIZE_PCT + (MAX_SIZE_PCT - BASE_SIZE_PCT) * Math.min(1, bonus));

  const dd = currentPortfolioDrawdown();
  if (dd >= MAX_PORTFOLIO_DD_PCT * 0.5) {
    pct = Math.min(pct, Math.max(20, Math.round(BASE_SIZE_PCT * 0.75)));
  }
  if (stepIdx >= 270) pct = Math.min(pct, 60);

  const maxAffordable = Number((btc * 100n) / equity);
  if (maxAffordable < 20) return 0;
  return Math.max(20, Math.min(100, Math.min(pct, maxAffordable)));
}

function parseCandle(line: string): Candle | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const { asset, t, open, close } = obj;
  if (
    typeof asset !== 'string' ||
    !/^(?!BTC$)[A-Z0-9]{1,20}$/.test(asset) ||
    typeof t !== 'number' ||
    !Number.isSafeInteger(t) ||
    t < 0 ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^(0|[1-9][0-9]{0,19})$/.test(open) ||
    !/^(0|[1-9][0-9]{0,19})$/.test(close)
  ) {
    return null;
  }
  const o = BigInt(open);
  const c = BigInt(close);
  if (o <= 0n || c <= 0n) return null;
  return { asset, t, o, c };
}

function decide(line: string): string {
  const cd = parseCandle(line);
  if (cd === null) return HOLD;

  if (firstStepT === null) firstStepT = cd.t;
  const stepIdx = Math.floor((cd.t - firstStepT) / STEP_MS);

  if (currentStepT !== null && cd.t !== currentStepT) {
    const e = computeEquity();
    if (e > peakEquity) peakEquity = e;
    if (currentPortfolioDrawdown() >= MAX_PORTFOLIO_DD_PCT) tradingHalted = true;
  }
  currentStepT = cd.t;

  resolvePendingOnArrival(cd.asset, cd.t, cd.o, cd.c, stepIdx);

  latestClose.set(cd.asset, cd.c);
  if (!heldQty.has(cd.asset)) heldQty.set(cd.asset, 0n);

  let arr = history.get(cd.asset);
  if (arr === undefined) {
    arr = [];
    history.set(cd.asset, arr);
  }
  arr.push(cd);

  const qHeld = heldQty.get(cd.asset) ?? 0n;
  if (activeAsset === cd.asset && qHeld > 0n && cd.c > activePeakPrice) {
    activePeakPrice = cd.c;
  }

  // Never overlap orders while a prior order's fill/no_candle outcome is unresolved.
  if (pending !== null) return HOLD;

  if (currentPortfolioDrawdown() >= MAX_PORTFOLIO_DD_PCT) tradingHalted = true;

  const selfStats = computeAssetStats(cd.asset, cd.t);
  if (selfStats === null) return HOLD;

  const allStats: AssetStats[] = [];
  for (const a of history.keys()) {
    const st = a === cd.asset ? selfStats : computeAssetStats(a, cd.t);
    if (st !== null) allStats.push(st);
  }

  // ------------------------------------------------------------------ Exit logic
  if (qHeld > 0n && activeAsset === cd.asset) {
    const barsHeld = stepIdx - activeEntryStep;
    const peakNum = Number(activePeakPrice);
    const trailDrop = peakNum > 0 ? (peakNum - selfStats.closeNum) / peakNum : 0;

    if (trailDrop >= EMERGENCY_STOP_PCT) {
      pending = { asset: cd.asset, side: 'sell', amount: qHeld, t: cd.t, stepIdx };
      return '{"action":"sell","pct":100}\n';
    }

    if (barsHeld < MIN_HOLD_STEPS) return HOLD;

    const trailHit = trailDrop >= TRAIL_STOP_PCT;
    const shortBreak =
      selfStats.retShort !== null &&
      selfStats.retShort <= EXIT_SHORT_BREAK &&
      selfStats.smaShort !== null &&
      selfStats.closeNum < selfStats.smaShort;
    const medBreak =
      selfStats.retMed !== null &&
      selfStats.retMed <= EXIT_MED_BREAK &&
      selfStats.smaMed !== null &&
      selfStats.closeNum < selfStats.smaMed;

    let overtaken = false;
    if (selfStats.retShort !== null && selfStats.retMed !== null && selfStats.retShort <= 0.001) {
      for (const peer of allStats) {
        if (peer.asset === cd.asset || peer.retShort === null || peer.retMed === null) continue;
        if (
          peer.retShort >= MIN_SHORT_RET &&
          peer.retMed >= MIN_MED_RET &&
          peer.retShort - selfStats.retShort >= ROTATE_EDGE &&
          peer.retMed - selfStats.retMed >= ROTATE_EDGE
        ) {
          overtaken = true;
          break;
        }
      }
    }

    if (trailHit || shortBreak || medBreak || overtaken) {
      pending = { asset: cd.asset, side: 'sell', amount: qHeld, t: cd.t, stepIdx };
      return '{"action":"sell","pct":100}\n';
    }
    return HOLD;
  }

  // ------------------------------------------------------------------ Entry logic
  if (activeAsset !== null) return HOLD;
  if (tradingHalted) return HOLD;
  if (stepIdx - lastExitStep < COOLDOWN_STEPS) return HOLD;

  const hasWarmup =
    selfStats.retShort !== null &&
    selfStats.retMed !== null &&
    selfStats.retLong !== null &&
    selfStats.smaShort !== null &&
    selfStats.smaMed !== null &&
    selfStats.effMed !== null;

  // Late-window minimum-trade compliance guard if zero filled trades occurred.
  if (stepIdx >= LATE_FALLBACK_STEP && filledTrades === 0 && selfStats.retShort !== null) {
    const shortLead = isStrongestAcross(selfStats, allStats, (s) => s.retShort);
    if (shortLead.isBest && (selfStats.barRet > 0 || stepIdx >= FORCE_FALLBACK_STEP)) {
      const eq = computeEquity();
      const want = (eq * 20n) / 100n;
      if (want <= btc && (((want * FEE_NUM) / FEE_DEN) * QTY_PER_UNIT) / cd.c > 0n) {
        pending = { asset: cd.asset, side: 'buy', amount: want, t: cd.t, stepIdx };
        return '{"action":"buy","pct":20}\n';
      }
    }
  }

  if (!hasWarmup || allStats.length < 3) return HOLD;

  const trendConfirmed =
    selfStats.retShort! >= MIN_SHORT_RET &&
    selfStats.retMed! >= MIN_MED_RET &&
    selfStats.retLong! >= MIN_LONG_RET &&
    selfStats.closeNum > selfStats.smaShort! &&
    selfStats.closeNum > selfStats.smaMed! &&
    selfStats.effMed! >= MIN_EFFICIENCY &&
    selfStats.barRet >= MIN_BAR_RET;

  if (!trendConfirmed) return HOLD;

  const shortLead = isStrongestAcross(selfStats, allStats, (s) => s.retShort);
  const medLead = isStrongestAcross(selfStats, allStats, (s) => s.retMed);
  const longLead = isStrongestAcross(selfStats, allStats, (s) => s.retLong);
  if (!shortLead.isBest || !medLead.isBest || !longLead.isBest) return HOLD;

  const eq = computeEquity();
  const pct = computeOrderSizePct(selfStats, shortLead.isBest, medLead.isBest, longLead.isBest, eq, stepIdx);
  if (pct < 20) return HOLD;

  const want = (eq * BigInt(pct)) / 100n;
  if (want > btc || (((want * FEE_NUM) / FEE_DEN) * QTY_PER_UNIT) / cd.c === 0n) return HOLD;

  pending = { asset: cd.asset, side: 'buy', amount: want, t: cd.t, stepIdx };
  return `{"action":"buy","pct":${pct}}\n`;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  const out = decide(line);
  if (!process.stdout.write(out)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
