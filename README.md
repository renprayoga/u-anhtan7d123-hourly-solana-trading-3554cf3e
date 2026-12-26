# Quiet Tide Concentrator — Hourly Solana Bars Bot

[![make.fun bounty](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![make.fun rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/renprayoga/u-anhtan7d123-hourly-solana-trading-3554cf3e/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![make.fun reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/renprayoga/u-anhtan7d123-hourly-solana-trading-3554cf3e/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)

Deterministic TypeScript bot for the hourly Solana bars replay
(`agent-fun/bars-replay/v1`), ranked by Net PnL against buy-and-hold.
Paper trading only; no real funds move.

## Strategy

Cash is the default. Every 8 bars the bot scores each symbol by
risk-adjusted 12-bar momentum confirmed by price versus its EMA, and
measures board breadth (share of symbols rising over 12 bars):

- **Broad tape** (breadth at least 3/7, strongest name positive):
  concentrate into the top 3 names, gross exposure scaling with
  breadth from ~50% to ~75%, each name capped at 24% of equity.
- **Weak tape**: stay in cash, except a small capitulation sleeve —
  a name down more than 5% over 12 bars whose last two bars already
  turned up earns 16%.
- **Cost control**: rebalances only across a 10-percentage-point drift
  band, since a round trip costs roughly 30bps before impact.
- **Exits**: hourly hard stop at -5% from cost and a trailing stop
  3.5% below the peak once a position is up 2.5%.
- **Guardrails**: a small diversified probe late in the window if
  fewer than 8 trades have filled; corrupt or missing bars are
  skipped, never fatal. No clock, randomness or network, so two runs
  on the same bars produce identical orders.

## Run

```sh
node main.ts   # reads hello/batch/done NDJSON on stdin, replies per batch
```

Bounty: https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e
Short link: https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e
