// Exact local backtester for agent-fun/btc-ledger/v1.
// Mirrors sim/btc-ledger/dataset.ts, ledger.ts, and engine.ts in pure Node 22 erasable TypeScript.
// Runs bots in true lockstep (one candle line -> one decision line) over child-process stdio,
// plus deterministic double-run verification, optional sub-period slicing, and baseline comparison.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const DEFAULT_KIT_DIR = '/data/home/makefun/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4-kit';
const STEP_MS = 15 * 60_000;
const PBTC_PER_BTC = 10n ** 12n;
const START_PBTC = PBTC_PER_BTC;
const QTY_PER_UNIT = 10n ** 12n;
const FEE_BPS = 30n;
const BPS = 10_000n;

interface UsdCandle {
  t: number;
  o: bigint;
  h: bigint;
  l: bigint;
  c: bigint;
}

export interface LedgerCandle {
  asset: string;
  t: number;
  o: bigint;
  h: bigint;
  l: bigint;
  c: bigint;
  v: bigint;
}

interface Manifest {
  universe: string[];
  window: { start_ms: number; end_ms: number; steps: number };
  step_ms: number;
}

export type Decision = { action: 'hold' } | { action: 'buy' | 'sell'; pct: number };

interface Pending {
  asset: string;
  side: 'buy' | 'sell';
  amount: bigint;
  step: number;
}

export interface BacktestMetrics {
  name: string;
  steps: number;
  lines: number;
  scorePbtc: bigint;
  finalPbtc: bigint;
  keepNum: bigint;
  keepDen: bigint;
  drawdownPpm: bigint;
  trades: number;
  perAssetTrades: Record<string, number>;
  rejected: number;
  malformed: number;
  feesPbtc: bigint;
  perAssetFees: Record<string, bigint>;
  deterministic: boolean;
  tokens: string[];
  curve: bigint[];
}

const maxBig = (...xs: bigint[]): bigint => xs.reduce((a, b) => (b > a ? b : a));
const minBig = (...xs: bigint[]): bigint => xs.reduce((a, b) => (b < a ? b : a));
const valueOf = (qty: bigint, price: bigint): bigint => (qty * price) / QTY_PER_UNIT;
const afterFee = (x: bigint): bigint => (x * (BPS - FEE_BPS)) / BPS;

function readUsdSeries(filePath: string): Map<number, UsdCandle> {
  const raw = zlib.gunzipSync(fs.readFileSync(filePath)).toString('utf8');
  const map = new Map<number, UsdCandle>();
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const obj = JSON.parse(line) as { t: number; o: string; h: string; l: string; c: string };
    map.set(obj.t, {
      t: obj.t,
      o: BigInt(obj.o),
      h: BigInt(obj.h),
      l: BigInt(obj.l),
      c: BigInt(obj.c),
    });
  }
  return map;
}

function btcQuotedCandle(asset: string, a: UsdCandle, btc: UsdCandle): LedgerCandle {
  const o = (a.o * PBTC_PER_BTC) / btc.o;
  const c = (a.c * PBTC_PER_BTC) / btc.c;
  return {
    asset,
    t: a.t,
    o,
    h: maxBig(o, c, (a.h * PBTC_PER_BTC) / btc.l),
    l: minBig(o, c, (a.l * PBTC_PER_BTC) / btc.h),
    c,
    v: 0n,
  };
}

export function loadKitSteps(kitDir: string): { universe: string[]; steps: LedgerCandle[][] } {
  const manifest = JSON.parse(fs.readFileSync(path.join(kitDir, 'dataset', 'manifest.json'), 'utf8')) as Manifest;
  const btcMap = readUsdSeries(path.join(kitDir, 'dataset', 'candles', 'BTC.ndjson.gz'));
  const assetMaps = manifest.universe.map((asset) => [
    asset,
    readUsdSeries(path.join(kitDir, 'dataset', 'candles', `${asset}.ndjson.gz`)),
  ] as const);

  const steps: LedgerCandle[][] = [];
  for (let k = 0; k < manifest.window.steps; k++) {
    const t = manifest.window.start_ms + (k + 1) * STEP_MS;
    const btc = btcMap.get(t);
    const step: LedgerCandle[] = [];
    if (btc !== undefined) {
      for (const [asset, map] of assetMaps) {
        const a = map.get(t);
        if (a !== undefined) step.push(btcQuotedCandle(asset, a, btc));
      }
    }
    steps.push(step);
  }
  return { universe: manifest.universe, steps };
}

