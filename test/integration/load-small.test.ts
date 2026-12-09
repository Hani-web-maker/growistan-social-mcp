/**
 * The load scenario at a size that fits the integration suite: every fault the full run
 * injects (test/load/load.test.ts) happens here too, so CI checks "never twice" on each push.
 */
import { describe, expect, it } from 'vitest';
import { expectExactlyOnce } from '../load/assert.js';
import { runLoad } from '../load/scenario.js';

describe('publishing under load (small)', () => {
  it('races 3 workers over 5 brands × 8 platforms with faults and a dead worker', async () => {
    const r = await runLoad({
      brands: 5,
      postsPerBrand: 3,
      workers: 3,
      zombieClaims: 12,
      faults: { transient: 0.15, lostResponse: 0.1, latency: [5, 25] },
    });
    expect(r.targets).toBe(120);
    expectExactlyOnce(r);
    expect(r.transientFailures).toBeGreaterThan(0);
    expect(r.lostResponses).toBeGreaterThan(0);
    // The dead worker's sent half is found by reconcile, its unsent half sent once.
    expect(r.reconciles).toBeGreaterThanOrEqual(12 + r.lostResponses);
    expect(r.clockAdvances).toBeGreaterThan(0);
  }, 120_000);
});
