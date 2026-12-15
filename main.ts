// Pump.fun 6H paper sprint bot (paper money only, house replay).
//
// Most fresh bonding curves die quietly. The ones that pay show real
// SOL arriving from several distinct buyers shortly after creation,
// then a small dip while buy flow is still alive. This bot buys only
// that confirmed dip in a proven young curve, never chases a green
// candle (the 2-slot latency plus ~1.25% round-trip fees eat momentum
// entries), and leaves fast:
//
//   entry  reserve already holds several SOL from many distinct
//          buyers, price dipped a few percent versus ~1 minute ago,
//          recent flow still buy-leaning, price not far under its peak.
//   sizing fixed small stake inside the 1%-of-reserve order cap, at
//          most 5 open positions, most cash never touched so a string
//          of losers cannot threaten the 50% drawdown guardrail.
//   exit   take profit on a strong pop, trailing stop once comfortably
//          green, hard stop on a sharp drop, time stop, and a stale
//          stop: a curve that stops trading is sold, not hoped on.
//
// Guardrails: >= 20 distinct mints round-tripped at >= 0.01 SOL and
// max drawdown <= 50%. The entry filter is loose enough that dozens
// of coins qualify over 6 hours; a late quota mode relaxes it if the
// distinct-mint count is still short after many slots. One shot per
// coin. Deterministic: no clock, no randomness, only slots and events.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// Variant B (tidy-panda sprint): broader entries, 0.03 SOL stake, quicker exits.
const STAKE = LAMPORTS_PER_SOL / 33n;
const MIN_BUY = LAMPORTS_PER_SOL / 50n; // 0.02 SOL, above the 0.01 bar
const MIN_RESERVE_SOL = 6;
const MAX_RESERVE_SOL = 85; // late curves: upside gone, dump risk high
const MAX_AGE_SLOTS = 4500; // ~30 min after creation
const MIN_TRADES = 11;
const MIN_BUYERS = 7;
const MOMENTUM_LOOKBACK = 150; // slots, about a minute
const MIN_MOMENTUM = 0.85; // dip band versus ~1 minute ago
const MAX_MOMENTUM = 0.98;
const MIN_FLOW = 0.5; // buys' share of recent SOL flow
const TAKE_PROFIT = 1.45;
const TRAIL_ARM = 1.22;
const TRAIL_GIVEBACK = 0.89;
const STOP_LOSS = 0.84;
const MAX_HOLD_SLOTS = 3600;
const STALE_SLOTS = 600;
const PEAK_FLOOR = 0.72;
const MAX_TRADES = 40;
const QUOTA_MINTS = 26;
const QUOTA_AFTER_SLOTS = 34000;
// A curve can pass every filter above on stale evidence: trades that
// happened twenty minutes ago say nothing about the next minute. The
// burst counter below decays with a ~150-slot half-life and counts
// only very recent trades, so an entry also needs the curve to be
// actively trading right now, not merely to have traded once.
const MIN_BURST = 1.8;
const BURST_HALF_LIFE = 150;
// This variant enters broader and cheaper, so it also de-risks late
// curves explicitly: past this reserve the remaining upside to
// graduation is thin and a single whale exit moves the price hard,
// so the stake halves instead of the entry being skipped outright.
const LATE_RESERVE_SOL = 40;
const LATE_STAKE_DIVISOR = 2n;

interface Track {
  created: number;
  trades: number;
  burst: number;
  buyers: Set<string>;
  buyFlow: number;
  sellFlow: number;
  flowSlot: number;
  samples: Array<[number, number]>;
  lastTradeSlot: number;
  peak: number;
}

const tracks = new Map<string, Track>();
const entryPrice = new Map<string, number>();
const entrySlot = new Map<string, number>();
const peakPrice = new Map<string, number>();
const traded = new Set<string>();
let firstSlot = -1;

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

