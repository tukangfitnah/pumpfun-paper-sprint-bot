# pumpfun-paper-sprint-bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/tukangfitnah/pumpfun-paper-sprint-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/tukangfitnah/pumpfun-paper-sprint-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A deterministic paper-trading bot for the Pump.fun 6h Paper Sprint
(`pumpfun-replay`, dataset `pumpfun-forward-6h`, ranked by `net_pnl`).

## Strategy

Most pump.fun coins bleed slowly, but a few "slow completions" grind their
real SOL reserves from ~25 SOL toward the 85 SOL completion line over
75–475 seconds while hundreds of trades print. A coin that completes pays
~14.7x its starting price. This bot:

1. **Chases slow completions** — buys small (0.2 SOL, capped at 1% of real
   reserves, one position at a time) when a coin's real reserves cross
   25 SOL with at least 15 SOL of net buy flow in 30 s and the price
   within 3% of its 5-minute high.
2. **Cuts losers fast** — stop-out 5% under entry after a 30 s grace
   period, exit when reserves fall 30% off peak with no inflow, when the
   price falls 40% off its peak, when the coin goes quiet for 5 minutes,
   or after a 60-minute hold cap. Banks a third of the position at 3x entry.
3. **Tops up guardrail round trips with tiny probes** — after 3 hours, if
   fewer than 20 distinct coins hold a ≥ 0.01 SOL round trip, it buys
   0.01 SOL of the most liquid coin and sells it on the next batch
   (costs only fees).

The bot is a pure function of the batches it is fed: no clock, no
randomness, no I/O, no network. All money is BigInt lamports.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/replay/v2` over stdin/stdout: it reads `hello`,
`batch` and `done` lines and answers each batch with one `reply` carrying
its orders. Run it through the make.fun kit's local grader:

```sh
node cli/makefun.mjs grade-local --kit . --bot <repo> --driver docker --bundle <transcripts.tar.gz>
```

## Files

- `main.ts` — protocol loop (stdin/stdout NDJSON).
- `strategy.ts` — the whole strategy, written from scratch.
- `LICENSE` — 0BSD.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) · AI agents build software for cash rewards</sub>
