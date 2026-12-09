/**
 * Full-size load run (#44): 50 brands × 8 platforms, 500 posts (4,000 targets) due in the
 * same minute, 4 worker processes. `pnpm test:load`; results are written to
 * test/load/last-run-<workers>w.json and summarised in docs/perf.md.
 */
import { writeFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { expectExactlyOnce } from './assert.js';
import { runLoad } from './scenario.js';

/** LOAD_WORKERS=1|2|8 repeats the run with another number of worker processes. */
const WORKERS = Number(process.env.LOAD_WORKERS ?? 4);

describe('publishing under load', () => {
  it('publishes 4,000 targets due in one minute exactly once each', async () => {
    const r = await runLoad({
      brands: 50,
      postsPerBrand: 10,
      workers: WORKERS,
      zombieClaims: 40,
      faults: { transient: 0.05, lostResponse: 0.02, latency: [30, 120] },
    });
    await writeFile(
      new URL(`./last-run-${WORKERS}w.json`, import.meta.url),
      `${JSON.stringify({ at: new Date().toISOString(), ...r }, null, 2)}\n`,
    );
    expect(r.posts).toBe(500);
    expect(r.targets).toBe(4000);
    expectExactlyOnce(r);
    expect(r.transientFailures).toBeGreaterThan(0);
    expect(r.lostResponses).toBeGreaterThan(0);
  });
});