function newTrack(slot: number): Track {
  return {
    created: slot,
    trades: 0,
    burst: 0,
    buyers: new Set(),
    buyFlow: 0,
    sellFlow: 0,
    flowSlot: slot,
    samples: [],
    lastTradeSlot: slot,
    peak: 0,
  };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const orders: OrderInput[] = [];
    const tx = state.txFeeLamports();

    // Fold events into per-mint trackers.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!tracks.has(e.mint)) tracks.set(e.mint, newTrack(slot));
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let t = tracks.get(e.mint);
      if (!t) {
        t = newTrack(slot);
        tracks.set(e.mint, t);
      }
      const gap = slot - t.flowSlot;
      if (gap > 0) {
        const decay = Math.pow(0.5, gap / 150);
        t.buyFlow *= decay;
        t.sellFlow *= decay;
        t.burst *= Math.pow(0.5, gap / BURST_HALF_LIFE);
        t.flowSlot = slot;
      }
      t.burst += 1;
      const sol = Number(BigInt(e.sol_amount)) / 1e9;
      if (e.is_buy) {
        t.buyFlow += sol;
        if (t.buyers.size < 64) t.buyers.add(e.user);
      } else {
        t.sellFlow += sol;
      }
      t.trades += 1;
      t.lastTradeSlot = slot;
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (p > t.peak) t.peak = p;
      const last = t.samples[t.samples.length - 1];
      if (!last || slot - last[0] >= 25) {
        t.samples.push([slot, p]);
        if (t.samples.length > 240) t.samples.splice(0, t.samples.length - 240);
      } else {
        last[1] = p;
      }
    }

    // Record entry price and slot from fills.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') {
        traded.add(f.mint);
        const c = state.curves.get(f.mint);
        if (c && !entryPrice.has(f.mint)) {
          const p = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
          entryPrice.set(f.mint, p);
          entrySlot.set(f.mint, slot);
          peakPrice.set(f.mint, p);
        }
      }
    }

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }

    // Exits first: free position slots and cash before new entries.
    for (const [mint, hold] of state.positions) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (pendingSell.has(mint) || hold.token_amount === 0n) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const entry = entryPrice.get(mint);
      const since = slot - (entrySlot.get(mint) ?? slot);
      let peak = peakPrice.get(mint) ?? p;
      if (p > peak) {
        peak = p;
        peakPrice.set(mint, p);
      }
      const t = tracks.get(mint);
      const stale = t !== undefined && slot - t.lastTradeSlot > STALE_SLOTS && since > STALE_SLOTS;
      let sell = stale || since >= MAX_HOLD_SLOTS;
      if (entry !== undefined && entry > 0) {
        const ratio = p / entry;
        if (ratio >= TAKE_PROFIT || ratio <= STOP_LOSS) sell = true;
        else if (peak / entry >= TRAIL_ARM && p <= peak * TRAIL_GIVEBACK) sell = true;
      }
      if (sell) {
        orders.push({ side: 'sell', mint, token_amount: hold.token_amount, max_slippage_bps: 1500 });
        entryPrice.delete(mint);
        entrySlot.delete(mint);
        peakPrice.delete(mint);
      }
    }

    // Entries: score this batch's fresh candidates, best first.
    const quotaMode = traded.size < QUOTA_MINTS && elapsed > QUOTA_AFTER_SLOTS;
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const cashFloor = (BigInt(state.hello.capital.lamports) * 55n) / 100n;

    if (slotsFree > 0 && traded.size < MAX_TRADES && orders.length < state.hello.caps.max_orders_per_batch) {
      const seen = new Set<string>();
      const cands: Array<{ mint: string; score: number; late: boolean }> = [];
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
        seen.add(e.mint);
        const mint = e.mint;
        if (state.positions.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
        if (traded.has(mint)) continue;
        const t = tracks.get(mint);
        const curve = state.curves.get(mint);
        if (!t || !curve || curve.complete) continue;
        if (slot - t.created > MAX_AGE_SLOTS) continue;
        const reserveSol = Number(curve.real_quote_reserves) / 1e9;
        if (reserveSol < (quotaMode ? Math.max(2, MIN_RESERVE_SOL / 2) : MIN_RESERVE_SOL)) continue;
        if (reserveSol > MAX_RESERVE_SOL) continue;
        if (t.trades < (quotaMode ? 8 : MIN_TRADES)) continue;
        if (t.buyers.size < (quotaMode ? 5 : MIN_BUYERS)) continue;
        // Still trading now, not just historically (see MIN_BURST).
        // Quota mode halves the bar rather than dropping it: a dead
        // curve bought only to fill the mint count still pays fees
        // and slippage on the way out.
        if (t.burst < (quotaMode ? MIN_BURST / 2 : MIN_BURST)) continue;
        const flow = t.buyFlow + t.sellFlow;
        if (flow <= 0) continue;
        const flowShare = t.buyFlow / flow;
        if (flowShare < (quotaMode ? 0.5 : MIN_FLOW)) continue;
        const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        let past = 0;
        for (let i = t.samples.length - 1; i >= 0; i--) {
          if (t.samples[i][0] <= slot - MOMENTUM_LOOKBACK) {
            past = t.samples[i][1];
            break;
          }
        }
        if (past <= 0) {
          if (!quotaMode) continue;
          past = t.samples.length > 0 ? t.samples[0][1] : p;
          if (past <= 0) continue;
        }
        const mom = p / past;
        if (mom < (quotaMode ? Math.min(0.9, MIN_MOMENTUM) : MIN_MOMENTUM)) continue;
        if (mom > (quotaMode ? Math.max(1.35, MAX_MOMENTUM) : MAX_MOMENTUM)) continue;
        if (t.peak > 0 && p < t.peak * PEAK_FLOOR) continue;
        if (state.maxBuyLamports(mint) < MIN_BUY) continue;
        const burstScore = Math.min(t.burst, 8) / 16;
        const score =
          flowShare * 2 + Math.min(mom, 2) + Math.min(t.buyers.size, 20) / 20 + burstScore;
        cands.push({ mint, score, late: reserveSol > LATE_RESERVE_SOL });
      }
      cands.sort((a, b) => b.score - a.score);
      for (const c of cands) {
        if (slotsFree <= 0) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        const cap = state.maxBuyLamports(c.mint);
        // Late curves get half stake (see LATE_RESERVE_SOL); quota
        // entries are already minimum-size and stay as they are.
        const baseStake = c.late ? STAKE / LATE_STAKE_DIVISOR : STAKE;
        const want = quotaMode ? MIN_BUY + MIN_BUY / 4n : baseStake;
        const amount = cap < want ? cap : want;
        if (amount < MIN_BUY) continue;
        if (free - amount - tx < cashFloor) break;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: 800 });
        free -= amount + tx;
        slotsFree -= 1;
      }
    }

    // Housekeeping so the tracker map cannot grow without bound.
    if (tracks.size > 4000) {
      for (const [mint, t] of tracks) {
        if (slot - t.lastTradeSlot > 9000 && !state.positions.has(mint)) tracks.delete(mint);
        if (tracks.size <= 3000) break;
      }
    }

    return orders;
  },
});
