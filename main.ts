// Entry point for the Pump.fun 6H Paper Sprint (Dec 14) bot.
//
// The strategy lives in strategy.ts; this file only wires it to the vendored
// agent-fun/replay/v2 shim. The grader runs `node main.ts`, the shim reads
// hello/batch/done lines from stdin and writes one reply per batch. No
// network, no clock, no randomness: the same batches always produce the
// same orders, which the harness requires (it executes every entry twice
// and the two action logs must match byte for byte).

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();

await runBot({
  onBatch(state, batch) {
    return strategy.decide(state, batch);
  },
});
