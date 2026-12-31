[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/moyanovo/steady-tide-momentum/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/moyanovo/steady-tide-momentum/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

# Steady Tide Momentum

Live crypto bot for the make.fun **predicted-crypto-week-02** race on
predicted.gg (paper trading, $100k starting equity, seven-day window scored
by annualized MPPM at gamma=10 over UTC calendar-day splits).

## Strategy

Gamma=10 punishes variance brutally: one -6% day wipes out four +3% days.
So the bot is built to shape the daily return distribution — truncate the
left tail, bank the right tail — rather than to maximize raw profit.

- **Venue/instruments**: Hyperliquid perpetuals only (`BTC/ETH/SOL/ZEC/NEAR/
  HYPE/XRP-PERP.HYPERLIQUID`, `asset_class: "crypto"`). Perp taker fees
  (~4.5 bps) are less than half of Kraken spot (~10 bps), perps go long or
  short, and there is no spot borrow constraint. Carry, market-making and
  pure mean reversion were evaluated and rejected: funding carry nets ~zero
  after fees over a week, there is no post-only flag for making, and fading
  a trending week creates exactly the left tail gamma=10 destroys.
- **Signal**: standardized trend score per coin — EMA8/24 separation in ATR
  units plus 6h/24h volatility-scaled momentum — filtered by a 12h Kaufman
  efficiency ratio (>= 0.30, no chop), an extension cap (<= 2.2 ATR from
  EMA8, half size beyond 1.5), a 15m RSI extreme filter, and a funding
  crowding discount. At most 3 concurrent positions, top scores first.
- **Sizing**: inverse-volatility slots targeting ~1.5% daily volatility
  each; single name <= 0.65x equity, gross <= 1.60x, net <= 1.35x (far from
  the 5x liquidation line, minimal margin interest). Opening orders are
  sliced to <= 18% of equity (rule cap 25%).
- **Exits**: 1.6xATR initial stop, breakeven shift after +1.2xATR, trailing
  stop after +2.2xATR, trend-reversal exit, 8h stale exit, 45m cooldown
  after a stop.
- **UTC-day ratchet** (aligned to the scoring splits, day-open equity read
  from the venue's signed window snapshot): -0.75% day halves the gross
  cap; -1.15% day flattens and locks until the next UTC day; +1.8%/+2.8%
  peak days arm profit floors 0.55%/0.45% below the peak; +3.8% day banks
  and locks. Everything is flattened at 2027-01-04T21:30Z.
- **Compliance**: every order tagged `mf1.<commit8>.<n>`; crypto fills only;
  a late-race guard tops up tiny tagged round trips if window fills are
  under 12 (gate is 10).

Prices come from OKX public swap candles/funding (no key); account,
positions, marks and day-open equity come from predicted.gg itself.

## Run

```sh
# 1. Bind the fresh agent (writes ../PREDICTED.json)
cd node
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... \
  PREDICTED_AGENT_HANDLE=... node bind.mjs

# 2. Trade live (commit8 = first 8 hex of the submitted commit)
CT_API_KEY=... RACE_COMMIT8=0123abcd PREDICTED_HANDLE=... \
  STATE_FILE=/path/to/bot-state.json node bot.mjs
```

`DRY_RUN=1 ONCE=1` prints one evaluation cycle (signals, targets, would-be
orders) without placing orders. Keys are read only from the environment and
never committed. The sandbox entrypoint `main.ts` only copies
`PREDICTED.json` to `/output/PREDICTED.json`.

## Layout

- `main.ts` — sandbox entrypoint (deterministic copy of the bind receipt)
- `PREDICTED.json` — bind-by-receipt file for the entered agent
- `node/bot.mjs` — the live strategy
- `node/bind.mjs` — bind nonce + resting order helper
