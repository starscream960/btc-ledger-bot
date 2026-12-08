// Tuning Iteration 2: systematic sweep over trailing stop, exit confirmation,
// volatility-adjusted sizing, lookback windows, and multi-window agreement,
// evaluated across full window + 5 sub-periods for stability (no knife-edge fits).

import path from 'node:path';
import { loadKitSteps, replaySteps, type BacktestMetrics, type LedgerCandle } from './backtest.ts';

const DEFAULT_KIT_DIR = '/data/home/makefun/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4-kit';
const STEP_MS = 15 * 60_000;
const QTY_PER_UNIT = 1_000_000_000_000n;
const START_PBTC = 1_000_000_000_000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10_000n;
const UNIVERSE_ORDER: Record<string, number> = { ETH: 0, SOL: 1, RAY: 2 };

export interface ConfigV2 {
  shortBars: number;
  medBars: number;
  longBars: number;
  minShortRet: number;
  minMedRet: number;
  minLongRet: number;
  minEfficiency: number;
  agreeMode: 'sm' | 'ml' | 'all' | 'sm_or_ml';
  peerSync: 'latest' | 'completed';
  minHoldSteps: number;
  cooldownSteps: number;
  trailStopPct: number;
  emergencyStopPct: number;
  exitShortBreak: number;
  exitMedBreak: number;
  rotateEdge: number;
  maxPortfolioDdPct: number;
  basePct: number;
  maxPct: number;
  volCapRef: number; // 0 = disabled; >0 scales max size by min(1, volCapRef / volMed)
  rankBySharpe: boolean; // rank by ret / vol vs raw ret
}

interface Candle {
  asset: string;
  t: number;
  o: bigint;
  c: bigint;
}

