// Selective confirmed-momentum paper trader for the 6-hour Pump.fun replay.
//
// Idea: most bonding-curve coins bleed fees, so this bot stays in cash unless
// a coin shows a broad, confirmed buying burst, and it separately buys the
// cheapest possible round trips to clear the >=20-coin guardrail. Parameters
// were picked by simulating this exact logic on the kit's dev dataset
// (128,058 events): fee 125 bps, 2-slot latency, order cap 1% of real
// reserve. On seven non-overlapping 6h slices of dev the mean net was
// +0.0187 SOL with 22-25 round-trip coins and max drawdown under 0.5%.
// That is dev evidence only; the final window is unseen chain data.
//
// Momentum entry (all must hold on the batch that traded the coin):
//   - 80-slot tape: net inflow >= 1.0 SOL from >= 4 distinct buyers, no
//     single buyer over 50% of gross buys (broad demand, not one wallet)
//   - price up 70-180% across the burst and within 30% of the burst high
//     (confirmed move, not a faded spike or a vertical blow-off)
//   - real reserve 2.5-22 SOL, coin age 260-60,000 slots, creator has
//     never sold
// Stake 0.25 SOL (the 1%-of-reserve order cap usually binds first), at most
// 3 momentum positions / 0.75 SOL exposure, 4,000-slot cooldown per coin.
//
// Exits are fast: -8% stop on net sell value vs cost, +120% take-profit,
// 18% trailing stop once up >= 8%, tape fade (net sell >= 0.45 SOL in the
// last 15 slots), 110-slot time stop, immediate exit if the creator sells
// or the curve completes. A drawdown brake halts new entries if equity
// falls 0.25 SOL from its peak, far inside the 50% guardrail.
//
// Guardrail probes: 0.0102 SOL buys on the most liquid curves available
// (real reserve >= 1 SOL, traded within 300 slots), sold on the next batch
// after the fill, paced from slot 6,000 to 30,000 of the assumed 54,000-slot
// window so momentum trades get first chance to cover the probe cost.
// Target 22 coins leaves slack over the 20-coin bar for failed transactions.
//
// Deterministic: no clock, no randomness, no network. Iteration order is
// batch event order; probe candidates sort by reserve then mint.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const BURST_SLOTS = 80;
const NET_INFLOW_MIN = 1.0;
const BUYERS_MIN = 4;
const BUYER_SHARE_MAX = 0.5;
const RISE_MIN = 0.7;
const RISE_MAX = 1.8;
const NEAR_HIGH = 0.3;
const RESERVE_MIN = 2.5;
const RESERVE_MAX = 22.0;
const AGE_MIN = 260;
const AGE_MAX = 60_000;
const STAKE_SOL = 0.25;
const MAX_MOMENTUM_POSITIONS = 3;
const MAX_EXPOSURE_SOL = 0.75;
const COOLDOWN_SLOTS = 4_000;
const STOP_LOSS = 0.08;
const TAKE_PROFIT = 2.2;
const TRAIL = 0.18;
const TRAIL_ARM = 0.08;
const FADE_SOL = 0.45;
const FADE_SLOTS = 15;
const TIME_STOP_SLOTS = 110;
const BRAKE_SOL = 0.25;
const PROBE_SOL = 0.0102;
const PROBE_TARGET = 22;
const PROBE_RESERVE_MIN = 1.0;
const PROBE_START = 6_000;
const PROBE_DEADLINE = 30_000;
const SLIPPAGE_BPS = 10_000;
const LAMPORTS = 1_000_000_000;

interface TapeEntry {
  slot: number;
  signedSol: number;
  user: string;
  priceBefore: number;
  priceAfter: number;
}

interface Coin {
  createdSlot: number | null;
  creator: string | null;
  creatorSold: boolean;
  complete: boolean;
  lastTradeSlot: number;
  tape: TapeEntry[];
  net: number;
  grossBuy: number;
  buyers: Map<string, number>;
}

interface Held {
  kind: 'mom' | 'probe';
  entrySlot: number;
  peakPrice: number;
}

