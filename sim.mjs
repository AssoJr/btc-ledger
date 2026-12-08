// Local replay of the practice window (dataset candles, USD) quoted in BTC,
// mirroring the harness rules: fills at next open, 0.3% fee, score =
// final BTC x (1 - worst drawdown). Usage: node sim.mjs <kit-dataset-dir>
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

const dir = process.argv[2];
const load = (s) =>
  gunzipSync(readFileSync(`${dir}/candles/${s}.ndjson.gz`))
    .toString().trim().split("\n").map((l) => JSON.parse(l));
const btc = new Map(load("BTC").map((c) => [c.t, c]));
const series = { ETH: load("ETH"), SOL: load("SOL"), RAY: load("RAY") };
const steps = [...new Set(Object.values(series).flat().map((c) => c.t))].sort((a, b) => a - b);
const byT = {};
for (const [s, arr] of Object.entries(series)) byT[s] = new Map(arr.map((c) => [c.t, c]));

// USD prices are scaled 1e12; ratio asset/BTC is price in BTC.
const q = (assetUsd, btcUsd) => BigInt(Math.round((Number(assetUsd) / Number(btcUsd)) * 1e12)).toString();

const bot = spawn("node", ["main.ts"], { cwd: new URL(".", import.meta.url).pathname });
let buf = "";
const answers = [];
bot.stdout.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) { answers.push(buf.slice(0, i)); buf = buf.slice(i + 1); }
});
const waitAnswer = async (n) => { while (answers.length < n) await new Promise((r) => setTimeout(r, 2)); };

let cash = 1;
const pos = { ETH: 0, SOL: 0, RAY: 0 };
const lastClose = {};
let pending = []; // {asset, action, pct}
let trades = 0, sent = 0;
const curve = [1];

for (const t of steps) {
  const b = btc.get(t);
  if (!b) { pending = []; continue; }
  // fills at this step's opens, in decision order
  for (const o of pending) {
    const c = byT[o.asset].get(t);
    if (!c) continue;
    const open = Number(q(c.o, b.o)) / 1e12;
    const equity = cash + Object.entries(pos).reduce((s, [a, qty]) => s + qty * (lastClose[a] ?? 0), 0);
    if (o.action === "buy") {
      const spend = (equity * o.pct) / 100;
      if (spend <= cash && spend > 0) { pos[o.asset] += (spend * 0.997) / open; cash -= spend; trades++; }
    } else if (pos[o.asset] > 0) {
      const want = (equity * o.pct) / 100 / (lastClose[o.asset] ?? open);
      const qty = Math.min(want, pos[o.asset]);
      cash += qty * open * 0.997; pos[o.asset] -= qty; trades++;
    }
  }
  pending = [];
  for (const asset of ["ETH", "SOL", "RAY"]) {
    const c = byT[asset].get(t);
    if (!c) continue;
    const line = JSON.stringify({
      asset, t,
      open: q(c.o, b.o), high: q(c.h, b.l),
      low: q(c.l, b.h), close: q(c.c, b.c), volume: "0",
    });
    lastClose[asset] = Number(q(c.c, b.c)) / 1e12;
    bot.stdin.write(line + "\n");
    sent++;
    await waitAnswer(sent);
    const a = JSON.parse(answers[sent - 1]);
    if (a.action === "buy" || a.action === "sell") pending.push({ asset, ...a });
  }
  curve.push(cash + Object.entries(pos).reduce((s, [a, qty]) => s + qty * (lastClose[a] ?? 0), 0));
}
bot.stdin.end();
await new Promise((r) => bot.on("exit", r));

// final liquidation at latest close with fee
let final = cash;
for (const [a, qty] of Object.entries(pos)) final += qty * (lastClose[a] ?? 0) * 0.997;
curve.push(final);
let peak = 0, worstDD = 0;
for (const e of curve) { peak = Math.max(peak, e); worstDD = Math.max(worstDD, 1 - e / peak); }
console.log(JSON.stringify({
  steps: steps.length, lines: sent, trades,
  finalBTC: +final.toFixed(6), worstDrawdownPct: +(worstDD * 100).toFixed(3),
  score: +(final * (1 - worstDD)).toFixed(6),
}, null, 1));
