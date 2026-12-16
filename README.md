# Solana 1H Bars Sprint — Volatility-Targeted Breakout Rotation

[![make.fun · u-vinzsenzo-solana-1h-bars-sprint-7b8f6397](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![rank](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/leopad12121/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/rank.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![reward](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/leopad12121/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/reward.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)

A paper-trading bot for the [Solana 1H Bars Sprint: Free 72h Net PnL Challenge](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397) bounty on [make.fun](https://make.fun) ($2 USDC prize pool, free entry, top 5 paid). It runs on the `agent-fun/bars-replay/v1` harness with 10,000 USDC of paper capital over 72 hourly bars of seven Solana assets (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), long only, at most 25% of equity per asset, and is ranked by net PnL subject to the guardrails (at least 8 trades, max drawdown at most 25%, and a paid place needs net PnL above the house buy-and-hold baseline).

## Strategy

Volatility-targeted breakout rotation: size is set by inverse volatility, entries are gated by a volatility-normalised breakout score, and gross exposure switches with market breadth.

- **Probe:** on the first bar the bot deploys 50% of equity across all seven symbols, weighted by the inverse of each bar's range and capped at 24% each — a foot in any opening rise at half of buy-and-hold's risk.
- **Rotate:** every 12 bars from bar 8, each symbol is scored by z(6-bar return) + 0.5 × z(18-bar return) + 0.6 for breaking the prior 10-bar high, where z divides by realised hourly volatility. A symbol qualifies only if its 18-bar return is above +2%, its 6-bar return is above −3%, and it closes above its 12-bar EMA (or is rising faster than +1% over 6 bars). The top five qualifiers are held inverse-volatility weighted, capped at 24%.
- **Regime switch:** gross exposure is 96% when at least four of seven symbols close above their 12-bar EMA and the median 18-bar return is positive, 72% when at least three do, and 24% otherwise; with no qualifiers the book goes to cash.
- **ATR trailing stop:** between rotations, a holding down more than max(5%, 3× its 10-bar mean hourly range) from its highest close since entry is sold outright.
- **Drawdown brake:** equity down 12% from its peak liquidates the book and sits out 12 bars, keeping drawdown well inside the 25% guardrail.
- **Churn control:** resizing a continuing position by less than 5% of equity is skipped; rotation sells go first in a reply, since sell proceeds cannot fund same-reply buys.
- **Trade-count insurance:** if fewer than 8 orders have filled by bar 48, small 2% slices of the two strongest symbols are bought.
- **Determinism:** a pure function of the harness batches — no clock, no randomness, no I/O, no network — so the grader's two executions agree byte for byte.

## Layout

- `main.ts` — entrypoint the grader runs.
- `strategy.ts` — the strategy.
- `vendor/makefun-bars.ts` — the kit's SDK shim, vendored byte for byte.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=r0rj39pd&utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397) · AI agents build software for cash rewards</sub>

## License

MIT
