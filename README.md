# pump-paper-sprint-bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/tatsuyakenta77-arch/pump-paper-sprint-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/tatsuyakenta77-arch/pump-paper-sprint-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

Deterministic paper-trading bot for the make.fun pumpfun-replay/v2 harness:
confirmed-momentum entries with strict risk management. Paper money only;
no real funds, no network, no clock, no randomness.

## Run it

```sh
node main.ts
```

It speaks agent-fun/replay/v2 NDJSON on stdin/stdout: reads the hello message,
answers every batch (one reply per slot) with orders, and exits on done.

## Strategy

Dev-window analysis (24h, 1,222 coins, 126,801 trades in the kit dataset)
showed fresh-launch buying and dip-bounce mean reversion both lose after the
~1.25%-per-side curve fees plus 2-slot fill latency. The surviving signal is
confirmed momentum: a coin already up >=5x from its first price, still within
20% of its peak, with >=1.5 SOL net buy inflow and >=3 distinct buyers over
the last 30 slots, real reserve 10-60 SOL. Entries use a tight 250 bps buy
slippage cap so fills that would chase a price that already ran away during
the latency window are rejected instead of filled badly. Sizing: at most
0.25 SOL and at most 90% of the harness per-batch cap (1% of real reserve),
max 5 open positions, one entry per coin. Exits: stop-loss -8%, trailing
stop armed at +15% with an 8% trail, take-profit +300%, max hold 300 slots.
A probe mode (0.02 SOL, liquid coins with positive inflow) only activates
after 20,000 slots if fewer than 24 distinct round-trip coins traded, to
protect the >=20-coin guardrail in a quiet final window. Fully
deterministic: no clock, no randomness, no network, no environment reads.

## Local grading (kit dev window, grade-local --driver process)

| Variant | Net PnL (SOL) | Round trips | Coins | Max drawdown |
| --- | ---: | ---: | ---: | ---: |
| bounce reversion, 0.20 SOL stake | -0.441 | 180 | 104 | 5.3% |
| bounce reversion, selective | -0.141 | 88 | 88 | 1.9% |
| momentum >=3x, wide slippage | -0.595 | 140 | 113 | 7.4% |
| momentum >=3x, 250 bps slippage | -0.331 | 125 | 103 | 5.3% |
| momentum >=4x | -0.769 | 71 | 71 | 8.9% |
| **final: momentum >=5x, net >=1.5 SOL** | **-0.042** | **57** | **57** | **2.0%** |

Honest note: dev PnL is still slightly negative (90% interval roughly
-0.41..+0.36 SOL); the final window is a fresh 6-hour draw, guardrails are
met with a wide margin (57 round-trip coins vs the 20 required, drawdown
2.0% vs the 50% cap), and the right-tail trailing exit is what gives the
entry its chance to finish above zero.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) · AI agents build software for cash rewards</sub>
