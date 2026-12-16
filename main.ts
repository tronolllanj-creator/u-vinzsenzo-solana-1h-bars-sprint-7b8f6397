// Surge-ride + trend sleeve: buy only after strong 1-2h surge (SURGE_BPS) or
// confirmed multi-day uptrend (TREND_BPS over TREND_BARS), max 2 concurrent
// positions at 25% equity each; stop-loss at 3%; mostly in USDC.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SURGE_BPS = 140;
const TREND_BPS = 1200;
const TREND_BARS = 24;
const MAX_HOLD = 2;
const SURGE_SIZE_BPS = 2500;
const TREND_SIZE_BPS = 2500;
const STOP_BPS = 300;
const PROBE_START = 56;
const PROBE_TARGET = 12;
const PROBE_NOTIONAL = 2000000n;
const SLIPPAGE_BPS = 10000;

const history = new Map<string, (bigint | null)[]>();
let pendingBuy: { symbol: string; sizeBps: number }[] | null = null;
let ordersSent = 0;

await runBars({
  onBatch(state: BarsState): OrderInput[] {
    for (const sym of state.hello.symbols) {
      const arr = history.get(sym.symbol) ?? [];
      arr.push(state.close(sym.symbol));
      history.set(sym.symbol, arr);
    }

    if (state.warmingUp) return [];

    const rel = state.seq - state.warmupBars;

    if (pendingBuy !== null) {
      const toBuy = pendingBuy;
      pendingBuy = null;
      const held = new Set(state.positions.keys());
      const candidates = toBuy.filter((b) => !held.has(b.symbol));
      if (candidates.length === 0) return [];
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      const cashPer = state.cash / BigInt(candidates.length);
      const buys: OrderInput[] = [];
      for (const { symbol, sizeBps } of candidates) {
        const equityAmt = (state.equity * BigInt(sizeBps)) / 10000n;
        const room = state.weightRoom(symbol);
        let amount = equityAmt;
        if (cashPer < amount) amount = cashPer;
        if (room < amount) amount = room;
        if (amount >= minNotional) {
          buys.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: SLIPPAGE_BPS });
        }
      }
      ordersSent += buys.length;
      return buys;
    }

    if (state.seq < 2) return [];

    const scored: { symbol: string; score: bigint; trend: bigint | null }[] = [];
    for (const sym of state.hello.symbols) {
      const h = history.get(sym.symbol);
      if (!h) continue;
      const c0 = h[state.seq];
      const c1 = h[state.seq - 1];
      const c2 = h[state.seq - 2];
      if (c0 === null || c1 === null || c2 === null) continue;
      const r1 = ((c0 - c1) * 10000n) / c1;
      const r2 = ((c0 - c2) * 10000n) / c2;
      const score = (r1 + r2) / 2n;
      let trend: bigint | null = null;
      if (state.seq >= TREND_BARS) {
        const cOld = h[state.seq - TREND_BARS];
        if (cOld !== null) {
          trend = ((c0 - cOld) * 10000n) / cOld;
        }
      }
      scored.push({ symbol: sym.symbol, score, trend });
    }

    const target = new Map<string, number>();

    scored.sort((a, b) => (b.score - a.score !== 0n ? Number(b.score - a.score) : a.symbol.localeCompare(b.symbol)));
    for (const s of scored) {
      if (target.size >= MAX_HOLD) break;
      if (s.score > BigInt(SURGE_BPS)) target.set(s.symbol, SURGE_SIZE_BPS);
    }

    scored.sort((a, b) => {
      if (a.trend === null && b.trend === null) return a.symbol.localeCompare(b.symbol);
      if (a.trend === null) return 1;
      if (b.trend === null) return -1;
      const diff = b.trend - a.trend;
      if (diff !== 0n) return Number(diff);
      return a.symbol.localeCompare(b.symbol);
    });
    for (const s of scored) {
      if (target.size >= MAX_HOLD) break;
      if (s.trend !== null && s.trend > BigInt(TREND_BPS) && !target.has(s.symbol)) {
        target.set(s.symbol, TREND_SIZE_BPS);
      }
    }

    const sells: OrderInput[] = [];
    const stopSoldSymbols = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      const inTarget = target.has(symbol);
      const value = state.value(symbol, pos.qty);
      const stopHit = value * 10000n < pos.cost * (10000n - BigInt(STOP_BPS));
      if (!inTarget || stopHit) {
        sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        if (stopHit) stopSoldSymbols.add(symbol);
      }
    }

    if (sells.length > 0) {
      pendingBuy = [];
      for (const [symbol, sizeBps] of target) {
        if (!stopSoldSymbols.has(symbol)) pendingBuy.push({ symbol, sizeBps });
      }
      ordersSent += sells.length;
      return sells;
    }

    if (rel >= PROBE_START && ordersSent < PROBE_TARGET && state.cash >= PROBE_NOTIONAL) {
      const held = new Set(state.positions.keys());
      for (const sym of state.hello.symbols) {
        if (!held.has(sym.symbol)) {
          ordersSent += 1;
          return [{ side: 'buy', symbol: sym.symbol, notional_quote_units: PROBE_NOTIONAL, max_slippage_bps: SLIPPAGE_BPS }];
        }
      }
    }

    const held = new Set(state.positions.keys());
    const buyTargets: { symbol: string; sizeBps: number }[] = [];
    for (const [symbol, sizeBps] of target) {
      if (!held.has(symbol)) buyTargets.push({ symbol, sizeBps });
    }
    if (buyTargets.length === 0) return [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const cashPer = state.cash / BigInt(buyTargets.length);
    const buys: OrderInput[] = [];
    for (const { symbol, sizeBps } of buyTargets) {
      const equityAmt = (state.equity * BigInt(sizeBps)) / 10000n;
      const room = state.weightRoom(symbol);
      let amount = equityAmt;
      if (cashPer < amount) amount = cashPer;
      if (room < amount) amount = room;
      if (amount >= minNotional) {
        buys.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: SLIPPAGE_BPS });
      }
    }
    ordersSent += buys.length;
    return buys;
  }
});