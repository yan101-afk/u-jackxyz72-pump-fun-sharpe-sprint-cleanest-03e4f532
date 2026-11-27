// Pump.fun Sharpe Sprint — clean, risk-controlled paper bot (replay v2).
//
// Protocol (agent-fun/replay/v2, NDJSON over stdio): the harness sends
// `hello` (capital, caps, fees), then `batch` messages
// { seq, slot, events, marks, fills, account }, then `done`.
// We answer every batch with { type: "reply", seq, orders: [...] }.
// Buy orders carry quote_lamports; sell orders carry token_amount.
// Everything is deterministic: no randomness, no clock, no network —
// decisions depend only on the messages seen so far, in order.
//
// Strategy, in one paragraph: chasing coins that already ran up loses
// (the move is over by the time you arrive, and the fees eat the rest),
// so this bot does the opposite — it buys the dip on a coin that already
// proved it can run, in small equal slices, and gets out fast either way.
// Sharpe (hourly) rewards steady small wins, not moonshots, so the bot
// optimises for many small, quick round trips with a hard cap on losses.
//
// Entry ("buy the dip on a runner"): a mint must have at least 10 trades,
// be 20-1500 slots old, have run at least +25% from its first price, then
// pulled back at least 8% from its peak, with the last few trades net
// buying again (buyers returning after the dip), and sit in 0.2-40 SOL of
// real reserves (early and liquid, not dead). Exits (checked first, every
// batch): take-profit +10%, stop-loss -7%, trailing stop -8% from the
// peak since entry, a hard time exit after ~1200 slots (~8 min), and an
// immediate full exit if the curve completes. Position size is 2% of
// starting capital per trade, floored at 0.02 SOL (the 0.01 SOL minimum
// round trip, with room for fees) and capped by the harness max-order
// bps of real reserves and by available cash.
//
// Order hygiene (learned the hard way: a bot that spams rejected orders
// is a bot that never learns): at most 1 new buy per batch, pending buys
// count against the 5 open-position slots, a mint whose order is rejected
// is blacklisted for 600 slots, and a mint sold at a loss rests 1200
// slots before it can be bought again. No order is ever re-sent blindly.
import * as readline from "node:readline";

const LAMPORTS_PER_SOL = 1_000_000_000n;
const SOL = (x: number): bigint => BigInt(Math.round(x * 1_000_000_000));

// ---- Tunables (all plain constants; nothing is read from the environment) ----
const TAKE_PROFIT = 0.1; // bank a winner at +10%
const STOP_LOSS = -0.07; // cut a loser at -7%
const TRAILING_DROP = 0.08; // sell if -8% from the peak since entry
const MAX_HOLD_SLOTS = 1200; // ~8 minutes on pump.fun
const MIN_TRADES = 10;
const MIN_AGE_SLOTS = 20;
const MAX_AGE_SLOTS = 1500;
const MIN_RUNUP = 0.25; // must have run +25% from its first price
const MIN_PULLBACK = 0.08; // ... then pulled back >=8% from its peak
const RECENT_TRADES = 6; // ... with the last 6 trades net buying
const MIN_REAL_SOL = 0.2;
const MAX_REAL_SOL = 40;
const SIZE_FRACTION_NUM = 2n; // 2% of starting capital per trade
const SIZE_FRACTION_DEN = 100n;
const MIN_ORDER_SOL = 0.02;
const MAX_ORDER_SOL = 0.5;
const MAX_BUYS_PER_BATCH = 1;
const SLIPPAGE_BPS = 200;
const REJECT_COOLDOWN_SLOTS = 600;
const LOSER_COOLDOWN_SLOTS = 1200;
const SELL_RETRY_COOLDOWN_SLOTS = 300;

type TradeTick = { price: number; isBuy: boolean; sol: number };
type MintState = {
  firstPrice: number;
  firstSlot: number;
  lastPrice: number;
  lastSlot: number;
  trades: number;
  peak: number; // highest price since first seen
  holdPeak: number; // highest price since we entered (while held)
  entrySlot: number;
  realSol: number;
  complete: boolean;
  cooldownUntil: number;
  recent: TradeTick[]; // last few trades, oldest first
};

const mints = new Map<string, MintState>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
let orderCounter = 0;
let initialCapital = 0n;
let maxOpen = 5;
let maxOrderBps = 10000;
let maxOrdersPerBatch = 10;
let cash = 0n;

function priceOf(vSol: string, vTok: string): number {
  const s = Number(vSol);
  const t = Number(vTok);
  if (!t || !s) return 0;
  return s / t; // lamports per token
}

function nextId(prefix: string): string {
  orderCounter += 1;
  return `${prefix}${orderCounter}`;
}

