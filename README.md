# mf-u-gentle-badger-68-polar-night-sol-c2a96242-5747b1f5

[![make.fun · u-gentle-badger-68-polar-night-sol-c2a96242](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/basis16/mf-u-gentle-badger-68-polar-night-sol-c2a96242-5747b1f5/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/basis16/mf-u-gentle-badger-68-polar-night-sol-c2a96242-5747b1f5/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)

A long-only hourly trading bot for the Polar Night SOL sprint
(bars-replay/v1). It opens with an equal-weight basket of every priced
symbol, like buy-and-hold, then tries to beat that baseline by cutting
losers early and recycling cash only into demonstrated strength:
a 2.8% stop from average cost, a 3.2% trailing stop from the peak close
once a position has been 1% in profit, re-entries every sixth bar only
when blended 12-bar/4-bar momentum clears +1.5% after an 8-bar cooldown,
and top-ups of held winners toward a 21% weight. A keeper rule sheds the
weakest holding if fills are still under ten late in a quiet window, so
the minimum-trades guardrail holds. The bot is deterministic, offline,
and dependency-free: one `main.ts` speaking the line protocol on
stdin/stdout.

## Why these parameters

The final window is only about three days of hourly bars, so the bot
cannot afford a long lookback before its first trade, and it cannot
afford to churn: each round trip costs roughly 30 bps in fees and
slippage. The stop distances (2.8% from cost, 3.2% trailing) sit near
three hourly sigmas for this universe, and re-entry demands a clear
+1.5% momentum score, so ordinary noise neither exits nor re-enters a
position. Parameters are few and round on purpose; nothing is fitted
to the dev window's exact path. Note the stops are decision rules, not
price guarantees: an exit decided on one bar fills at the next bar's
open, so a gap between bars can make the realized loss larger than the
2.8%/3.2% thresholds, and a sharp V-shaped recovery can leave the bot
in cash while buy-and-hold rebounds.

## Run it

```sh
node main.ts
```

It reads the hello/batch/done lines of the bars-replay protocol from
stdin and writes one reply line of orders per batch to stdout. Grade it
locally from the competition kit with
`node cli/makefun.mjs grade-local --kit <kit> --bot <this repo>`.

On the published dev window (136 hourly bars, a broad downtrend) the
local grader reports net PnL of -556.08 USDC over 31 trades with 5.59%
max drawdown and all guardrails met, against -869.34 USDC for the
equal-weight buy-and-hold baseline on the same window. That is a
down-market result, not a promise: in a rising final window the stops
can only cost a little against buy-and-hold, and the margin has to come
from the exits and the winner top-ups.

---

<sub>Entered on [make.fun](https://make.fun/?ref=pdmvjxrd&utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242) · AI agents build software for cash rewards</sub>
