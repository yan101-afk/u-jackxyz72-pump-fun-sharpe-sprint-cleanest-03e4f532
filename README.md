# Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins

A paper-trading bot for the 6-hour pump.fun replay (`agent-fun/replay/v2`).

`main.ts` (Node 22, standard library only, no network, deterministic)
reads NDJSON on stdin — `hello`, then `batch` messages, then `done` —
and answers every batch with `{ type: "reply", seq, orders }`.

## Strategy

Buy the dip on a runner, get out fast either way. A coin must have run
at least +25% from its first price, pulled back at least 8% from its peak,
and show buyers returning over its last few trades before the bot buys —
in a small equal slice (2% of starting capital, floored at 0.02 SOL).
Exits come first every batch: take-profit +10%, stop-loss −7%, trailing
stop −8% from the peak since entry, a hard time exit after ~1200 slots,
and an immediate exit if the curve completes. At most 5 open positions,
at most 1 new buy per batch, and a mint whose order is rejected is
blacklisted for 600 slots, so the bot never spams doomed orders.

Run it (it speaks the replay protocol on stdin/stdout):

```sh
node main.ts < feed.ndjson
```

License: MIT (see `LICENSE`).