export function encodeCandleLine(c: LedgerCandle): string {
  return `{"asset":${JSON.stringify(c.asset)},"t":${c.t},"open":"${c.o}","high":"${c.h}","low":"${c.l}","close":"${c.c}","volume":"${c.v}"}\n`;
}

export function parseDecision(line: string): Decision | null {
  let x: unknown;
  try {
    x = JSON.parse(line);
  } catch {
    return null;
  }
  if (x === null || typeof x !== 'object' || Array.isArray(x)) return null;
  const o = x as Record<string, unknown>;
  const keys = Object.keys(o).sort().join(',');
  if (o.action === 'hold') return keys === 'action' ? { action: 'hold' } : null;
  if (o.action !== 'buy' && o.action !== 'sell') return null;
  if (keys !== 'action,pct') return null;
  const pct = o.pct;
  if (typeof pct !== 'number' || !Number.isInteger(pct) || pct < 20 || pct > 100) return null;
  return { action: o.action, pct };
}

function tokenOf(d: Decision | null): string {
  if (d === null) return 'x';
  if (d.action === 'hold') return 'h';
  return `${d.action === 'buy' ? 'b' : 's'}${d.pct}`;
}

export function replaySteps(
  name: string,
  universe: readonly string[],
  steps: readonly (readonly LedgerCandle[])[],
  decisions: readonly string[],
  deterministic = true,
): BacktestMetrics {
  let btc = START_PBTC;
  const qty = new Map<string, bigint>(universe.map((a) => [a, 0n]));
  const latest = new Map<string, bigint>();
  const curve: bigint[] = [START_PBTC];
  let pending: Pending[] = [];
  let trades = 0;
  let rejected = 0;
  let malformed = 0;
  let feesPbtc = 0n;
  const perAssetTrades: Record<string, number> = Object.fromEntries(universe.map((a) => [a, 0]));
  const perAssetFees: Record<string, bigint> = Object.fromEntries(universe.map((a) => [a, 0n]));
  const tokens: string[] = [];

  const equity = (): bigint => {
    let e = btc;
    for (const [a, q] of qty) {
      if (q > 0n) e += valueOf(q, latest.get(a)!);
    }
    return e;
  };

  let idx = 0;
  const lastStep = steps.length - 1;

  for (let k = 0; k < steps.length; k++) {
    const step = steps[k]!;
    const opens = new Map(step.map((cd) => [cd.asset, cd.o]));
    for (const p of pending) {
      const open = opens.get(p.asset);
      if (open === undefined) {
        rejected += 1;
        continue;
      }
      if (p.side === 'buy') {
        const q = (afterFee(p.amount) * QTY_PER_UNIT) / open;
        if (q === 0n) {
          rejected += 1;
          continue;
        }
        const fee = p.amount - afterFee(p.amount);
        btc -= p.amount;
        qty.set(p.asset, qty.get(p.asset)! + q);
        trades += 1;
        perAssetTrades[p.asset] = (perAssetTrades[p.asset] ?? 0) + 1;
        feesPbtc += fee;
        perAssetFees[p.asset] = (perAssetFees[p.asset] ?? 0n) + fee;
      } else {
        const gross = valueOf(p.amount, open);
        const proceeds = afterFee(gross);
        const fee = gross - proceeds;
        btc += proceeds;
        qty.set(p.asset, qty.get(p.asset)! - p.amount);
        trades += 1;
        perAssetTrades[p.asset] = (perAssetTrades[p.asset] ?? 0) + 1;
        feesPbtc += fee;
        perAssetFees[p.asset] = (perAssetFees[p.asset] ?? 0n) + fee;
      }
    }
    pending = [];

    for (const cd of step) {
      latest.set(cd.asset, cd.c);
      const rawAnswer = decisions[idx++]!;
      const d = parseDecision(rawAnswer);
      tokens.push(tokenOf(d));
      if (d === null) {
        rejected += 1;
        malformed += 1;
        continue;
      }
      if (d.action === 'hold') continue;
      if (k === lastStep) {
        rejected += 1;
        continue;
      }
      const want = (equity() * BigInt(d.pct)) / 100n;
      if (d.action === 'buy') {
        const waiting = pending.reduce((s, p) => (p.side === 'buy' ? s + p.amount : s), 0n);
        if (want > btc - waiting) {
          rejected += 1;
          continue;
        }
        pending.push({ asset: cd.asset, side: 'buy', amount: want, step: k });
      } else {
        const selling = pending.reduce((s, p) => (p.side === 'sell' && p.asset === cd.asset ? s + p.amount : s), 0n);
        const left = qty.get(cd.asset)! - selling;
        if (left <= 0n) {
          rejected += 1;
          continue;
        }
        const q = (want * QTY_PER_UNIT) / cd.c;
        if (q === 0n) {
          rejected += 1;
          continue;
        }
        pending.push({ asset: cd.asset, side: 'sell', amount: q >= left ? left : q, step: k });
      }
    }
    curve.push(equity());
  }

  for (const _p of pending) rejected += 1;
  pending = [];

  for (const a of universe) {
    const q = qty.get(a)!;
    if (q === 0n) continue;
    const price = latest.get(a)!;
    const gross = valueOf(q, price);
    const proceeds = afterFee(gross);
    const fee = gross - proceeds;
    btc += proceeds;
    qty.set(a, 0n);
    feesPbtc += fee;
    perAssetFees[a] = (perAssetFees[a] ?? 0n) + fee;
  }
  curve.push(btc);

  let peak = curve[0]!;
  let keepNum = 1n;
  let keepDen = 1n;
  for (const e of curve) {
    if (e > peak) peak = e;
    if (e * keepDen < keepNum * peak) {
      keepNum = e;
      keepDen = peak;
    }
  }
  const finalPbtc = curve[curve.length - 1]!;
  const scorePbtc = (finalPbtc * keepNum) / keepDen;
  const drawdownPpm = ((keepDen - keepNum) * 1_000_000n) / keepDen;

  return {
    name,
    steps: steps.length,
    lines: idx,
    scorePbtc,
    finalPbtc,
    keepNum,
    keepDen,
    drawdownPpm,
    trades,
    perAssetTrades,
    rejected,
    malformed,
    feesPbtc,
    perAssetFees,
    deterministic,
    tokens,
    curve,
  };
}

