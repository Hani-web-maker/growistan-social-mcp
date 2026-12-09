import { DateTime } from 'luxon';
import type { MetricsSnapshot } from '../adapters/types.js';

/**
 * Analytics arithmetic (#36): pure functions over stored metric readings, so every number in a
 * report can be unit-tested. The services in services/analytics.ts load the readings.
 * Design: docs/design/manager.md
 */

/** One published target with its best stored reading (7 d, else 24 h, else 1 h). */
export interface Sample {
  targetId: string;
  postId: string;
  platform: string;
  publishedAt: Date;
  metrics: MetricsSnapshot;
}

const ENGAGEMENT_FIELDS = ['reactions', 'comments', 'shares', 'saves', 'clicks'] as const;

/** Interactions: reactions + comments + shares + saves + clicks (the ones the platform gives). */
export function engagementOf(m: MetricsSnapshot): number {
  return ENGAGEMENT_FIELDS.reduce((sum, k) => sum + (m[k] ?? 0), 0);
}

/** People reached, or views when the platform gives no reach. Null when it gives neither. */
export function audienceOf(m: MetricsSnapshot): number | null {
  const v = m.reach ?? m.views;
  return typeof v === 'number' ? v : null;
}

/** Engagement per person reached (0..n), or null without an audience figure. */
export function rateOf(m: MetricsSnapshot): number | null {
  const a = audienceOf(m);
  return a && a > 0 ? engagementOf(m) / a : null;
}

export interface Totals {
  posts: number;
  engagement: number;
  reach: number;
  views: number;
  reactions: number;
  comments: number;
  shares: number;
  saves: number;
  clicks: number;
  /** Engagement / reach over posts that report reach (or views); null if none do. */
  engagement_rate: number | null;
}

export function totals(samples: readonly Sample[]): Totals {
  const t: Totals = {
    posts: samples.length,
    engagement: 0,
    reach: 0,
    views: 0,
    reactions: 0,
    comments: 0,
    shares: 0,
    saves: 0,
    clicks: 0,
    engagement_rate: null,
  };
  let rated = 0;
  let ratedEngagement = 0;
  for (const s of samples) {
    const m = s.metrics;
    t.engagement += engagementOf(m);
    t.reach += m.reach ?? 0;
    t.views += m.views ?? 0;
    for (const k of ENGAGEMENT_FIELDS) t[k] += m[k] ?? 0;
    const a = audienceOf(m);
    if (a && a > 0) {
      rated += a;
      ratedEngagement += engagementOf(m);
    }
  }
  t.engagement_rate = rated > 0 ? round(ratedEngagement / rated, 4) : null;
  return t;
}

export interface Delta {
  current: number | null;
  previous: number | null;
  change: number | null;
  /** Percent change; null when the previous value is 0 or missing (no meaningful base). */
  change_pct: number | null;
}

export function delta(current: number | null, previous: number | null): Delta {
  const change = current !== null && previous !== null ? round(current - previous, 4) : null;
  const pct =
    current !== null && previous !== null && previous !== 0
      ? round(((current - previous) / Math.abs(previous)) * 100, 1)
      : null;
  return { current, previous, change, change_pct: pct };
}

/** Week-over-week deltas for every field of two totals. */
export function compareTotals(cur: Totals, prev: Totals): Record<keyof Totals, Delta> {
  const keys = Object.keys(cur) as Array<keyof Totals>;
  return Object.fromEntries(keys.map((k) => [k, delta(cur[k], prev[k])])) as Record<
    keyof Totals,
    Delta
  >;
}

export type RankBy = 'engagement' | 'engagement_rate' | 'reach' | 'views' | 'comments';

/** Value a sample is ranked by; null = cannot be ranked by this measure. */
export function scoreOf(s: Sample, by: RankBy): number | null {
  switch (by) {
    case 'engagement':
      return engagementOf(s.metrics);
    case 'engagement_rate':
      return rateOf(s.metrics);
    case 'reach':
      return s.metrics.reach ?? null;
    case 'views':
      return s.metrics.views ?? null;
    case 'comments':
      return s.metrics.comments ?? null;
  }
}