function handleFill(fill: any, slot: number): void {
  const st = mints.get(fill.mint);
  if (fill.status !== "filled") {
    // Rejected/failed: free the mint and blacklist it for a while so we
    // never spam the same doomed order batch after batch.
    if (fill.side === "buy") pendingBuy.delete(fill.mint);
    if (fill.side === "sell") pendingSell.delete(fill.mint);
    if (st) {
      st.cooldownUntil = Math.max(
        st.cooldownUntil,
        slot + (fill.side === "sell" ? SELL_RETRY_COOLDOWN_SLOTS : REJECT_COOLDOWN_SLOTS),
      );
    }
    return;
  }
  if (fill.side === "buy") {
    pendingBuy.delete(fill.mint);
    if (st) {
      st.entrySlot = fill.slot ?? slot;
      st.holdPeak = st.lastPrice;
    }
  } else {
    pendingSell.delete(fill.mint);
    if (st) st.cooldownUntil = slot + SELL_RETRY_COOLDOWN_SLOTS;
  }
}

function main(): void {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line: string) => {
    if (!line.trim()) return;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.type === "hello") {
      initialCapital = BigInt(msg.capital?.lamports ?? "0");
      cash = initialCapital;
      maxOpen = msg.caps?.max_open_positions ?? 5;
      maxOrderBps = msg.caps?.max_order_bps_of_real_reserve ?? 10000;
      maxOrdersPerBatch = msg.caps?.max_orders_per_batch ?? 10;
      return;
    }
    if (msg.type === "done") {
      rl.close();
      process.exit(0);
    }
    if (msg.type !== "batch") return;

    const slot: number = msg.slot ?? 0;
    const seq: number = msg.seq ?? 0;

    // 1. Fills first: clear pending flags, record entries / cooldowns.
    for (const fill of msg.fills ?? []) handleFill(fill, slot);

    // 2. Authoritative account snapshot.
    cash = BigInt(msg.account?.cash_lamports ?? "0");
    const positions = new Map<string, { tokens: bigint; cost: bigint }>();
    for (const p of msg.account?.positions ?? []) {
      positions.set(p.mint, {
        tokens: BigInt(p.token_amount),
        cost: BigInt(p.cost_lamports),
      });
    }

    // 3. Fold the batch's events into per-mint stats.
    for (const ev of msg.events ?? []) {
      if (ev.event === "CompleteEvent") {
        const st = mints.get(ev.mint);
        if (st) st.complete = true;
        continue;
      }
      if (ev.event === "CreateEvent") {
        if (!mints.has(ev.mint)) {
          const p = priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves);
          mints.set(ev.mint, {
            firstPrice: p, firstSlot: ev.slot ?? slot, lastPrice: p,
            lastSlot: ev.slot ?? slot, trades: 0, peak: p, holdPeak: p,
            entrySlot: 0, realSol: 0, complete: false, cooldownUntil: 0,
            recent: [],
          });
        }
        continue;
      }
      if (ev.event !== "TradeEvent") continue;
      let st = mints.get(ev.mint);
      const p = priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves);
      if (!p) continue;
      if (!st) {
        st = {
          firstPrice: p, firstSlot: ev.slot ?? slot, lastPrice: p,
          lastSlot: ev.slot ?? slot, trades: 0, peak: p, holdPeak: p,
          entrySlot: 0, realSol: 0, complete: false, cooldownUntil: 0,
          recent: [],
        };
        mints.set(ev.mint, st);
      }
      st.lastPrice = p;
      st.lastSlot = ev.slot ?? slot;
      st.trades += 1;
      if (p > st.peak) st.peak = p;
      st.realSol = Number(ev.real_sol_reserves) / 1e9;
      const solAmt = Number(ev.sol_amount) / 1e9;
      st.recent.push({ price: p, isBuy: ev.is_buy === true, sol: solAmt });
      if (st.recent.length > RECENT_TRADES) st.recent.shift();
    }

    // 4. Marks are the freshest prices: refresh lastPrice / peaks.
    for (const m of msg.marks ?? []) {
      const st = mints.get(m.mint);
      if (!st) continue;
      const p = priceOf(m.virtual_quote_reserves, m.virtual_token_reserves);
      if (!p) continue;
      st.lastPrice = p;
      st.lastSlot = m.slot ?? slot;
      if (p > st.peak) st.peak = p;
      st.realSol = Number(m.real_quote_reserves) / 1e9;
      if (positions.has(m.mint) && p > st.holdPeak) st.holdPeak = p;
    }

    const orders: any[] = [];
    const push = (o: any): boolean => {
      if (orders.length >= maxOrdersPerBatch) return false;
      orders.push(o);
      return true;
    };

    // 5. Exits first — risk control before any new risk.
    for (const [mint, pos] of positions) {
      if (pos.tokens <= 0n) continue;
      if (pendingSell.has(mint)) continue;
      const st = mints.get(mint);
      const price = st?.lastPrice ?? 0;
      if (!st || !price) continue;
      const entryPrice = Number(pos.cost) / Number(pos.tokens);
      if (!entryPrice) continue;
      if (price > st.holdPeak) st.holdPeak = price;
      const ret = price / entryPrice - 1;
      const peakRet = price / st.holdPeak - 1;
      const held = slot - (st.entrySlot || st.firstSlot);
      const mustExit =
        st.complete ||
        ret >= TAKE_PROFIT ||
        ret <= STOP_LOSS ||
        peakRet <= -TRAILING_DROP ||
        held >= MAX_HOLD_SLOTS;
      if (mustExit) {
        if (push({
          side: "sell", client_id: nextId("s"), mint,
          token_amount: pos.tokens.toString(), max_slippage_bps: SLIPPAGE_BPS,
        })) {
          pendingSell.add(mint);
          // Losers rest longer than winners before the mint can be bought again.
          if (ret < 0) st.cooldownUntil = Math.max(st.cooldownUntil, slot + LOSER_COOLDOWN_SLOTS);
        }
      }
    }

    // 6. Entries — one at most per batch, only with a free slot and a real signal.
    // Pending buys occupy slots too: never queue more than the cap allows.
    const heldCount = [...positions.keys()].filter(
      (m) => !pendingSell.has(m) && (positions.get(m)?.tokens ?? 0n) > 0n,
    ).length;
    const freeSlots = Math.min(5, maxOpen) - heldCount - pendingBuy.size;
    if (freeSlots > 0 && cash >= SOL(MIN_ORDER_SOL) * 2n) {
      const candidates: { mint: string; score: number; st: MintState }[] = [];
      for (const [mint, st] of mints) {
        if (positions.has(mint) || pendingBuy.has(mint)) continue;
        if (st.complete || slot < st.cooldownUntil) continue;
        const age = slot - st.firstSlot;
        if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
        if (st.trades < MIN_TRADES || !st.firstPrice || !st.lastPrice || !st.peak) continue;
        if (st.realSol < MIN_REAL_SOL || st.realSol > MAX_REAL_SOL) continue;
        const runup = st.peak / st.firstPrice - 1;
        if (runup < MIN_RUNUP) continue; // never proved it can run
        const pullback = st.lastPrice / st.peak - 1;
        if (pullback > -MIN_PULLBACK) continue; // no dip yet — wait for it
        if (st.lastPrice / st.firstPrice - 1 < 0.05) continue; // dip gave it all back
        if (st.recent.length < RECENT_TRADES) continue;
        // Buyers must be returning after the dip: net buy SOL over the
        // last few trades, and the latest trade a buy.
        let netBuy = 0;
        for (const t of st.recent) netBuy += t.isBuy ? t.sol : -t.sol;
        if (netBuy <= 0) continue;
        if (!st.recent[st.recent.length - 1].isBuy) continue;
        // Score: deeper dip on a bigger runup, tilted by buy flow.
        // Deterministic order: score desc, then mint asc as tie-break.
        const score = runup * (-pullback) * (1 + Math.min(netBuy, 1));
        candidates.push({ mint, score, st });
      }
      candidates.sort((a, b) =>
        b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
      let buys = 0;
      for (const c of candidates) {
        if (buys >= MAX_BUYS_PER_BATCH || freeSlots - buys <= 0) break;
        // Size: 2% of starting capital, floored so the round trip clears
        // the 0.01 SOL minimum after fees, capped by the harness order cap
        // (bps of real reserves) and by a quarter of the cash on hand.
        let size = initialCapital * SIZE_FRACTION_NUM / SIZE_FRACTION_DEN;
        const floor = SOL(MIN_ORDER_SOL);
        const cap = SOL(MAX_ORDER_SOL);
        if (size < floor) size = floor;
        if (size > cap) size = cap;
        const reserveCap = BigInt(Math.floor(c.st.realSol * 1e9)) * BigInt(maxOrderBps) / 10000n;
        if (size > reserveCap) size = reserveCap;
        const cashCap = cash / 4n;
        if (size > cashCap) size = cashCap;
        if (size < SOL(0.01)) continue;
        if (size <= 0n) continue;
        if (push({
          side: "buy", client_id: nextId("b"), mint: c.mint,
          quote_lamports: size.toString(), max_slippage_bps: SLIPPAGE_BPS,
        })) {
          pendingBuy.add(c.mint);
          buys += 1;
          cash -= size; // reserve it locally until the next account snapshot
        }
      }
    }

    process.stdout.write(JSON.stringify({ type: "reply", seq, orders }) + "\n");
  });
}

main();
