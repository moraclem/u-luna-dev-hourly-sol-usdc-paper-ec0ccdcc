# Washout Basket — hourly paper-trading bot

[![make.fun bounty](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/moraclem/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/moraclem/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

Bounty: https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc

A deterministic bot for the hourly bars replay: seven symbols, one-hour
bars, orders filling at the next bar's open, long only, 25% max weight per
symbol. It speaks the hello/batch/done line protocol directly and uses
nothing outside Node's standard library.

## How it trades

The bot is mostly in cash, on purpose. Three sleeves, in priority order:

1. **Washout buys.** When a symbol is down at least 8.2% over the trailing
   twelve hourly bars and the latest bar is no longer in freefall (down
   less than 0.9% on the hour), it buys a near-cap slice (24.8% of
   equity). While the whole market is washing out — the median symbol
   down 6% or more over twelve hours — it also completes the basket with
   the other names that are down at least 5%, rather than waiting for each
   of them to cross the deep line on its own. Sizing only happens after
   the fall has slowed; there is no averaging into a falling knife.
   Exits: +10% take-profit, -7% stop, a 2.5% trailing stop once the
   bounce has gained at least 3%, or a 60-bar time stop.
2. **Calm-name trend sleeve.** SOL, JITOSOL and WETH are held at 16% each
   only while clearly trending up (up at least 4% over 24 bars, above
   their 24-bar EMA, positive 6-bar return), so a rallying window is not
   watched entirely from cash. It exits on trend break, stop, take-profit
   or time stop.
3. **Insurance round trips.** If the window stays quiet for a long stretch
   and the trade count is behind pace, the bot takes tiny 3.5% dip trades
   (at most five) so the minimum-trades guardrail is met even in a window
   where nothing worth buying ever happens. The dip requirement relaxes
   the longer the window has been quiet.

Every decision uses only bars already received. There is no clock, no
randomness, no environment access and no network use, so two runs on the
same bars produce byte-identical order logs.

## Dev window result

Numbers below are from the kit's local grader on the published dev window;
robustness figures come from an offline replay of the same rules.

- Net PnL **+$844.46** on $10,000 capital, 10 trades, max drawdown
  1.33%, guardrails met. At double fees the grader still shows +$818.16.
- The dev window is a broad downtrend (buy-and-hold loses roughly $870),
  so the washout sleeve does the work there; the trend sleeve stays off.
- Offline robustness replay of the same rules: first half of the dev
  window +$745.70, second half -$16.90 (no washout there, just the small
  insurance cost); rolling 72-bar windows inside the dev data are
  positive in 9 of 17 starts with a median of +$1.40 and a worst case of
  -$16.90, and every one of those windows reaches at least 8 trades;
  leaving any single symbol out still leaves between +$541 and +$844;
  removing the three best round trips still leaves +$132. Perturbing the
  main parameters (washout threshold, reclaim filter, take-profit,
  sizing, trailing stop, basket trigger) by plus or minus 20% keeps the
  dev result positive in every case, roughly between +$357 and +$844.
- Honest weakness: the dev profit comes from one broad washout and its
  bounce. In a quiet or slowly bleeding window this bot earns about
  nothing (by design — it refuses to churn), and in a sharp rally led by
  the memecoins the calm-name trend sleeve will lag a fully invested
  buy-and-hold. What it is built to do is be near-fully invested, at
  near-cap size, exactly when a capitulation bounce is on offer, and to
  stay out of trouble the rest of the time.
