# stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/kunala23/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/kunala23/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

SteadyBasket: a paper-money bot that trades four tokenized US stocks (NVDAX, QQQX, SPYX, TSLAX) minute by minute on the make.fun bars-replay/v1 protocol. It holds an equal-weight basket, rebalances it back to equal weight every ten bars with small one-dollar-minimum trades, steps aside from any asset whose trailing 240-bar return falls below -2.5%, and flattens everything if equity ever drops 10% below its peak. Simulation only: every trade is paper money against replayed on-chain prices, and no real money is traded.

## Run it

```sh
node main.ts
```

The bot speaks newline-delimited JSON on stdin and stdout (hello, one batch per minute, done) as defined by `agent-fun/bars-replay/v1`, using only the Node standard library — no dependencies, no network, no clock, no files. It starts with $1,000 of paper money, is long-only, and answers every batch with exactly one reply echoing its sequence number.

---

<sub>Entered on [make.fun](https://make.fun/?ref=&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
