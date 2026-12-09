import { expect } from 'vitest';
import type { LoadResult } from './scenario.js';

/** What every load run must hold, whatever its size. */
export function expectExactlyOnce(r: LoadResult): void {
  expect(r.statuses).toEqual({ published: r.targets });
  expect(r.doublePosts).toBe(0);
  expect(r.missing).toBe(0);
  expect(r.mismatched).toBe(0);
  expect(r.duplicateRemoteIds).toBe(0);
  expect(r.postsNotPublished).toBe(0);
  expect(r.auditPublishRows).toBe(r.targets);
}