export async function runBotLockstep(
  cmd: string,
  args: readonly string[],
  steps: readonly (readonly LedgerCandle[])[],
): Promise<string[]> {
  const inputLines: string[] = [];
  for (const step of steps) {
    for (const c of step) inputLines.push(encodeCandleLine(c));
  }

  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const answers: string[] = [];
    let buf = Buffer.alloc(0);
    let stderr = '';
    let sent = 0;

    const fail = (err: Error): void => {
      child.kill('SIGKILL');
      reject(err);
    };

    const sendNext = (): void => {
      if (sent >= inputLines.length) {
        child.stdin.end();
        return;
      }
      const ok = child.stdin.write(inputLines[sent++]!);
      if (!ok) child.stdin.once('drain', () => {});
    };

    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    child.stdout.on('data', (chunk: Buffer) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      for (let nl = buf.indexOf(0x0a); nl !== -1; nl = buf.indexOf(0x0a)) {
        const line = buf.subarray(0, nl).toString('utf8');
        buf = buf.subarray(nl + 1);
        answers.push(line);
        if (answers.length > sent) {
          return fail(new Error(`bot wrote extra line (${answers.length} > ${sent})`));
        }
        sendNext();
      }
    });

    child.on('error', fail);

    child.on('close', (code) => {
      if (buf.length > 0) answers.push(buf.toString('utf8'));
      if (code !== 0) {
        return reject(new Error(`bot exited with code ${code}: ${stderr}`));
      }
      if (answers.length !== inputLines.length) {
        return reject(new Error(`bot answered ${answers.length} of ${inputLines.length} lines`));
      }
      resolve(answers);
    });

    // Send the first candle line to kick off lockstep exchange.
    sendNext();
  });
}

export async function backtestBot(
  name: string,
  cmd: string,
  args: readonly string[],
  universe: readonly string[],
  steps: readonly (readonly LedgerCandle[])[],
): Promise<BacktestMetrics> {
  const run1 = await runBotLockstep(cmd, args, steps);
  const run2 = await runBotLockstep(cmd, args, steps);
  const m1 = replaySteps(name, universe, steps, run1, true);
  const m2 = replaySteps(name, universe, steps, run2, true);
  const deterministic = m1.tokens.length === m2.tokens.length && m1.tokens.every((t, i) => t === m2.tokens[i]);
  m1.deterministic = deterministic;
  return m1;
}