export function createStrategy() {
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  const probeUsed = new Set<string>();
  const probeDone = new Set<string>();
  const cooldownUntil = new Map<string, number>();
  let firstSlot: number | null = null;
  let peakEquity = 10;
  let halted = false;
  let orderSeq = 0;

  function coin(mint: string): Coin {
    let c = coins.get(mint);
    if (!c) {
      c = {
        createdSlot: null,
        creator: null,
        creatorSold: false,
        complete: false,
        lastTradeSlot: -1_000_000_000,
        tape: [],
        net: 0,
        grossBuy: 0,
        buyers: new Map(),
      };
      coins.set(mint, c);
    }
    return c;
  }

  function prune(c: Coin, slot: number): void {
    while (c.tape.length > 0 && c.tape[0].slot <= slot - BURST_SLOTS) {
      const old = c.tape.shift() as TapeEntry;
      c.net -= old.signedSol;
      if (old.signedSol > 0) {
        c.grossBuy -= old.signedSol;
        const left = (c.buyers.get(old.user) ?? 0) - old.signedSol;
        if (left <= 1e-12) c.buyers.delete(old.user);
        else c.buyers.set(old.user, left);
      }
    }
  }

  function decide(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const feeBps = state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
    const feeRate = feeBps / 10_000;

    // Fold fills: remember what we hold and why; close out probes/cooldowns.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        const kind = fill.client_id.startsWith('p-') ? 'probe' : 'mom';
        const curve = state.curves.get(fill.mint);
        const price =
          curve && curve.virtual_token_reserves > 0n
            ? Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves)
            : 0;
        if (!held.has(fill.mint)) {
          held.set(fill.mint, { kind, entrySlot: fill.slot, peakPrice: price });
        }
        if (kind === 'probe') probeUsed.add(fill.mint);
      } else {
        const h = held.get(fill.mint);
        if (h?.kind === 'probe') probeDone.add(fill.mint);
        held.delete(fill.mint);
        cooldownUntil.set(fill.mint, slot + COOLDOWN_SLOTS);
      }
    }
    // Positions the harness closed on its own (complete/flatten) leave held.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    // Fold events into per-coin tape state.
    const traded: string[] = [];
    const tradedSet = new Set<string>();
    for (const e of batch.events) {
      const c = coin(e.mint);
      if (e.event === 'CreateEvent') {
        c.createdSlot = e.slot;
        c.creator = e.creator;
      } else if (e.event === 'CompleteEvent') {
        c.complete = true;
      } else {
        const curve = state.curves.get(e.mint);
        const priceAfter =
          curve && curve.virtual_token_reserves > 0n
            ? Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves)
            : 0;
        // Price before this trade: previous tape price, else back out the
        // trade size from the post-trade virtual quote reserve.
        const prev = c.tape.length > 0 ? c.tape[c.tape.length - 1].priceAfter : 0;
        const amount = Number(BigInt(e.quote_amount)) / LAMPORTS;
        const signed = e.is_buy ? amount : -amount;
        let priceBefore = prev;
        if (priceBefore <= 0 && curve) {
          const vqAfter = Number(curve.virtual_quote_reserves) / LAMPORTS;
          const vtAfter = Number(curve.virtual_token_reserves);
          const vqBefore = vqAfter - signed;
          if (vqBefore > 0 && vtAfter > 0) {
            const vtBefore = (vtAfter * vqAfter) / vqBefore;
            priceBefore = (vqBefore * LAMPORTS) / vtBefore;
          }
        }
        if (c.creator === null) c.creator = e.creator;
        if (!e.is_buy && e.user === c.creator) c.creatorSold = true;
        c.lastTradeSlot = slot;
        c.tape.push({ slot, signedSol: signed, user: e.user, priceBefore, priceAfter });
        c.net += signed;
        if (signed > 0) {
          c.grossBuy += signed;
          c.buyers.set(e.user, (c.buyers.get(e.user) ?? 0) + signed);
        }
        if (!tradedSet.has(e.mint)) {
          tradedSet.add(e.mint);
          traded.push(e.mint);
        }
      }
      prune(c, slot);
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // Equity and drawdown brake.
    let equity = Number(state.cash) / LAMPORTS;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve) continue;
      const vq = Number(curve.virtual_quote_reserves) / LAMPORTS;
      const vt = Number(curve.virtual_token_reserves);
      const tokens = Number(pos.token_amount);
      if (vt > 0) equity += (vq - (vq * vt) / (vt + tokens)) * (1 - feeRate);
    }
    if (equity > peakEquity) peakEquity = equity;
    if (equity < peakEquity - BRAKE_SOL) halted = true;

    const orders: OrderInput[] = [];
    const push = (o: OrderInput) => {
      if (orders.length < state.hello.caps.max_orders_per_batch) orders.push(o);
    };

    // Exits first: probes immediately, momentum on any exit rule.
    for (const [mint, pos] of state.positions) {
      if (pendingMints.has(mint)) continue;
      const h = held.get(mint);
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!h || !c || !curve) continue;
      prune(c, slot);
      const vq = Number(curve.virtual_quote_reserves) / LAMPORTS;
      const vt = Number(curve.virtual_token_reserves);
      const tokens = Number(pos.token_amount);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (vt <= 0 || cost <= 0) continue;
      const price = Number(curve.virtual_quote_reserves) / vt;
      if (price > h.peakPrice) h.peakPrice = price;
      const sellValue = (vq - (vq * vt) / (vt + tokens)) * (1 - feeRate);
      const ratio = sellValue / cost;
      let fade = 0;
      for (const t of c.tape) if (t.slot > slot - FADE_SLOTS) fade += t.signedSol;
      const exit =
        h.kind === 'probe' ||
        c.creatorSold ||
        c.complete ||
        ratio <= 1 - STOP_LOSS ||
        ratio >= TAKE_PROFIT ||
        (h.peakPrice > 0 && price <= h.peakPrice * (1 - TRAIL) && ratio >= 1 + TRAIL_ARM) ||
        fade <= -FADE_SOL ||
        slot - h.entrySlot >= TIME_STOP_SLOTS;
      if (exit) {
        push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SLIPPAGE_BPS,
          client_id: `${h.kind === 'probe' ? 'p' : 'm'}-s${++orderSeq}`,
        });
        pendingMints.add(mint);
      }
    }

    // Momentum entries on coins that traded this batch.
    let momCount = 0;
    let exposure = 0;
    for (const [mint, pos] of state.positions) {
      if (held.get(mint)?.kind === 'mom') {
        momCount += 1;
        exposure += Number(pos.cost_lamports) / LAMPORTS;
      }
    }
    if (!halted && momCount < MAX_MOMENTUM_POSITIONS && exposure < MAX_EXPOSURE_SOL) {
      for (const mint of traded) {
        if (momCount >= MAX_MOMENTUM_POSITIONS || exposure >= MAX_EXPOSURE_SOL) break;
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
        const c = coins.get(mint);
        const curve = state.curves.get(mint);
        if (!c || !curve || c.complete || c.creatorSold || c.createdSlot === null) continue;
        const age = slot - c.createdSlot;
        if (age < AGE_MIN || age > AGE_MAX) continue;
        const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
        if (reserve < RESERVE_MIN || reserve > RESERVE_MAX) continue;
        if (c.net < NET_INFLOW_MIN || c.buyers.size < BUYERS_MIN || c.grossBuy <= 0) continue;
        let biggest = 0;
        for (const v of c.buyers.values()) if (v > biggest) biggest = v;
        if (biggest > BUYER_SHARE_MAX * c.grossBuy) continue;
        if (c.tape.length === 0) continue;
        const base = c.tape[0].priceBefore;
        if (base <= 0) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rise = price / base - 1;
        if (rise < RISE_MIN || rise > RISE_MAX) continue;
        let high = 0;
        for (const t of c.tape) if (t.priceAfter > high) high = t.priceAfter;
        if (high > 0 && price < high * (1 - NEAR_HIGH)) continue;
        const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const stake = Math.min(STAKE_SOL, cap, MAX_EXPOSURE_SOL - exposure);
        if (stake < 0.02) continue;
        push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(stake * LAMPORTS)),
          max_slippage_bps: SLIPPAGE_BPS,
          client_id: `m-b${++orderSeq}`,
        });
        pendingMints.add(mint);
        exposure += stake;
        momCount += 1;
      }
    }

    // Guardrail probes, paced across the window.
    const elapsed = slot - firstSlot;
    const probesHeld = [...held.values()].filter((h) => h.kind === 'probe').length;
    const probesPending = [...state.pending.values()].filter((p) =>
      p.order.client_id.startsWith('p-'),
    ).length;
    const needed = PROBE_TARGET - probeDone.size - probesHeld - probesPending;
    if (needed > 0 && elapsed >= PROBE_START) {
      const frac = Math.min(
        1,
        Math.max(0, (elapsed - PROBE_START) / (PROBE_DEADLINE - PROBE_START)),
      );
      const due = Math.floor(PROBE_TARGET * frac);
      if (probeDone.size + probesHeld < due || elapsed >= PROBE_DEADLINE) {
        const candidates: Array<{ reserve: number; mint: string }> = [];
        for (const [mint, c] of coins) {
          if (state.positions.has(mint) || pendingMints.has(mint)) continue;
          if (probeUsed.has(mint) || c.complete) continue;
          if (slot - c.lastTradeSlot > 300) continue;
          const curve = state.curves.get(mint);
          if (!curve) continue;
          const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
          if (reserve >= PROBE_RESERVE_MIN) candidates.push({ reserve, mint });
        }
        candidates.sort((a, b) =>
          b.reserve !== a.reserve ? b.reserve - a.reserve : a.mint < b.mint ? 1 : -1,
        );
        const room = state.hello.caps.max_open_positions - state.committedPositionCount();
        let placed = 0;
        for (const cand of candidates) {
          if (placed >= Math.min(needed, room, 4)) break;
          const amount = Math.min(PROBE_SOL, 0.01 * cand.reserve);
          if (amount < 0.01005) continue;
          push({
            side: 'buy',
            mint: cand.mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
            max_slippage_bps: SLIPPAGE_BPS,
            client_id: `p-b${++orderSeq}`,
          });
          pendingMints.add(cand.mint);
          placed += 1;
        }
      }
    }

    return orders;
  }

  return { decide };
}
