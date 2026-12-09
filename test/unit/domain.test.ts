/** The post status is derived from its targets' statuses: every outcome of the state machine. */
import { describe, expect, it } from 'vitest';
import { aggregatePostStatus, type PostStatus, type TargetStatus } from '../../src/domain.js';

const cases: Array<[TargetStatus[], PostStatus]> = [
  [[], 'draft'],
  [['draft', 'draft'], 'draft'],
  [['cancelled'], 'cancelled'],
  [['rejected', 'rejected'], 'rejected'],
  [['published', 'pending_approval'], 'pending_approval'],
  [['scheduled', 'publishing'], 'publishing'],
  [['published', 'needs_review'], 'needs_review'],
  [['deleted', 'cancelled'], 'deleted'],
  [['deleted'], 'deleted'],
  [['published', 'published'], 'published'],
  [['published', 'cancelled'], 'published'],
  [['published', 'deleted'], 'partially_published'],
  [['scheduled', 'failed'], 'scheduled'],
  [['retry_wait', 'published'], 'scheduled'],
  [['published', 'failed'], 'partially_published'],
  [['published', 'missed'], 'partially_published'],
  [['missed', 'missed'], 'missed'],
  [['missed', 'failed'], 'failed'],
  [['failed'], 'failed'],
  [['rejected', 'failed'], 'failed'],
  [['draft', 'scheduled'], 'scheduled'],
];

describe('aggregatePostStatus', () => {
  it.each(cases)('%j → %s', (targets, expected) => {
    expect(aggregatePostStatus(targets)).toBe(expected);
  });
});
