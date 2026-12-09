import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';
import {
  audienceOf,
  bestTimes,
  compareTotals,
  CONFIDENCE_RULES,
  delta,
  engagementOf,
  rank,
  rateOf,
  scoreOf,
  totals,
  type Sample,
} from '../../src/analytics/stats.js';

const TZ = 'Asia/Karachi';
let n = 0;
function sample(local: string, m: Partial<Sample['metrics']>, platform = 'facebook'): Sample {
  n += 1;
  return {
    targetId: `t${n}`,
    postId: `p${n}`,
    platform,
    publishedAt: DateTime.fromISO(local, { zone: TZ }).toJSDate(),
    metrics: { raw: {}, ...m },
  };
}
const FALLBACK = {
  times: [
    { hour: '10:00', days: 'weekday' as const },
    { hour: '10:00', days: 'weekend' as const },
    { hour: '19:00', days: 'weekday' as const },
    { hour: '21:00', days: 'weekday' as const },
  ],
  source: "Using the brand's posting slots.",
};

describe('engagement arithmetic', () => {
  it('sums the interactions the platform reports', () => {
    expect(
      engagementOf({
        raw: {},
        reactions: 5,
        comments: 2,
        shares: 1,
        saves: 3,
        clicks: 4,
        reach: 100,
      }),
    ).toBe(15);
    expect(engagementOf({ raw: {} })).toBe(0);
  });
  it('uses reach, else views, as the audience; rate needs a positive audience', () => {
    expect(audienceOf({ raw: {}, reach: 50, views: 90 })).toBe(50);
    expect(audienceOf({ raw: {}, views: 90 })).toBe(90);
    expect(audienceOf({ raw: {} })).toBeNull();
    expect(rateOf({ raw: {}, reach: 200, reactions: 10 })).toBe(0.05);
    expect(rateOf({ raw: {}, reach: 0, reactions: 10 })).toBeNull();
    expect(rateOf({ raw: {}, reactions: 10 })).toBeNull();
  });
  it('totals posts and computes the rate only over posts with an audience', () => {
    const t = totals([
      sample('2026-12-01T10:00', { reach: 100, reactions: 10, comments: 2 }),
      sample('2026-12-02T10:00', { reactions: 30 }), // no reach: counted in engagement, not in rate
      sample('2026-12-03T10:00', { views: 100, shares: 3, saves: 1, clicks: 2 }),
    ]);
    expect(t).toMatchObject({
      posts: 3,
      engagement: 48,
      reach: 100,
      views: 100,
      reactions: 40,
      comments: 2,
      shares: 3,
      saves: 1,
      clicks: 2,
      engagement_rate: 0.09, // (12 + 6) / 200
    });
    expect(totals([]).engagement_rate).toBeNull();
  });
  it('week-over-week deltas, with no percentage from a zero or missing base', () => {
    expect(delta(150, 100)).toEqual({ current: 150, previous: 100, change: 50, change_pct: 50 });
    expect(delta(5, 0)).toEqual({ current: 5, previous: 0, change: 5, change_pct: null });
    expect(delta(null, 3)).toEqual({ current: null, previous: 3, change: null, change_pct: null });
    expect(delta(80, -40).change_pct).toBe(300);
    const cmp = compareTotals(totals([sample('2026-12-01T10:00', { reactions: 4 })]), totals([]));
    expect(cmp.posts).toEqual({ current: 1, previous: 0, change: 1, change_pct: null });
    expect(cmp.engagement_rate.change).toBeNull();
  });
});

describe('ranking', () => {
  const a = sample('2026-12-01T10:00', { reach: 1000, reactions: 50, views: 10, comments: 1 });
  const b = sample('2026-12-02T10:00', { reach: 100, reactions: 30, comments: 9 });
  const c = sample('2026-12-03T10:00', { reactions: 51 }); // ties with a (50 + 1): newer wins
  it('ranks by each measure, leaving out posts without it, newest first on ties', () => {
    expect(rank([a, b, c], 'engagement', 10).map((s) => s.postId)).toEqual([
      c.postId,
      a.postId,
      b.postId,
    ]);
    expect(rank([a, b, c], 'engagement_rate', 10).map((s) => s.postId)).toEqual([
      b.postId,
      a.postId,
    ]);
    expect(rank([a, b, c], 'reach', 1).map((s) => s.postId)).toEqual([a.postId]);
    expect(rank([a, b, c], 'views', 10).map((s) => s.postId)).toEqual([a.postId]);
    expect(rank([a, b, c], 'comments', 10).map((s) => s.postId)).toEqual([b.postId, a.postId]);
    expect(scoreOf(c, 'views')).toBeNull();
  });
});

