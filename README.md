[![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/jokelord45/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/jokelord45/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

# Six-Hour Pump.fun Paper Trading Sprint — Selective Flow Scalp

A paper-trading bot for the [Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) bounty on [make.fun](https://make.fun). It trades 10 SOL of paper money on a 6-hour replay of pump.fun bonding-curve activity, ranked by net PnL.

## Strategy

Buy fresh flow, not the launch spike: almost every pump.fun launch spikes in its first ~20 slots and then fades for good, so the bot only buys a coin 15–600 slots old, holding 0.5–30 SOL of real reserves, with net buys of at least 0.10 SOL over the last 15 slots, at most 3 distinct buyers in total (a launch bundled by many wallets is a dump in waiting), a creator who bought at most 2 SOL and never sold, the last trade a buy, and the price still at least 92% of its 60-slot high and at most 5x its create price. Each position is small (0.08 SOL, capped at 1% of the curve's real SOL reserve per order) and spread over many coins, because most launches dump; exits are a full bank at +15%, a −8% stop, a 10-slot hold limit (waived while the position is up 5% or more), an exit when the creator sells, and a 300-slot stale exit. A pace-based probe keeps the run above the 20-coin guardrail on a short final window: when the bot's own coin count lags 24 coins prorated over 6 hours, it opens a tiny 0.01 SOL probe on the most liquid coin trading that batch, managed like any other position.

## Local grade (kit's own grader, dev window)

`node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process`

Net **+0.01896 SOL**, 102 fills over 51 coins, 51 round trips, 13.7% win rate, 0.14% max drawdown; guardrails met (51 coins with a round trip of at least 0.01 SOL). Deterministic: the L1 regrade reproduced byte for byte. The dev window is a thin window — the top 3 coins made 85% of the gains, and without them the net would be −0.02 SOL — so the edge here is the strict buyer filter plus the 20-coin guardrail, not the dev numbers; the final window is fresh 6-hour data.

Stress (`grade-local --stress 20`): median −0.01 SOL, p10 −0.03, p90 +0.04; 12 of 20 rebuilt copies lost money, and the dev score sits above 14 of 20 — the dev result leans on this window's own coins, as the grader itself warns. The bot is roughly breakeven with a slight negative tilt on rebuilt windows; its prize chance on the fresh final window rests on catching one of the rare runners, which is why stakes stay small and spread over many coins rather than concentrated.

Tuning notes (local sweep with the kit's own replay sim, judged on the median across four 6-hour slices of the dev window, not the 24-hour aggregate): requiring 2+ distinct fresh buyers in the flow window cost more than it saved; a whale filter (largest single buy ≥ 0.5 SOL) halved the best slice's winner by shifting entry timing; staged exits (bank half at +8–12%, trail the rest) were no better than a full exit at +15% on any slice; and exit shapes in general moved the slice median by less than 0.001 SOL — the entries decide the result, the exits only cap the bleed. The shipped settings sit in that flat region rather than at a sharp optimum.

## Run

```sh
node main.ts
```

Node 22.18+ (the grader runs Node 22.23.4), standard library only, no dependencies, no network, no clock, no randomness — deterministic by construction, so the two grading executions agree byte for byte.

## Layout

- `main.ts` — entrypoint: runs the strategy through the replay shim.
- `strategy.ts` — the selective flow-scalp strategy (all tunable parameters in `SCALP_SETTINGS`).
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` bot shim, copied unchanged from the kit's SDK.