/** Highest first; samples without the measure are left out; ties go to the newer post. */
export function rank(samples: readonly Sample[], by: RankBy, limit: number): Sample[] {
  return samples
    .map((s) => ({ s, v: scoreOf(s, by) }))
    .filter((x): x is { s: Sample; v: number } => x.v !== null)
    .sort((a, b) => b.v - a.v || b.s.publishedAt.getTime() - a.s.publishedAt.getTime())
    .slice(0, limit)
    .map((x) => x.s);
}

// ---------------- best times ----------------

export type Confidence = 'high' | 'medium' | 'low' | 'none';

export interface TimeSuggestion {
  /** Brand-local "HH:00". */
  hour: string;
  /** 'weekday' (Mon–Fri) or 'weekend'. */
  days: 'weekday' | 'weekend';
  /** Average performance in this hour relative to the platform's average (1.0 = average). */
  lift: number;
  posts: number;
}

export interface BestTimes {
  platform: string;
  confidence: Confidence;
  /** Posts with metrics the answer is based on. */
  sample_size: number;
  times: TimeSuggestion[];
  /** Present when confidence is 'none': where the times came from and why. */
  fallback?: string;
}

/** Sample sizes behind each confidence level (posts with metrics; posts in each chosen hour). */
export const CONFIDENCE_RULES = {
  high: { total: 40, perHour: 5 },
  medium: { total: 15, perHour: 3 },
  low: { total: 5, perHour: 2 },
} as const;

/**
 * Best hours to post on one platform, from this brand's own history. Each post is scored by its
 * engagement rate (engagement per person reached) or, when the platform gives no reach, by its
 * engagement against the platform median; hours are compared by their average score. Below
 * CONFIDENCE_RULES.low there is no answer from history and `fallback` times are returned.
 */
export function bestTimes(
  platform: string,
  samples: readonly Sample[],
  tz: string,
  fallback: { times: Array<{ hour: string; days: 'weekday' | 'weekend' }>; source: string },
  limit = 3,
): BestTimes {
  const mine = samples.filter((s) => s.platform === platform);
  const scores = score(mine);
  const bins = new Map<
    string,
    { hour: number; days: 'weekday' | 'weekend'; sum: number; n: number }
  >();
  let total = 0;
  for (const [i, s] of mine.entries()) {
    const v = scores[i]!;
    total += v;
    const local = DateTime.fromJSDate(s.publishedAt, { zone: tz });
    const days = local.weekday >= 6 ? 'weekend' : 'weekday';
    const key = `${days}|${local.hour}`;
    const b = bins.get(key) ?? { hour: local.hour, days, sum: 0, n: 0 };
    b.sum += v;
    b.n += 1;
    bins.set(key, b);
  }
  const mean = mine.length ? total / mine.length : 0;
  const level = (['high', 'medium', 'low'] as const).find(
    (l) =>
      mine.length >= CONFIDENCE_RULES[l].total &&
      [...bins.values()].some((b) => b.n >= CONFIDENCE_RULES[l].perHour),
  );
  if (!level || mean === 0) {
    return {
      platform,
      confidence: 'none',
      sample_size: mine.length,
      times: fallback.times.slice(0, limit).map((t) => ({ ...t, lift: 1, posts: 0 })),
      fallback: `${fallback.source} Not enough history yet: ${mine.length} ${platform} posts with metrics (need ${CONFIDENCE_RULES.low.total}, with ${CONFIDENCE_RULES.low.perHour} in one hour).`,
    };
  }
  const times = [...bins.values()]
    .filter((b) => b.n >= CONFIDENCE_RULES[level].perHour)
    .map((b) => ({
      hour: `${String(b.hour).padStart(2, '0')}:00`,
      days: b.days,
      lift: round(b.sum / b.n / mean, 2),
      posts: b.n,
    }))
    .sort((a, b) => b.lift - a.lift || b.posts - a.posts)
    .slice(0, limit);
  return { platform, confidence: level, sample_size: mine.length, times };
}

/** Per-sample score: engagement rate where every sample has one, else engagement / median. */
function score(samples: readonly Sample[]): number[] {
  const rates = samples.map((s) => rateOf(s.metrics));
  if (rates.every((r) => r !== null)) return rates as number[];
  const eng = samples.map((s) => engagementOf(s.metrics));
  const sorted = [...eng].sort((a, b) => a - b);
  const median = sorted.length ? sorted[Math.floor(sorted.length / 2)]! : 0;
  return eng.map((e) => (median > 0 ? e / median : e));
}

export function round(n: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}