describe('best times', () => {
  /** k posts at a local hour on weekdays (Mon 2026-11-02 onward), each with the given rate. */
  function at(
    hour: number,
    k: number,
    rate: number,
    platform = 'facebook',
    weekend = false,
  ): Sample[] {
    const out: Sample[] = [];
    for (let i = 0; i < k; i += 1) {
      const day = DateTime.fromISO('2026-11-02', { zone: TZ }).plus({
        weeks: i,
        days: weekend ? 5 : i % 5,
      });
      out.push(
        sample(
          day.set({ hour, minute: 15 }).toISO()!,
          { reach: 1000, reactions: Math.round(rate * 1000) },
          platform,
        ),
      );
    }
    return out;
  }

  it('falls back (confidence none) with too little history, and says why', () => {
    const r = bestTimes('facebook', at(10, 3, 0.05), TZ, FALLBACK);
    expect(r.confidence).toBe('none');
    expect(r.sample_size).toBe(3);
    expect(r.times).toEqual([
      { hour: '10:00', days: 'weekday', lift: 1, posts: 0 },
      { hour: '10:00', days: 'weekend', lift: 1, posts: 0 },
      { hour: '19:00', days: 'weekday', lift: 1, posts: 0 },
    ]);
    expect(r.fallback).toContain("brand's posting slots");
    expect(r.fallback).toContain(`need ${CONFIDENCE_RULES.low.total}`);
  });

  it('falls back when every post has zero engagement', () => {
    const zero = [...at(9, 10, 0), ...at(18, 10, 0)];
    expect(bestTimes('facebook', zero, TZ, FALLBACK).confidence).toBe('none');
  });

  it('low / medium / high confidence by sample size, best hour first with its lift', () => {
    const low = bestTimes('facebook', [...at(9, 2, 0.02), ...at(18, 3, 0.06)], TZ, FALLBACK);
    expect(low.confidence).toBe('low');
    expect(low.times[0]).toEqual({ hour: '18:00', days: 'weekday', lift: 1.36, posts: 3 });

    const medium = bestTimes('facebook', [...at(9, 8, 0.02), ...at(18, 8, 0.06)], TZ, FALLBACK);
    expect(medium.confidence).toBe('medium');
    expect(medium.times.map((t) => t.hour)).toEqual(['18:00', '09:00']);
    expect(medium.times[0]!.lift).toBe(1.5);

    const high = bestTimes(
      'facebook',
      [...at(9, 15, 0.02), ...at(13, 15, 0.04), ...at(18, 15, 0.06)],
      TZ,
      FALLBACK,
      2,
    );
    expect(high.confidence).toBe('high');
    expect(high.times.map((t) => t.hour)).toEqual(['18:00', '13:00']);
  });

  it('only counts its own platform and splits weekdays from weekends', () => {
    const r = bestTimes(
      'instagram',
      [
        ...at(9, 20, 0.5, 'facebook'),
        ...at(11, 8, 0.02, 'instagram'),
        ...at(11, 8, 0.08, 'instagram', true),
      ],
      TZ,
      FALLBACK,
    );
    expect(r.sample_size).toBe(16);
    expect(r.times[0]).toMatchObject({ hour: '11:00', days: 'weekend' });
    expect(r.times[1]).toMatchObject({ hour: '11:00', days: 'weekday' });
  });

  it('scores by engagement against the median when the platform gives no reach', () => {
    const noReach = (hour: number, k: number, reactions: number) =>
      at(hour, k, 0).map((s) => ({ ...s, metrics: { raw: {}, reactions } }));
    const r = bestTimes(
      'gbp',
      [...noReach(9, 6, 2), ...noReach(17, 6, 8)].map((s) => ({ ...s, platform: 'gbp' })),
      TZ,
      FALLBACK,
    );
    expect(r.confidence).toBe('low');
    expect(r.times[0]!.hour).toBe('17:00');
  });
});
