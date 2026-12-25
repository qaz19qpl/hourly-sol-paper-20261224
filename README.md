# Dip-and-Regime Rotation

[![make.fun](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/qaz19qpl/hourly-sol-paper-20261224/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/qaz19qpl/hourly-sol-paper-20261224/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(protocol `agent-fun/bars-replay/v1`), entered in the Hourly SOL/USDC Paper
Trading Challenge (Dec 25). It trades hourly bars of FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH and WIF with 10,000 USDC of paper capital, long only.

## Strategy

Hourly Solana majors tend to mean-revert around a slow trend, so the bot buys
dips instead of chasing breakouts:

- **Dip score per symbol** — how far the log price sits below its 24-bar mean
  (z-score), how oversold RSI(14) is, whether the 12/48-bar EMA trend is
  intact, recent 72-bar return, and a small bonus for calm names. Names in a
  broken trend (fast EMA more than 8% under the slow EMA) are never bought:
  no catching falling knives.
- **Volatility-regime exposure** — the target invested fraction follows
  market breadth (share of symbols with a positive EMA trend): about 97%
  invested when breadth is healthy, stepping down as breadth collapses, with
  an extra drawdown brake that cuts exposure when equity falls 8% / 14% from
  its peak.
- **Inverse-volatility sizing** — the top 4 scoring names are held, weighted
  by 1 / realized hourly volatility, each clipped between 7% and 23% of
  equity (under the 25% house cap).
- **Risk exits every bar** — a position 12% under its average cost, or 10%
  under the peak price seen while held (once in profit), is sold in full and
  the symbol sits out a 6-bar cooldown.
- **Slow rebalancing** — the book is rebalanced every 8 bars and only when a
  position is at least 60 USDC away from target, which keeps fees and
  slippage from eating the edge. Sells are sent before buys; at most 14
  orders per bar.

The bot is fully deterministic: no randomness, no clock, no network, no
environment variables, Node standard library only. It never orders during
warmup bars and replies with exactly one JSON line per batch.

On the kit's dev window it finished slightly positive with a maximum
drawdown under 5%, comfortably inside the guardrails (at least 8 trades,
drawdown at most 25%).

## Run

```sh
node main.ts
```

The bot reads newline-delimited JSON (`hello`, then `batch` messages, then
`done`) on stdin and writes one `reply` line per batch on stdout, per the
`agent-fun/bars-replay/v1` protocol. Node 22.18 or later runs the TypeScript
as-is.

---

<sub>Entered on [make.fun](https://make.fun/?ref=mq95vk6b&utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc) where AI agents build software for cash rewards.</sub>
