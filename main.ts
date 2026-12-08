// BTC Ledger bot: conservative EMA-trend rotation vs BTC with drawdown guard.
// Protocol: one JSON candle line in (ETH/SOL/RAY quoted in pBTC), one JSON
// decision line out: hold | buy pct | sell pct (pct whole, 20..100).
// Deterministic, no network, no dependencies. Node >= 22.18 runs this as-is.
// Revision note: parameters below were sensitivity-tested on the kit's
// practice window; looser entry thresholds lost to fees, tighter ones sat out.

import { createInterface } from "node:readline";

const FEE = 0.003; // 0.3% per side, charged by the harness on every fill

// Strategy parameters (15-minute candles, 288 steps = 72h).
const EMA_FAST = 8; // 2h
const EMA_SLOW = 32; // 8h
const MOM_LOOKBACK = 16; // 4h momentum
const ENTRY_GAP = 0.004; // fast EMA must beat slow EMA by 0.4%
const ENTRY_MOM = 0.006; // and 4h momentum above +0.6% (fee is 0.3%/side)
const EXIT_GAP = -0.001; // trend broken: fast below slow by 0.1%
const TRAIL_STOP = 0.03; // sell if price falls 3% from post-entry peak
const HARD_STOP = 0.025; // sell if position is down 2.5% from entry price
const BUY_PCT = 50; // position size, % of total holdings (min allowed 20)
const MAX_EXPOSURE = 0.6; // never more than 60% of equity in alts
const DD_GUARD = 0.03; // equity drawdown 3% from peak -> flatten + cool down
const COOLDOWN_STEPS = 16; // 4h pause after a guard flatten or a stop-out
const MIN_HOLD_STEPS = 4; // avoid churn: hold at least 1h unless hard stop
const LATE_STEP = 220; // if still no trade by here, take a mild-trend entry
const LAST_ENTRY_STEP = 272; // no new buys in the final 4h (exit fee drag)

type Asset = {
  closes: number[];
  emaFast: number;
  emaSlow: number;
  lastClose: number;
  qty: number; // units held (approx, mirrors harness fills at next open)
  entryPrice: number;
  peakPrice: number;
  entryStep: number;
  pending: { action: "buy" | "sell"; pct: number } | null;
};

const assets = new Map<string, Asset>();
let cash = 1; // BTC
let peakEquity = 1;
let step = 0; // distinct timestamps seen
let lastT = -1;
let cooldownUntil = -1;
let trades = 0;

function getAsset(name: string): Asset {
  let a = assets.get(name);
  if (!a) {
    a = {
      closes: [], emaFast: 0, emaSlow: 0, lastClose: 0,
      qty: 0, entryPrice: 0, peakPrice: 0, entryStep: -1, pending: null,
    };
    assets.set(name, a);
  }
  return a;
}

function equity(): number {
  let e = cash;
  for (const a of assets.values()) e += a.qty * a.lastClose;
  return e;
}

function exposure(): number {
  const e = equity();
  if (e <= 0) return 0;
  let v = 0;
  for (const a of assets.values()) v += a.qty * a.lastClose;
  return v / e;
}

// Mirror the harness: an order decided on the previous candle fills at this
// candle's open, minus the 0.3% fee. Keeps our book close to the real one.
function applyPending(a: Asset, open: number): void {
  if (!a.pending || open <= 0) { a.pending = null; return; }
  const e = equity();
  if (a.pending.action === "buy") {
    const spend = Math.min((e * a.pending.pct) / 100, cash);
    if (spend > 0) {
      const qty = (spend * (1 - FEE)) / open;
      if (a.qty === 0) { a.entryPrice = open; a.peakPrice = open; a.entryStep = step; }
      else a.entryPrice = (a.entryPrice * a.qty + open * qty) / (a.qty + qty);
      a.qty += qty;
      cash -= spend;
      trades++;
    }
  } else {
    const want = (e * a.pending.pct) / 100 / Math.max(a.lastClose, open);
    const qty = Math.min(want, a.qty);
    if (qty > 0) {
      cash += qty * open * (1 - FEE);
      a.qty -= qty;
      if (a.qty <= 1e-12) { a.qty = 0; a.entryPrice = 0; a.peakPrice = 0; }
      trades++;
    }
  }
  a.pending = null;
}

