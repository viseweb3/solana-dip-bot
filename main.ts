// Dip-reversal bot for agent-fun/bars-replay/v1 ("hello", then one "batch" per
// hourly "bar", one reply of "orders" per batch).
//
// Idea, from the dev window and 40 days of hourly prices: at a 24h horizon this
// universe mean-reverts hard (past-24h return vs next-24h return correlates about
// -0.6 per symbol), while hourly momentum is near zero and trend-chasing whipsaws
// away its edge in fees. So the bot buys dips and sells the bounce, never chases:
//
//   - Dip sleeve: a symbol down more than 4% over its last 24 bars whose latest
//     close turned up again is bought at up to 25% of equity (the weight cap).
//     It exits at +4% (take profit), -3% (stop loss) or after 24 bars.
//   - Crash brake: when the equal-weight universe is down more than 8% over 24h
//     no new dip is bought, so a freefall is not caught knife-first.
//   - Compliance valve: the guardrails need at least 8 filled orders, and quiet
//     windows fire few dip signals, so from scored bar 42 on, while fewer than 8
//     orders have filled, the worst 24h performer is bought small (10% of equity)
//     every 4 bars with a tight +1.5% / -1.5% exit, only to keep the entry compliant.
//
// Everything is a pure function of the bars the harness sent: no clock, no
// randomness, no network, so two runs produce the same action log byte for byte.
// A sell's proceeds never fund a buy of the same reply (buys are sized from the
// cash on hand less the buys already placed in this reply). Buys cap their
// slippage at 5% past the latest close; sells leave it wide open so an exit is
// never refused in a gap down.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

/** Dip sleeve: lookback in bars, drop / take-profit / stop-loss in bps, max hold in bars. */
const DIP_LOOKBACK = 24;
const DIP_DROP_BPS = 400;
const DIP_TP_BPS = 400;
const DIP_SL_BPS = 300;
const DIP_HOLD_BARS = 24;
/** No new dip buys while the universe's 24h return is below this (bps). */
const BRAKE_BPS = -800;
/** Compliance valve: start (scored bars), spacing, size (bps of equity), exits. */
const VALVE_START = 42;
const VALVE_EVERY = 4;
const VALVE_SIZE_BPS = 1000;
const VALVE_TP_BPS = 150;
const VALVE_SL_BPS = 150;
const VALVE_HOLD_BARS = 8;
/** A buy is refused past this move from the latest close; a sell never is. */
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 10_000;

/** Each symbol's closes in USDC, one per bar it arrived on (a gap adds nothing). */
const closes = new Map<string, number[]>();
/** History length at the bar a position was opened, and which sleeve opened it. */
const entryLen = new Map<string, number>();
const sleeve = new Map<string, 'dip' | 'valve'>();
/** Filled orders so far (the fills each batch reports, flatten excluded). */
let filledTrades = 0;

function pushCloses(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    const bar = state.latest.get(symbol);
    if (bar === undefined) continue;
    const s = state.symbols.get(symbol)!;
    const list = closes.get(symbol) ?? [];
    list.push(Number(bar.c) / 10 ** s.price_scale);
    closes.set(symbol, list);
  }
}

/** A symbol's return over its last `n` bars, or null without that history. */
function trailingReturn(symbol: string, n: number): number | null {
  const list = closes.get(symbol);
  if (list === undefined || list.length <= n) return null;
  return list[list.length - 1] / list[list.length - 1 - n] - 1;
}

/** The universe's mean 24h return over the symbols that have the history, else null. */
function market24h(state: BarsState): number | null {
  let sum = 0;
  let n = 0;
  for (const { symbol } of state.hello.symbols) {
    const r = trailingReturn(symbol, DIP_LOOKBACK);
    if (r !== null) {
      sum += r;
      n++;
    }
  }
  return n === 0 ? null : sum / n;
}

function exitNow(
  state: BarsState,
  symbol: string,
  held: { qty: bigint; cost: bigint },
): boolean {
  const value = state.value(symbol, held.qty);
  const kind = sleeve.get(symbol) ?? 'dip';
  const tp = kind === 'dip' ? DIP_TP_BPS : VALVE_TP_BPS;
  const sl = kind === 'dip' ? DIP_SL_BPS : VALVE_SL_BPS;
  const hold = kind === 'dip' ? DIP_HOLD_BARS : VALVE_HOLD_BARS;
  if (value * BPS >= held.cost * BigInt(10_000 + tp)) return true;
  if (value * BPS <= held.cost * BigInt(10_000 - sl)) return true;
  const len = closes.get(symbol)?.length ?? 0;
  return len - (entryLen.get(symbol) ?? len) >= hold;
}

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.status === 'filled') filledTrades++;
    pushCloses(state);
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const scored = state.seq - state.warmupBars;

    // Exits first: every held position past its take-profit, stop-loss or hold.
    const sells: SellInput[] = [];
    for (const [symbol, held] of state.positions) {
      if (exitNow(state, symbol, held)) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }

    const orders: OrderInput[] = sells.slice(0, caps.max_orders_per_bar);
    let cashLeft = state.cash;
    const sold = new Set(sells.map((o) => o.symbol));
    const heldNow = new Set(state.positions.keys());

    const buy = (symbol: string, sizeBps: number): boolean => {
      if (orders.length >= caps.max_orders_per_bar) return false;
      const room = state.weightRoom(symbol);
      let size = (BigInt(sizeBps) * state.equity) / BPS;
      if (size > room) size = room;
      if (size > cashLeft) size = cashLeft;
      if (size < minNotional) return false;
      orders.push({ side: 'buy', symbol, notional_quote_units: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
      cashLeft -= size;
      return true;
    };

    // Dip sleeve: down >4% over 24 bars, latest close turned up, market not in freefall.
    const mkt = market24h(state);
    if (mkt === null || mkt * 10_000 >= BRAKE_BPS) {
      for (const { symbol } of state.hello.symbols) {
        if (heldNow.has(symbol) || sold.has(symbol)) continue;
        const list = closes.get(symbol);
        if (list === undefined || list.length <= DIP_LOOKBACK) continue;
        const now = list[list.length - 1];
        const then = list[list.length - 1 - DIP_LOOKBACK];
        if (now * 10_000 >= then * (10_000 - DIP_DROP_BPS)) continue;
        if (now <= list[list.length - 2]) continue; // no upturn on the latest bar
        if (buy(symbol, 2500)) {
          entryLen.set(symbol, list.length);
          sleeve.set(symbol, 'dip');
        }
      }
    }

    // Compliance valve: from scored bar 42, while under 8 filled orders, buy the
    // worst 24h performer small every 4 bars, with a tight exit.
    if (scored >= VALVE_START && filledTrades < 8 && (scored - VALVE_START) % VALVE_EVERY === 0) {
      const ranked = state.hello.symbols
        .map(({ symbol }) => ({ symbol, r: trailingReturn(symbol, DIP_LOOKBACK) }))
        .filter((x): x is { symbol: string; r: number } => x.r !== null)
        .filter((x) => !heldNow.has(x.symbol) && !sold.has(x.symbol));
      ranked.sort((a, b) => a.r - b.r); // stable: ties keep universe order
      const worst = ranked[0];
      if (worst !== undefined && buy(worst.symbol, VALVE_SIZE_BPS)) {
        entryLen.set(worst.symbol, closes.get(worst.symbol)!.length);
        sleeve.set(worst.symbol, 'valve');
      }
    }

    return orders;
  },
});
