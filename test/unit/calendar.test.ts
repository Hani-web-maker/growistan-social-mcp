import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';
import {
  contentMix,
  DEFAULT_CATEGORIES,
  suggestSlots,
  type Candidate,
  type SlotRequest,
} from '../../src/analytics/calendar.js';
import { PolicySchema } from '../../src/policy/schema.js';

const TZ = 'Asia/Karachi';
const ALL = [1, 2, 3, 4, 5, 6, 7];
const local = (iso: string) => DateTime.fromISO(iso, { zone: TZ });
const cands: Candidate[] = [
  { time: '10:00', days: ALL, weight: 1, reason: 'brand posting slot' },
  { time: '19:00', days: [1, 2, 3, 4, 5], weight: 1.4, reason: 'history' },
];
function req(p: Partial<SlotRequest> = {}): SlotRequest {
  return {
    tz: TZ,
    now: local('2026-12-07T08:00').toJSDate(), // Monday
    from: local('2026-12-07T00:00'),
    days: 7,
    count: 7,
    platforms: ['facebook', 'instagram'],
    policy: PolicySchema.parse({}),
    existing: [],
    candidates: cands,
    ...p,
  };
}

describe('suggest_slots', () => {
  it('spreads one slot per day first, best-weighted time of each day', () => {
    const plan = suggestSlots(req());
    expect(plan.slots.map((s) => s.local)).toEqual([
      '2026-12-07 19:00',
      '2026-12-08 19:00',
      '2026-12-09 19:00',
      '2026-12-10 19:00',
      '2026-12-11 19:00',
      '2026-12-12 10:00', // weekend: only the 10:00 slot applies
      '2026-12-13 10:00',
    ]);
    expect(plan.slots[0]!.reason).toBe('history');
    expect(plan.slots[0]!.at.toISOString()).toBe('2026-12-07T14:00:00.000Z');
  });

  it('then fills a second round, sorted by time', () => {
    const plan = suggestSlots(req({ days: 2, count: 4 }));
    expect(plan.slots.map((s) => s.local)).toEqual([
      '2026-12-07 10:00',
      '2026-12-07 19:00',
      '2026-12-08 10:00',
      '2026-12-08 19:00',
    ]);
  });

  it('never suggests a time in the past or within the 10-minute lead', () => {
    const plan = suggestSlots(
      req({ now: local('2026-12-07T18:55').toJSDate(), days: 1, count: 3 }),
    );
    expect(plan.slots).toEqual([]);
    expect(plan.full_days).toEqual([{ date: '2026-12-07', reason: 'in the past' }]);
  });

  it('respects the daily cap per platform, counting posts already planned', () => {
    const policy = PolicySchema.parse({ max_posts_per_day: { default: 3, instagram: 1 } });
    const existing = [{ platform: 'instagram', scheduledAt: local('2026-12-08T12:00').toJSDate() }];
    const plan = suggestSlots(req({ policy, days: 2, count: 4, existing }));
    // Instagram may post once a day: Monday gets one slot, Tuesday none.
    expect(plan.slots.map((s) => s.local)).toEqual(['2026-12-07 19:00']);
    expect(plan.full_days).toEqual([
      { date: '2026-12-08', reason: 'instagram daily cap (1) reached' },
    ]);
  });

  it('keeps min_minutes_between_posts from planned posts on the same platform only', () => {
    const policy = PolicySchema.parse({ min_minutes_between_posts: 120 });
    const plan = suggestSlots(
      req({
        policy,
        days: 1,
        count: 2,
        existing: [
          { platform: 'facebook', scheduledAt: local('2026-12-07T18:00').toJSDate() },
          { platform: 'tiktok', scheduledAt: local('2026-12-07T10:30').toJSDate() },
        ],
      }),
    );
    expect(plan.slots.map((s) => s.local)).toEqual(['2026-12-07 10:00']);
  });

  it('skips a wall-clock time that does not exist on a DST change day', () => {
    // New York springs forward on 2027-03-14: 02:30 does not exist.
    const ny = 'America/New_York';
    const plan = suggestSlots(
      req({
        tz: ny,
        now: DateTime.fromISO('2027-03-13T00:00', { zone: ny }).toJSDate(),
        from: DateTime.fromISO('2027-03-14T00:00', { zone: ny }),
        days: 1,
        count: 2,
        candidates: [
          { time: '02:30', days: ALL, weight: 2, reason: 'night' },
          { time: '09:00', days: ALL, weight: 1, reason: 'morning' },
        ],
      }),
    );
    expect(plan.slots.map((s) => s.local)).toEqual(['2027-03-14 09:00']);
  });
});

describe('content_mix_report', () => {
  const rows = (spec: Record<string, number>, platform = 'facebook') =>
    Object.entries(spec).flatMap(([c, k]) =>
      Array.from({ length: k }, () => ({ category: c === 'none' ? null : c, platform })),
    );

  it('without a target: shares, unused default categories first, one-sided warning', () => {
    const r = contentMix([
      ...rows({ offer: 6, educational: 2 }),
      ...rows({ offer: 1 }, 'instagram'),
    ]);
    expect(r.total_posts).toBe(9);
    expect(r.categories).toEqual([
      { category: 'offer', posts: 7, share_pct: 77.8 },
      { category: 'educational', posts: 2, share_pct: 22.2 },
    ]);
    expect(r.by_platform).toEqual({
      facebook: { offer: 6, educational: 2 },
      instagram: { offer: 1 },
    });
    // Unused defaults first, then the least-used categories in use.
    expect(r.suggest_next).toEqual([
      'project_showcase',
      'behind_the_scenes',
      'testimonial',
      'educational',
      'offer',
    ]);
    expect(r.warnings).toEqual(['offer is 77.8% of posts: the mix is one-sided.']);
  });

  it('with a target: gaps per category, most under-represented first', () => {
    const r = contentMix(rows({ offer: 5, educational: 3, project_showcase: 2 }), {
      educational: 4,
      project_showcase: 4,
      offer: 2,
    });
    const by = Object.fromEntries(r.categories.map((l) => [l.category, l]));
    expect(by.offer).toMatchObject({ share_pct: 50, target_pct: 20, gap_pts: 30 });
    expect(by.project_showcase).toMatchObject({ share_pct: 20, target_pct: 40, gap_pts: -20 });
    expect(r.suggest_next).toEqual(['project_showcase', 'educational']);
    expect(r.warnings).toEqual(['offer is 30 points above its target share.']);
  });

  it('counts uncategorised posts and warns when too many have no category', () => {
    const r = contentMix(rows({ none: 3, tips: 1 }));
    expect(r.uncategorized).toBe(3);
    expect(r.categories.find((l) => l.category === 'tips')!.share_pct).toBe(100);
    expect(r.by_platform.facebook).toEqual({ uncategorized: 3, tips: 1 });
    expect(r.warnings).toContain(
      '3 of 4 posts have no category: pass category in create_post so the mix is measurable.',
    );
  });

  it('an empty period suggests the default categories and has no warnings', () => {
    const r = contentMix([], {});
    expect(r).toMatchObject({ total_posts: 0, uncategorized: 0, categories: [], warnings: [] });
    expect(r.suggest_next).toEqual([...DEFAULT_CATEGORIES]);
  });
});
