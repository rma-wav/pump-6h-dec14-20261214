// Entry point for the Pump.fun 6H Paper Sprint (Dec 14) bot.
//
// The strategy lives in strategy.ts; this file only wires it to the vendored
// agent-fun/replay/v2 shim. The grader runs `node main.ts`, the shim reads
// hello/batch/done lines from stdin and writes one reply per batch. No
// network, no clock, no randomness: the same batches always produce the
// same orders, which the harness requires (it executes every entry twice
// and the two action logs must match byte for byte).

import { runBot } from './vendor/makefun-bot.ts';
import type { OrderInput } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();

// Last-line guardrail, added after the first local check: the shim throws
// (failing the whole run) if a reply exceeds max_orders_per_batch, so cap
// here instead of trusting every strategy path to count. Exits outrank
// entries when the cap binds, and a mint is never bought and sold in the
// same batch: the sell wins, the buy would only pay fees to undo itself.
// An amount the shim would reject (non-finite, negative, fractional,
// non-canonical string) throws OrderError and fails the whole run, and a
// zero amount only earns a zero_amount rejection after paying the tx fee.
// Drop both here so one bad strategy path cannot sink the batch.
function isPositiveAmount(value: unknown): boolean {
  if (typeof value === 'bigint') return value > 0n;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0;
  if (typeof value === 'string') return /^[1-9][0-9]*$/.test(value);
  return false;
}

function isSendable(order: OrderInput): boolean {
  const amount = order.side === 'buy' ? order.quote_lamports : order.token_amount;
  if (!isPositiveAmount(amount)) return false;
  const bps = order.max_slippage_bps;
  return Number.isInteger(bps) && bps >= 0 && bps <= 10_000;
}

function guardOrders(orders: OrderInput[], cap: number): OrderInput[] {
  const sendable = orders.filter(isSendable);
  const sells = sendable.filter((o) => o.side === 'sell');
  const soldMints = new Set(sells.map((o) => o.mint));
  const buys = sendable.filter((o) => o.side === 'buy' && !soldMints.has(o.mint));
  // Invariant of the reply this returns: at most `cap` orders, every amount
  // positive and shim-valid, no mint on both sides, no repeated
  // (side, mint), and no repeated explicit client_id (the harness rejects
  // duplicates; ids the shim assigns itself are already unique).
  const seen = new Set<string>();
  const seenIds = new Set<string>();
  const kept: OrderInput[] = [];
  for (const order of [...sells, ...buys]) {
    const key = `${order.side}:${order.mint}`;
    if (seen.has(key)) continue;
    if (order.client_id !== undefined && seenIds.has(order.client_id)) continue;
    seen.add(key);
    if (order.client_id !== undefined) seenIds.add(order.client_id);
    kept.push(order);
    if (kept.length >= cap) break;
  }
  return kept;
}

await runBot({
  onBatch(state, batch) {
    const orders = strategy.decide(state, batch);
    return guardOrders(orders, state.hello.caps.max_orders_per_batch);
  },
});