function fmtBtc(pbtc: bigint): string {
  const sign = pbtc < 0n ? '-' : '';
  const abs = pbtc < 0n ? -pbtc : pbtc;
  const whole = abs / PBTC_PER_BTC;
  const frac = (abs % PBTC_PER_BTC).toString().padStart(12, '0');
  return `${sign}${whole}.${frac.slice(0, 6)}`;
}

function fmtPct(ppm: bigint): string {
  return `${(Number(ppm) / 10_000).toFixed(4)}%`;
}

function printTable(results: readonly BacktestMetrics[], title: string): void {
  console.log(`\n=== ${title} ===`);
  const header = [
    'Entry'.padEnd(20),
    'Final BTC'.padStart(14),
    'Worst DD'.padStart(13),
    'Score (BTC)'.padStart(12),
    'Score (pBTC)'.padStart(15),
    'Trades'.padStart(7),
    'Rej'.padStart(5),
    'Fees (BTC)'.padStart(12),
    'Det'.padStart(5),
  ].join(' | ');
  console.log(header);
  console.log('-'.repeat(header.length));
  for (const r of results) {
    console.log(
      [
        r.name.padEnd(20),
        fmtBtc(r.finalPbtc).padStart(14),
        `${fmtPct(r.drawdownPpm)}`.padStart(13),
        fmtBtc(r.scorePbtc).padStart(12),
        r.scorePbtc.toString().padStart(15),
        String(r.trades).padStart(7),
        String(r.rejected).padStart(5),
        fmtBtc(r.feesPbtc).padStart(12),
        (r.deterministic ? 'OK' : 'FAIL').padStart(5),
      ].join(' | '),
    );
  }
}

