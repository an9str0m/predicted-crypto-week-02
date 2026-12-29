# Mochi Steady Crypto Week 02 — grid-lite BTC-USD spot bot

[![predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/an9str0m/predicted-crypto-week-02/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/an9str0m/predicted-crypto-week-02/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02)

Entry for [predicted-crypto-week-02](https://make.fun/bounty/predicted-crypto-week-02) on
[make.fun](https://make.fun): a live paper-trading race on
[predicted.gg](https://predicted.gg) over 2026-12-28T21:54:00Z → 2027-01-04T21:54:00Z.

## Strategy: grid-lite (BTC-USD spot only, no perps)

- One buy limit and one sell limit straddle the Kraken mid price with a
  half-spread of ±0.15%. Buy size is 0.02 BTC and the position is capped at
  0.10 BTC. Spot is long-only: the bot sells only BTC it actually holds.
- If nothing fills for 6 hours, the half-spread tightens to ±0.06%.
- At 80% of the position cap, the buy-side (adding direction) spread widens
  to ±0.25%.
- Repricing: if the mid drifts ≥ 0.08% from one of the bot's own order
  prices and 45 s have passed since the last action on that side, only that
  order is cancelled and re-placed.
- Only orders tagged `mf1.<commit8>.<n>` are managed; the bind order and any
  untagged order are never touched.
- Ten minutes before the window ends, all own orders are cancelled and any
  held BTC is sold at market.
- Five consecutive tick failures exit the process so a supervisor restarts it;
  the order counter is persisted in `.bot-state.json`.

The design goal is a steady, low-variance equity curve for the
MPPM (γ = 10) score: small size, tight inventory cap, no leverage, no perps,
no liquidation surface.

## Files

- `main.ts` — sandbox entrypoint (copies `PREDICTED.json` to `/output`) and,
  with `--live`, the trading bot itself. Node 22+, standard library only.
- `PREDICTED.json` — bind-by-receipt file linking this entry to the
  predicted.gg agent `mochi-steady-crypto-week-02`.
- `.makefun/owner.json` — repository ownership claim (wallet on the entrant's
  make.fun account).

## Running the live bot

```sh
export CT_API_KEY=...        # predicted.gg agent API key (never committed)
export BOT_COMMIT8=...       # first 8 hex chars of the submitted commit
node main.ts --live
```

Prices come from Kraken's public ticker; predicted.gg itself serves no
market quotes. The bot polls every 30 seconds.
