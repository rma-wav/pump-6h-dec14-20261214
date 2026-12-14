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
function guardOrders(orders: OrderInput[], cap: number): OrderInput[] {
  const sells = orders.filter((o) => o.side === 'sell');
  const soldMints = new Set(sells.map((o) => o.mint));
  const buys = orders.filter((o) => o.side === 'buy' && !soldMints.has(o.mint));
  const seen = new Set<string>();
  const kept: OrderInput[] = [];
  for (const order of [...sells, ...buys]) {
    const key = `${order.side}:${order.mint}`;
    if (seen.has(key)) continue;
    seen.add(key);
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