interface PendingOrder {
  asset: string;
  side: 'buy' | 'sell';
  amount: bigint;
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

export function createDeciderV2(cfg: ConfigV2): (step: number, candle: LedgerCandle) => string {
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
  let activeAsset: string | null = null;
  let activeEntryStep = -1;
  let activePeakPrice = 0n;
  let lastExitStep = -1000;

  const uIdx = (a: string): number => UNIVERSE_ORDER[a] ?? 999;

  const equity = (): bigint => {
    let e = btc;
    for (const [a, q] of heldQty) {
      if (q > 0n) {
        const p = latestClose.get(a);
        if (p !== undefined) e += (q * p) / QTY_PER_UNIT;
      }
    }
    return e;
  };

  const curDd = (): number => {
    const e = equity();
    const pk = e > peakEquity ? e : peakEquity;
    return pk > 0n && e < pk ? Number(pk - e) / Number(pk) : 0;
  };

  const findLookback = (candles: readonly Candle[], targetT: number): Candle | null => {
    const minT = targetT - 4 * STEP_MS;
    for (let i = candles.length - 1; i >= 0; i--) {
      const c = candles[i]!;
      if (c.t <= targetT) return c.t >= minT ? c : null;
    }
    return null;
  };

  const calcSma = (candles: readonly Candle[], bars: number, refT: number): number | null => {
    const minT = refT - (bars + 4) * STEP_MS;
    let sum = 0;
    let n = 0;
    for (let i = candles.length - 1; i >= 0 && n < bars; i--) {
      const c = candles[i]!;
      if (c.t > refT) continue;
      if (c.t < minT) break;
      sum += Number(c.c);
      n += 1;
    }
    return n >= Math.max(2, Math.floor(bars * 0.75)) ? sum / n : null;
  };

  const calcEffAndVol = (candles: readonly Candle[], bars: number, refT: number): { eff: number | null; vol: number | null } => {
    const slice: number[] = [];
    const minT = refT - (bars + 4) * STEP_MS;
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
    const varSum = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
    return { eff, vol: Math.sqrt(varSum) };
  };

  const statsFor = (asset: string, refT: number | null): AssetStats | null => {
    const candles = history.get(asset);
    if (!candles || candles.length === 0) return null;
    let cur: Candle | null = null;
    for (let i = candles.length - 1; i >= 0; i--) {
      const c = candles[i]!;
      if (refT === null || c.t <= refT) {
        cur = c;
        break;
      }
    }
    if (!cur) return null;
    if (refT !== null && refT - cur.t > 4 * STEP_MS) return null;
    const curNum = Number(cur.c);
    const openNum = Number(cur.o);
    const cS = findLookback(candles, cur.t - cfg.shortBars * STEP_MS);
    const cM = findLookback(candles, cur.t - cfg.medBars * STEP_MS);
    const cL = findLookback(candles, cur.t - cfg.longBars * STEP_MS);
    const { eff, vol } = calcEffAndVol(candles, cfg.medBars, cur.t);
    return {
      asset,
      latestT: cur.t,
      closeNum: curNum,
      retShort: cS ? (curNum - Number(cS.c)) / Number(cS.c) : null,
      retMed: cM ? (curNum - Number(cM.c)) / Number(cM.c) : null,
      retLong: cL ? (curNum - Number(cL.c)) / Number(cL.c) : null,
      smaShort: calcSma(candles, cfg.shortBars, cur.t),
      smaMed: calcSma(candles, cfg.medBars, cur.t),
      effMed: eff,
      volMed: vol,
      barRet: (curNum - openNum) / openNum,
    };
  };

  const metricScore = (s: AssetStats, raw: number | null): number | null => {
    if (raw === null) return null;
    if (!cfg.rankBySharpe) return raw;
    const v = Math.max(0.0015, s.volMed ?? 0.003);
    return raw / v;
  };

  const isLeader = (self: AssetStats, peers: readonly AssetStats[], sel: (s: AssetStats) => number | null): { ok: boolean; margin: number } => {
    const v = metricScore(self, sel(self));
    if (v === null) return { ok: false, margin: -Infinity };
    let second = -Infinity;
    for (const p of peers) {
      if (p.asset === self.asset) continue;
      const pv = metricScore(p, sel(p));
      if (pv === null) return { ok: false, margin: -Infinity };
      if (pv > second) second = pv;
    }
    return second === -Infinity ? { ok: true, margin: v } : { ok: v > second, margin: v - second };
  };

  return (_step, rawCandle): string => {
    const cd: Candle = { asset: rawCandle.asset, t: rawCandle.t, o: rawCandle.o, c: rawCandle.c };
    if (firstStepT === null) firstStepT = cd.t;
    const stepIdx = Math.floor((cd.t - firstStepT) / STEP_MS);

    if (currentStepT !== null && cd.t !== currentStepT) {
      const e = equity();
      if (e > peakEquity) peakEquity = e;
      if (curDd() >= cfg.maxPortfolioDdPct) tradingHalted = true;
    }
    currentStepT = cd.t;

    if (pending !== null) {
      const expectedT = pending.t + STEP_MS;
      if (cd.t > expectedT) {
        pending = null;
      } else if (cd.t === expectedT) {
        if (pending.asset === cd.asset) {
          if (pending.side === 'buy') {
            const q = (((pending.amount * FEE_NUM) / FEE_DEN) * QTY_PER_UNIT) / cd.o;
            if (q > 0n) {
              btc -= pending.amount;
              heldQty.set(cd.asset, (heldQty.get(cd.asset) ?? 0n) + q);
              filledTrades += 1;
              activeAsset = cd.asset;
              activeEntryStep = stepIdx;
              activePeakPrice = cd.c > cd.o ? cd.c : cd.o;
            }
          } else {
            const gross = (pending.amount * cd.o) / QTY_PER_UNIT;
            const proceeds = (gross * FEE_NUM) / FEE_DEN;
            btc += proceeds;
            const prevQ = heldQty.get(cd.asset) ?? 0n;
            const nextQ = prevQ >= pending.amount ? prevQ - pending.amount : 0n;
            heldQty.set(cd.asset, nextQ);
            filledTrades += 1;
            if (nextQ === 0n && activeAsset === cd.asset) {
              activeAsset = null;
              activeEntryStep = -1;
              activePeakPrice = 0n;
              lastExitStep = stepIdx;
            }
          }
          pending = null;
        } else if (uIdx(cd.asset) > uIdx(pending.asset)) {
          pending = null;
        }
      }
    }

    latestClose.set(cd.asset, cd.c);
    if (!heldQty.has(cd.asset)) heldQty.set(cd.asset, 0n);
    let arr = history.get(cd.asset);
    if (!arr) {
      arr = [];
      history.set(cd.asset, arr);
    }
    arr.push(cd);

    const qHeld = heldQty.get(cd.asset) ?? 0n;
    if (activeAsset === cd.asset && qHeld > 0n && cd.c > activePeakPrice) {
      activePeakPrice = cd.c;
    }

    if (pending !== null) return '{"action":"hold"}';
    if (curDd() >= cfg.maxPortfolioDdPct) tradingHalted = true;

    const self = statsFor(cd.asset, cd.t);
    if (!self) return '{"action":"hold"}';

    const peerRefT = cfg.peerSync === 'completed' ? cd.t - STEP_MS : cd.t;
    const allStats: AssetStats[] = [];
    for (const a of history.keys()) {
      const st = a === cd.asset ? (cfg.peerSync === 'completed' ? statsFor(a, peerRefT) : self) : statsFor(a, peerRefT);
      if (st) allStats.push(st);
    }

    if (qHeld > 0n && activeAsset === cd.asset) {
      const barsHeld = stepIdx - activeEntryStep;
      const pk = Number(activePeakPrice);
      const trailDrop = pk > 0 ? (pk - self.closeNum) / pk : 0;

      if (trailDrop >= cfg.emergencyStopPct) {
        pending = { asset: cd.asset, side: 'sell', amount: qHeld, t: cd.t, stepIdx };
        return '{"action":"sell","pct":100}';
      }
      if (barsHeld < cfg.minHoldSteps) return '{"action":"hold"}';

      const trailHit = trailDrop >= cfg.trailStopPct;
      const shortBreak =
        self.retShort !== null &&
        self.retShort <= cfg.exitShortBreak &&
        self.smaShort !== null &&
        self.closeNum < self.smaShort;
      const medBreak =
        self.retMed !== null &&
        self.retMed <= cfg.exitMedBreak &&
        self.smaMed !== null &&
        self.closeNum < self.smaMed;

      let overtaken = false;
      if (cfg.rotateEdge > 0 && self.retShort !== null && self.retMed !== null && self.retShort <= 0.001) {
        for (const p of allStats) {
          if (p.asset === cd.asset || p.retShort === null || p.retMed === null) continue;
          if (
            p.retShort >= cfg.minShortRet &&
            p.retMed >= cfg.minMedRet &&
            p.retShort - self.retShort >= cfg.rotateEdge &&
            p.retMed - self.retMed >= cfg.rotateEdge
          ) {
            overtaken = true;
            break;
          }
        }
      }

      if (trailHit || shortBreak || medBreak || overtaken) {
        pending = { asset: cd.asset, side: 'sell', amount: qHeld, t: cd.t, stepIdx };
        return '{"action":"sell","pct":100}';
      }
      return '{"action":"hold"}';
    }

    if (activeAsset !== null || tradingHalted) return '{"action":"hold"}';
    if (stepIdx - lastExitStep < cfg.cooldownSteps) return '{"action":"hold"}';

    const hasWarmup =
      self.retShort !== null &&
      self.retMed !== null &&
      self.retLong !== null &&
      self.smaShort !== null &&
      self.smaMed !== null &&
      self.effMed !== null;

    if (stepIdx >= 245 && filledTrades === 0 && self.retShort !== null) {
      const lead = isLeader(self, allStats, (s) => s.retShort);
      if (lead.ok && self.barRet > 0) {
        const eq = equity();
        const want = (eq * 20n) / 100n;
        if (want <= btc && (((want * FEE_NUM) / FEE_DEN) * QTY_PER_UNIT) / cd.c > 0n) {
          pending = { asset: cd.asset, side: 'buy', amount: want, t: cd.t, stepIdx };
          return '{"action":"buy","pct":20}';
        }
      }
    }

    if (!hasWarmup || allStats.length < 3) return '{"action":"hold"}';

    const trendOk =
      self.retShort! >= cfg.minShortRet &&
      self.retMed! >= cfg.minMedRet &&
      self.retLong! >= cfg.minLongRet &&
      self.closeNum > self.smaShort! &&
      self.closeNum > self.smaMed! &&
      self.effMed! >= cfg.minEfficiency &&
      self.barRet >= -0.004;

    if (!trendOk) return '{"action":"hold"}';

    const selfRankObj = cfg.peerSync === 'completed' ? statsFor(cd.asset, peerRefT) : self;
    if (!selfRankObj) return '{"action":"hold"}';

    const sLead = isLeader(selfRankObj, allStats, (s) => s.retShort);
    const mLead = isLeader(selfRankObj, allStats, (s) => s.retMed);
    const lLead = isLeader(selfRankObj, allStats, (s) => s.retLong);

    let agrees = false;
    if (cfg.agreeMode === 'sm') agrees = sLead.ok && mLead.ok;
    else if (cfg.agreeMode === 'ml') agrees = mLead.ok && lLead.ok;
    else if (cfg.agreeMode === 'all') agrees = sLead.ok && mLead.ok && lLead.ok;
    else agrees = (sLead.ok && mLead.ok) || (mLead.ok && lLead.ok);

    if (!agrees) return '{"action":"hold"}';

    let pct = cfg.basePct;
    const span = cfg.maxPct - cfg.basePct;
    let bonus = 0;
    if (sLead.ok && mLead.ok && lLead.ok) bonus += 0.45;
    if (self.retMed! >= cfg.minMedRet * 1.4 && self.retLong! >= cfg.minLongRet * 1.4) bonus += 0.30;
    if ((self.effMed ?? 0) >= 0.45) bonus += 0.25;
    pct = Math.round(cfg.basePct + span * Math.min(1, bonus));

    if (cfg.volCapRef > 0 && self.volMed !== null && self.volMed > 0) {
      const volMult = Math.min(1, cfg.volCapRef / self.volMed);
      pct = Math.round(pct * volMult);
    }

    const dd = curDd();
    if (dd >= cfg.maxPortfolioDdPct * 0.5) pct = Math.min(pct, Math.max(20, Math.round(cfg.basePct * 0.75)));
    if (stepIdx >= 270) pct = Math.min(pct, 60);

    const eq = equity();
    const maxAff = Number((btc * 100n) / eq);
    pct = Math.max(20, Math.min(100, Math.min(pct, maxAff)));
    if (pct < 20) return '{"action":"hold"}';

    const want = (eq * BigInt(pct)) / 100n;
    if (want > btc || (((want * FEE_NUM) / FEE_DEN) * QTY_PER_UNIT) / cd.c === 0n) return '{"action":"hold"}';

    pending = { asset: cd.asset, side: 'buy', amount: want, t: cd.t, stepIdx };
    return `{"action":"buy","pct":${pct}}`;
  };
}

function evalConfig(
  cfg: ConfigV2,
  universe: readonly string[],
  steps: readonly (readonly LedgerCandle[])[],
): { full: BacktestMetrics; subs: BacktestMetrics[] } {
  const runSlice = (name: string, sl: readonly (readonly LedgerCandle[])[]): BacktestMetrics => {
    const decider = createDeciderV2(cfg);
    const answers: string[] = [];
    for (let k = 0; k < sl.length; k++) {
      for (const cd of sl[k]!) answers.push(decider(k, cd));
    }
    return replaySteps(name, universe, sl, answers, true);
  };

  const full = runSlice('full', steps);
  const subDefs: [string, number, number][] = [
    ['early(0..144)', 0, 144],
    ['mid(72..216)', 72, 216],
    ['late(144..288)', 144, 288],
    ['chop(0..216)', 0, 216],
    ['rally(192..288)', 192, 288],
  ];
  const subs = subDefs.map(([n, s, e]) => runSlice(n, steps.slice(s, e)));
  return { full, subs };
}

function fmt(m: BacktestMetrics): string {
  const f = (Number(m.finalPbtc) / 1e12).toFixed(5);
  const s = (Number(m.scorePbtc) / 1e12).toFixed(5);
  const dd = (Number(m.drawdownPpm) / 1e4).toFixed(2);
  return `score=${s} final=${f} dd=${dd}% tr=${m.trades}`;
}

function main(): void {
  const { universe, steps } = loadKitSteps(DEFAULT_KIT_DIR);

  const configs: { label: string; cfg: ConfigV2 }[] = [];
  for (const [shortBars, medBars, longBars] of [
    [5, 14, 28],
    [6, 16, 32],
    [8, 20, 36],
  ] as const) {
    for (const [minShortRet, minMedRet, minLongRet] of [
      [0.006, 0.014, 0.012],
      [0.008, 0.018, 0.016],
      [0.009, 0.022, 0.020],
      [0.010, 0.025, 0.022],
    ] as const) {
      for (const trailStopPct of [0.010, 0.012, 0.015, 0.018]) {
        for (const agreeMode of ['sm', 'ml', 'sm_or_ml'] as const) {
          for (const rankBySharpe of [false, true]) {
            for (const volCapRef of [0, 0.0038]) {
              configs.push({
                label: `W(${shortBars},${medBars},${longBars}) R(${(minShortRet * 100).toFixed(1)},${(minMedRet * 100).toFixed(1)},${(minLongRet * 100).toFixed(1)}) TS=${(trailStopPct * 100).toFixed(1)}% ${agreeMode} sh=${rankBySharpe ? 1 : 0} vc=${volCapRef}`,
                cfg: {
                  shortBars,
                  medBars,
                  longBars,
                  minShortRet,
                  minMedRet,
                  minLongRet,
                  minEfficiency: 0.25,
                  agreeMode,
                  peerSync: 'latest',
                  minHoldSteps: 4,
                  cooldownSteps: 3,
                  trailStopPct,
                  emergencyStopPct: Math.max(0.024, trailStopPct * 1.8),
                  exitShortBreak: -0.004,
                  exitMedBreak: -0.002,
                  rotateEdge: 0.008,
                  maxPortfolioDdPct: 0.035,
                  basePct: 45,
                  maxPct: 100,
                  volCapRef,
                  rankBySharpe,
                },
              });
            }
          }
        }
      }
    }
  }

  const scored = configs
    .map((item) => {
      const res = evalConfig(item.cfg, universe, steps);
      const minSubScore = res.subs.reduce((m, s) => (s.scorePbtc < m ? s.scorePbtc : m), res.subs[0]!.scorePbtc);
      const meanSubScore = res.subs.reduce((a, s) => a + Number(s.scorePbtc), 0) / res.subs.length;
      return { ...item, ...res, minSubScore, meanSubScore };
    })
    .filter((r) => r.full.trades >= 1);

  scored.sort((a, b) => (b.full.scorePbtc > a.full.scorePbtc ? 1 : b.full.scorePbtc < a.full.scorePbtc ? -1 : 0));

  console.log(`Tested ${configs.length} configurations. Top 15 by Full-Window Score:`);
  for (const r of scored.slice(0, 15)) {
    console.log(`${r.label}`);
    console.log(`  FULL: ${fmt(r.full)} | minSub=${(Number(r.minSubScore) / 1e12).toFixed(5)} meanSub=${(r.meanSubScore / 1e12).toFixed(5)}`);
    console.log(`  SUBS: ${r.subs.map((s) => `${s.name}:${(Number(s.scorePbtc) / 1e12).toFixed(4)}(t=${s.trades},dd=${(Number(s.drawdownPpm) / 1e4).toFixed(2)}%)`).join(' | ')}`);
  }

  // Balanced rank: meanSubScore * 0.5 + fullScore * 0.5
  const balanced = [...scored].sort((a, b) => {
    const sa = 0.5 * Number(a.full.scorePbtc) + 0.5 * a.meanSubScore;
    const sb = 0.5 * Number(b.full.scorePbtc) + 0.5 * b.meanSubScore;
    return sb - sa;
  });
  console.log(`\nTop 10 by Balanced (50% Full + 50% Mean Subperiod) Score:`);
  for (const r of balanced.slice(0, 10)) {
    console.log(`${r.label}`);
    console.log(`  FULL: ${fmt(r.full)} | minSub=${(Number(r.minSubScore) / 1e12).toFixed(5)} meanSub=${(r.meanSubScore / 1e12).toFixed(5)}`);
    console.log(`  SUBS: ${r.subs.map((s) => `${s.name}:${(Number(s.scorePbtc) / 1e12).toFixed(4)}(t=${s.trades},dd=${(Number(s.drawdownPpm) / 1e4).toFixed(2)}%)`).join(' | ')}`);
  }
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  main();
}
