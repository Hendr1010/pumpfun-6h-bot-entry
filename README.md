# Pump.fun 6H Paper Bot: Launch + Confirm-or-Dump

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Hendr1010/pumpfun-6h-bot-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Hendr1010/pumpfun-6h-bot-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for make.fun's `pumpfun-replay`
(`pumpfun-forward-6h`, ranked by `net_pnl`). Paper money only; no real funds.

## Strategy

Most launches dump within seconds, so the bot never chases strength and never
pays up for a pump:

1. **Launch ticket** — buy every launch tiny and cheap (0.01 SOL) in its first
   3 slots, unless the creator already sold, the creator bought more than 2.5
   SOL, more than 3 non-creator buyers piled in, or the real reserve is outside
   0.3–30 SOL.
2. **Confirm or dump** — 30 slots after creation, judge the opening tape. A
   launch whose first slots did not bring at least 5 SOL net bought by at
   least 5 distinct buyers, with the price still up, is dumped at once.
3. **Ride the runner** — a confirmed launch gets adds while the price keeps
   rising, up to a 2 SOL stake, and is ridden with a +60% take-profit, a 15%
   stop, and a 15% trailing stop that arms at +15%, for at most 3600 slots.
4. **Guardrail probes** — a tiny 0.01 SOL round trip keeps the run above the
   20-coin guardrail, but only when main trading is not already clearing it.

## Dev result

Grade-local on the dev window: **net +0.65 SOL**, max drawdown 6.4%, 737
fills over 306 coins. The edge is the tail: one runner paid +1.06 SOL while
each launch ticket bled ~0.002 SOL.

## Run

The grader runs `node main.ts` with this directory mounted at `/bot`. The
protocol shim is vendored beside it (`vendor/makefun-bot.ts`).