async function verifyEdgeCases(botPath: string, universe: readonly string[], steps: readonly (readonly LedgerCandle[])[]): Promise<void> {
  console.log('\n=== Edge-Case Verification ===');
  // 1. Missing asset lines & full-step gaps (drop ~3% of asset lines and 2 full BTC steps)
  const gappedSteps = steps
    .filter((_, k) => k !== 50 && k !== 240)
    .map((step, k) => step.filter((c) => !((k === 120 && c.asset === 'ETH') || (k === 235 && c.asset === 'RAY'))));
  const mGapped = await backtestBot('edge/gaps', 'node', [botPath], universe, gappedSteps);
  console.log(
    `Gapped window (${gappedSteps.length} steps, ${mGapped.lines} lines): score=${fmtBtc(mGapped.scorePbtc)} final=${fmtBtc(mGapped.finalPbtc)} dd=${fmtPct(mGapped.drawdownPpm)} trades=${mGapped.trades} rejected=${mGapped.rejected} det=${mGapped.deterministic}`,
  );
  if (!mGapped.deterministic || mGapped.rejected > 0 || mGapped.trades < 1) {
    throw new Error(`Gap verification failed: det=${mGapped.deterministic}, rejected=${mGapped.rejected}, trades=${mGapped.trades}`);
  }

  // 2. Monotonic bear stress window (synthetic downtrend) -> verify drawdown guard & min_trades >= 1 fallback
  const bearSteps: LedgerCandle[][] = steps.map((step, k) =>
    step.map((c) => {
      const factor = BigInt(Math.max(5000, 10000 - k * 12));
      return { ...c, o: (c.o * factor) / 10000n, c: (c.c * factor) / 10000n };
    }),
  );
  const mBear = await backtestBot('edge/bear', 'node', [botPath], universe, bearSteps);
  console.log(
    `Synthetic bear (${bearSteps.length} steps): score=${fmtBtc(mBear.scorePbtc)} final=${fmtBtc(mBear.finalPbtc)} dd=${fmtPct(mBear.drawdownPpm)} trades=${mBear.trades} rejected=${mBear.rejected} det=${mBear.deterministic}`,
  );
  if (!mBear.deterministic || mBear.trades < 1) {
    throw new Error(`Bear fallback verification failed: trades=${mBear.trades}`);
  }

  // 3. Malformed line + EOF without trailing newline
  const ans = await new Promise<string[]>((resolve, reject) => {
    const child = spawn('node', [botPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    const out: string[] = [];
    let buf = Buffer.alloc(0);
    child.stdout.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      for (let nl = buf.indexOf(0x0a); nl !== -1; nl = buf.indexOf(0x0a)) {
        out.push(buf.subarray(0, nl).toString('utf8'));
        buf = buf.subarray(nl + 1);
      }
    });
    child.on('close', (code) => {
      if (buf.length > 0) out.push(buf.toString('utf8'));
      if (code !== 0) reject(new Error(`EOF test exit ${code}`));
      else resolve(out);
    });
    const c0 = encodeCandleLine(steps[0]![0]!);
    child.stdin.write('\n');
    child.stdin.write('not-json\n');
    child.stdin.end(c0.slice(0, -1)); // no trailing newline on final line
  });
  if (ans.length !== 3 || ans.some((l) => parseDecision(l) === null)) {
    throw new Error(`Malformed/EOF-without-newline test failed: ${JSON.stringify(ans)}`);
  }
  console.log(`Malformed/empty/EOF-no-newline test: OK (${ans.length} valid lockstep replies)`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let kitDir = DEFAULT_KIT_DIR;
  let botPath = path.resolve(process.cwd(), 'main.ts');
  let startStep = 0;
  let endStep: number | null = null;
  let includeSubperiods = false;
  let verifyEdges = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--kit' && i + 1 < args.length) kitDir = args[++i]!;
    else if (a === '--bot' && i + 1 < args.length) botPath = path.resolve(args[++i]!);
    else if (a === '--start' && i + 1 < args.length) startStep = Number(args[++i]!);
    else if (a === '--end' && i + 1 < args.length) endStep = Number(args[++i]!);
    else if (a === '--subperiods') includeSubperiods = true;
    else if (a === '--verify-edges') verifyEdges = true;
  }

  const { universe, steps } = loadKitSteps(kitDir);
  const sliceEnd = endStep ?? steps.length;
  const fullSlice = steps.slice(startStep, sliceEnd);

  const entries: { name: string; cmd: string; args: string[] }[] = [
    { name: 'our-bot (main.ts)', cmd: 'node', args: [botPath] },
    { name: 'baseline/hold', cmd: 'node', args: [path.join(kitDir, 'baselines/hold/main.ts')] },
    { name: 'baseline/momentum', cmd: 'node', args: [path.join(kitDir, 'baselines/momentum/main.ts')] },
    { name: 'baseline/mom-py', cmd: 'python3', args: ['-P', '-s', path.join(kitDir, 'baselines/momentum-python/main.py')] },
  ];

  const fullResults: BacktestMetrics[] = [];
  for (const e of entries) {
    fullResults.push(await backtestBot(e.name, e.cmd, e.args, universe, fullSlice));
  }
  printTable(fullResults, `Full Window (steps ${startStep}..${sliceEnd - 1}, ${fullSlice.length} steps)`);
  console.log('\nExact Full-Window pBTC Summary:');
  for (const r of fullResults) {
    console.log(
      `  ${r.name.padEnd(20)} final=${r.finalPbtc} pBTC | dd=${r.drawdownPpm} ppm | score=${r.scorePbtc} pBTC | trades=${r.trades} | fees=${r.feesPbtc} pBTC`,
    );
  }

  for (const r of fullResults) {
    if (!r.deterministic) throw new Error(`Non-deterministic decisions in ${r.name}`);
  }

  if (includeSubperiods) {
    const subWindows: [string, number, number][] = [
      ['Sub-period 1: Choppy Early (0..143)', 0, 144],
      ['Sub-period 2: Mid-Late Transition (72..215)', 72, 216],
      ['Sub-period 3: Late Breakout (144..287)', 144, 288],
      ['Sub-period 4: Pre-Breakout + Rally (192..287)', 192, 288],
      ['Sub-period 5: Pure Chop (0..215)', 0, 216],
    ];
    for (const [label, s, e] of subWindows) {
      const subSteps = steps.slice(s, e);
      const subResults: BacktestMetrics[] = [];
      for (const entry of entries.slice(0, 3)) {
        subResults.push(await backtestBot(entry.name, entry.cmd, entry.args, universe, subSteps));
      }
      printTable(subResults, label);
    }
  }

  if (verifyEdges) {
    await verifyEdgeCases(botPath, universe, steps);
  }
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
