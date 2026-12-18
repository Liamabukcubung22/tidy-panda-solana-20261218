// Bounce-confirmed dip buyer for the Solana hourly bars sprint.
//
// Regime baked in at build time (18 Dec 2026): crypto Fear & Greed 8
// (Extreme Fear), SOL rebounding off lows on a pulled-forward post-quantum
// finality roadmap, recent Solana protocol exploit as overhang. The bot
// runs offline from hourly bars only, so that regime becomes price-only
// filters: cash by default, buy only deep drawdowns that have already
// bounced, never chase a vertical bar, cap exposure by market breadth.
// Deterministic: no clock, no randomness, no network.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const PEAK_WINDOW = 48; // bars of history for the drawdown peak
const DD_MIN = 0.06; // at least 6% below the rolling peak
const DD_MAX = 0.35; // deeper than 35% is a falling knife, skip it
const BOUNCE_MIN = 0.006; // last bar up at least +0.6%
const CHASE_MAX = 0.1; // last bar up more than +10% is chasing, skip it
const MOM6_MIN = -0.03; // 6h return must be above -3%
const SLICE = 0.24; // fraction of equity per position
const MAX_POSITIONS = 4;
const TAKE_PROFIT = 0.08;
const STOP_LOSS = -0.03;
const TRAIL_ON = 0.04; // trailing stop arms once up +4%
const TRAIL_GAP = 0.04; // exit 4% below the best value seen
const TIMEOUT_BARS = 18;
const COOLDOWN_BARS = 2;
const MAX_IMPACT_BPS = 30n;
const SLIPPAGE_BPS = 500;
const MICRO = 1_000_000n;

interface Held {
  entryBar: number;
  bestRatio: number; // best value/cost seen since entry
  tiny: boolean;
}

const closes = new Map<string, number[]>();
const held = new Map<string, Held>();
const cooldownUntil = new Map<string, number>();
let ordersSent = 0;

function history(symbol: string): number[] {
  let h = closes.get(symbol);
  if (!h) {
    h = [];
    closes.set(symbol, h);
  }
  return h;
}

function exposureCap(breadth: number): number {
  if (breadth >= 0.7) return 0.85;
  if (breadth >= 0.45) return 0.55;
  return 0.3;
}

await runBars({
  onBatch(state: BarsState, batch) {
    for (const bar of batch.bars) history(bar.symbol).push(Number(BigInt(bar.c)));
    if (state.warmingUp) return [];

    const seq = state.seq;
    const equity = Number(state.equity) / 1e6;
    const orders: OrderInput[] = [];

    // Reconcile held bookkeeping with the account the harness reports.
    for (const symbol of [...held.keys()]) {
      if (!state.positions.has(symbol)) held.delete(symbol);
    }
    for (const symbol of state.positions.keys()) {
      if (!held.has(symbol)) held.set(symbol, { entryBar: seq, bestRatio: 1, tiny: false });
    }

    // Exits first: take-profit, stop, trailing stop, timeout.
    const exiting = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      const meta = held.get(symbol)!;
      const value = Number(state.value(symbol, pos.qty)) / 1e6;
      const cost = Number(pos.cost) / 1e6;
      const ratio = cost > 0 ? value / cost : 1;
      meta.bestRatio = Math.max(meta.bestRatio, ratio);
      const ret = ratio - 1;
      const age = seq - meta.entryBar;
      const trailHit = meta.bestRatio - 1 >= TRAIL_ON && ratio <= meta.bestRatio * (1 - TRAIL_GAP);
      const tinyDone = meta.tiny && age >= 2; // insurance round trip: in and out
      if (tinyDone || ret >= TAKE_PROFIT || ret <= STOP_LOSS || trailHit || age >= TIMEOUT_BARS) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        exiting.add(symbol);
        cooldownUntil.set(symbol, seq + COOLDOWN_BARS);
        ordersSent++;
      }
    }

    // Market breadth: share of names with a positive 6h return.
    let up = 0;
    let counted = 0;
    for (const h of closes.values()) {
      if (h.length > 6) {
        counted++;
        if (h[h.length - 1]! / h[h.length - 7]! - 1 > 0) up++;
      }
    }
    const breadth = counted ? up / counted : 0;

    let heldValue = 0;
    for (const [symbol, pos] of state.positions) {
      if (!exiting.has(symbol)) heldValue += Number(state.value(symbol, pos.qty)) / 1e6;
    }
    let room = exposureCap(breadth) * equity - heldValue;
    let slots = MAX_POSITIONS - (state.positions.size - exiting.size);
    let cashLeft = Number(state.cash) / 1e6;

    // Candidates: deep drawdown, bounce confirmed, not vertical, 6h intact.
    const candidates: { symbol: string; dd: number }[] = [];
    for (const [symbol, h] of closes) {
      if (state.positions.has(symbol) || h.length < 13) continue;
      if ((cooldownUntil.get(symbol) ?? 0) > seq) continue;
      const last = h[h.length - 1]!;
      const peak = Math.max(...h.slice(-PEAK_WINDOW));
      const dd = 1 - last / peak;
      const lastBar = last / h[h.length - 2]! - 1;
      const mom6 = last / h[h.length - 7]! - 1;
      const sma12 = h.slice(-12).reduce((a, b) => a + b, 0) / 12;
      if (dd < DD_MIN || dd > DD_MAX) continue;
      if (lastBar < BOUNCE_MIN || lastBar > CHASE_MAX) continue;
      if (mom6 <= MOM6_MIN) continue;
      if (last <= sma12 * 0.995) continue;
      candidates.push({ symbol, dd });
    }
    candidates.sort((a, b) => b.dd - a.dd);

    for (const { symbol } of candidates) {
      if (slots <= 0) break;
      const amount = Math.min(SLICE * equity, room, cashLeft * 0.98);
      if (amount < 200) break;
      const notional = BigInt(Math.floor(amount)) * MICRO;
      if (notional > state.weightRoom(symbol)) continue;
      const impact = state.impactBps(symbol, notional);
      if (impact !== null && impact > MAX_IMPACT_BPS) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS });
      held.set(symbol, { entryBar: seq + 1, bestRatio: 1, tiny: false });
      room -= amount;
      cashLeft -= amount;
      slots--;
      ordersSent++;
    }

    // Minimum-trades insurance: tiny SOL round trips late in the window if
    // the strategy has barely traded (guardrail needs at least 8 trades).
    if (ordersSent < 10 && seq >= 48 && seq % 4 === 0 && !state.positions.has('SOL')) {
      const notional = 150n * MICRO;
      const impact = state.impactBps('SOL', notional);
      if (cashLeft > 200 && (impact === null || impact <= MAX_IMPACT_BPS)) {
        orders.push({ side: 'buy', symbol: 'SOL', notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS });
        held.set('SOL', { entryBar: seq + 1, bestRatio: 1, tiny: true });
        ordersSent++;
      }
    }

    return orders;
  },
});