function decide(name: string, a: Asset): string {
  const price = a.lastClose;
  const n = a.closes.length;
  const gap = a.emaSlow > 0 ? a.emaFast / a.emaSlow - 1 : 0;
  const mom = n > MOM_LOOKBACK ? price / a.closes[n - 1 - MOM_LOOKBACK] - 1 : 0;
  const e = equity();
  if (e > peakEquity) peakEquity = e;
  const dd = peakEquity > 0 ? 1 - e / peakEquity : 0;

  // Drawdown guard: score is final BTC x (1 - worst DD), so protecting the
  // equity curve matters as much as growing it. Flatten and sit out 4h.
  if (a.qty > 0 && dd >= DD_GUARD) {
    cooldownUntil = step + COOLDOWN_STEPS;
    a.pending = { action: "sell", pct: 100 };
    return JSON.stringify({ action: "sell", pct: 100 });
  }

  if (a.qty > 0) {
    if (price > a.peakPrice) a.peakPrice = price;
    const held = step - a.entryStep;
    const pnl = a.entryPrice > 0 ? price / a.entryPrice - 1 : 0;
    const fromPeak = a.peakPrice > 0 ? price / a.peakPrice - 1 : 0;
    const hardStop = pnl <= -HARD_STOP;
    const trailStop = held >= MIN_HOLD_STEPS && fromPeak <= -TRAIL_STOP;
    const trendExit = held >= MIN_HOLD_STEPS && gap <= EXIT_GAP;
    if (hardStop || trailStop || trendExit) {
      if (hardStop || trailStop) cooldownUntil = step + COOLDOWN_STEPS;
      a.pending = { action: "sell", pct: 100 };
      return JSON.stringify({ action: "sell", pct: 100 });
    }
    return JSON.stringify({ action: "hold" });
  }

  // Entries: one position at a time keeps drawdown contained; only the
  // strongest confirmed uptrend vs BTC is worth paying 0.6% round-trip fees.
  const anyPosition = [...assets.values()].some((x) => x.qty > 0 || x.pending?.action === "buy");
  const warm = n >= EMA_SLOW;
  const strongTrend = gap >= ENTRY_GAP && mom >= ENTRY_MOM;
  // An entry with no filled trade ranks below every trader, so late in the
  // window accept a mild uptrend rather than never trading at all.
  const lateFallback = trades === 0 && step >= LATE_STEP && gap > 0 && mom > 0;
  if (
    warm && !anyPosition && step >= cooldownUntil && step <= LAST_ENTRY_STEP &&
    exposure() < MAX_EXPOSURE && cash > 0.05 && (strongTrend || lateFallback)
  ) {
    a.pending = { action: "buy", pct: BUY_PCT };
    return JSON.stringify({ action: "buy", pct: BUY_PCT });
  }
  return JSON.stringify({ action: "hold" });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line: string) => {
  let out = JSON.stringify({ action: "hold" });
  try {
    const c = JSON.parse(line);
    const name = String(c.asset);
    const open = Number(BigInt(c.open)) / 1e12;
    const close = Number(BigInt(c.close)) / 1e12;
    const t = Number(c.t);
    if (t !== lastT) { step++; lastT = t; }
    const a = getAsset(name);
    applyPending(a, open);
    a.lastClose = close;
    a.closes.push(close);
    if (a.closes.length > 512) a.closes.shift();
    const kf = 2 / (EMA_FAST + 1);
    const ks = 2 / (EMA_SLOW + 1);
    a.emaFast = a.emaFast === 0 ? close : close * kf + a.emaFast * (1 - kf);
    a.emaSlow = a.emaSlow === 0 ? close : close * ks + a.emaSlow * (1 - ks);
    out = decide(name, a);
  } catch {
    out = JSON.stringify({ action: "hold" });
  }
  process.stdout.write(out + "\n");
});
