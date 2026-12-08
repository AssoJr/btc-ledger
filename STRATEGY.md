# Strategy

Goal: finish the 72-hour replay (288 x 15-minute candles) with as much BTC
as possible while keeping the worst equity drawdown small, because the
score is `final BTC x (1 - worst drawdown)`. A bot that never trades ranks
below every bot that does, and each trade costs 0.3% per side, so the bot
trades rarely and only on confirmed strength versus BTC.

## Signals (per asset, prices quoted in BTC)

- EMA fast (8 candles / 2h) and EMA slow (32 candles / 8h) on closes.
- 4-hour momentum (close vs close 16 candles ago).

## Entry

- Warm-up: at least 32 candles seen for the asset.
- Fast EMA at least 0.4% above slow EMA **and** 4h momentum above +0.6%,
  so the expected move comfortably covers the 0.6% round-trip fee.
- One position at a time across ETH/SOL/RAY, sized at 50% of total
  holdings, total alt exposure capped at 60% of equity.
- No new entries in the last 4 hours (exit fee would eat the edge).
- Late fallback: if no trade has filled by step 220, a mild uptrend
  (EMA gap and momentum both positive) is enough, so the entry always
  counts as a trader.

## Exit (sell 100% of the position)

- Hard stop: position down 2.5% from entry price.
- Trailing stop: price down 3% from its post-entry peak (after 1h held).
- Trend exit: fast EMA falls 0.1% below slow EMA (after 1h held).
- Drawdown guard: if total equity is 3% below its peak, flatten
  everything immediately and cool down for 4 hours. Stop-outs also
  trigger the 4-hour cooldown; trend exits do not.

## Bookkeeping

The bot mirrors the harness fills (orders fill at the next candle's open
minus the 0.3% fee) to track cash, position size, entry price and equity,
so sizing and the drawdown guard use realistic numbers. It is fully
deterministic: same candles in, same decisions out.

## Practice window result

Replayed locally on the kit's practice candles (2026-12-01 to 2026-12-04)
with `node sim.mjs`: 5 filled trades, final 1.0276 BTC, worst drawdown
1.51%, score 1.0121. Looser entry thresholds traded 14 times and scored
0.9355, which is why the entry bar stays strict.
