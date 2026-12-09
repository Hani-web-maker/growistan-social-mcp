import { DateTime } from 'luxon';
import { z } from 'zod';
import type { MetricsSnapshot } from '../adapters/types.js';
import type { Caller, Deps } from '../context.js';
import { listAccounts, many, type BrandRow } from '../db/repo.js';
import { asActor } from '../db/scope.js';
import { ToolError } from '../lib/errors.js';
import { DEFAULT_SLOTS, formatLocal, type Slot } from '../lib/time.js';
import {
  audienceOf,
  bestTimes,
  compareTotals,
  engagementOf,
  rank,
  rateOf,
  round,
  totals,
  type BestTimes,
  type RankBy,
  type Sample,
} from '../analytics/stats.js';
import { contentMix } from '../analytics/calendar.js';
import { requireBrand } from './brands.js';

/**
 * Analytics tools (#36): top_posts, best_times and weekly_report_data, computed from the
 * metrics the worker stores at 1 h / 24 h / 7 d (services/metrics.ts). The arithmetic is in
 * analytics/stats.ts. Design: docs/design/manager.md
 */

export interface RichSample extends Sample {
  remoteUrl: string | null;
  caption: string;
  category: string | null;
  window: string;
}

/** Published targets in [from, to) with their best stored reading (7d > lifetime > 24h > 1h). */
export async function loadSamples(
  deps: Deps,
  brandId: string,
  from: Date,
  to: Date,
  platform?: string,
): Promise<RichSample[]> {
  const rows = await many<{
    target_id: string;
    post_id: string;
    platform: string;
    published_at: Date;
    remote_url: string | null;
    caption: string;
    category: string | null;
    window_label: string;
    metrics: MetricsSnapshot;
  }>(
    deps.db,
    `SELECT DISTINCT ON (t.id) t.id AS target_id, t.post_id, t.platform, t.published_at,
            t.remote_url, t.content->>'caption' AS caption, p.category, s.window_label, s.metrics
       FROM post_targets t
       JOIN posts p ON p.id = t.post_id AND p.brand_id = t.brand_id
       JOIN metrics_snapshots s ON s.target_id = t.id AND s.brand_id = t.brand_id
            AND s.status = 'ok' AND s.window_label IN ('1h', '24h', '7d', 'lifetime')
      WHERE t.brand_id = $1 AND t.status = 'published'
        AND t.published_at >= $2 AND t.published_at < $3
        AND ($4::text IS NULL OR t.platform = $4)
      ORDER BY t.id, CASE s.window_label WHEN '7d' THEN 0 WHEN 'lifetime' THEN 1 WHEN '24h' THEN 2 ELSE 3 END`,
    [brandId, from, to, platform ?? null],
  );
  return rows.map((r) => ({
    targetId: r.target_id,
    postId: r.post_id,
    platform: r.platform,
    publishedAt: r.published_at,
    metrics: r.metrics,
    remoteUrl: r.remote_url,
    caption: r.caption ?? '',
    category: r.category,
    window: r.window_label,
  }));
}

function sampleView(s: RichSample, tz: string): Record<string, unknown> {
  const rate = rateOf(s.metrics);
  const { raw: _raw, ...m } = s.metrics;
  return {
    post_id: s.postId,
    platform: s.platform,
    url: s.remoteUrl,
    published_local: formatLocal(s.publishedAt, tz),
    caption: s.caption.length > 140 ? `${s.caption.slice(0, 140)}…` : s.caption,
    ...(s.category ? { category: s.category } : {}),
    metrics: m,
    engagement: engagementOf(s.metrics),
    engagement_rate: rate === null ? null : round(rate, 4),
    metrics_window: s.window,
  };
}

const days = (n: number) => n * 86_400_000;

export const TopPostsInput = z.object({
  brand: z.string(),
  days: z.number().int().min(1).max(365).default(30),
  platform: z.string().max(40).optional(),
  by: z.enum(['engagement', 'engagement_rate', 'reach', 'views', 'comments']).default('engagement'),
  limit: z.number().int().min(1).max(50).default(10),
});

export async function topPosts(
  deps: Deps,
  caller: Caller,
  input: z.infer<typeof TopPostsInput>,
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, input.brand);
    const now = deps.now();
    const samples = await loadSamples(
      deps,
      brand.id,
      new Date(now.getTime() - days(input.days)),
      now,
      input.platform,
    );
    const top = rank(samples, input.by as RankBy, input.limit) as RichSample[];
    return {
      brand: brand.slug,
      by: input.by,
      period_days: input.days,
      posts_with_metrics: samples.length,
      top: top.map((s) => sampleView(s, brand.timezone)),
      ...(samples.length === 0
        ? {
            note: 'No published posts with metrics in this period. Metrics are read 1 h, 24 h and 7 days after publishing.',
          }
        : {}),
    };
  });
}

/** Fallback times: the brand's posting slots, else the server defaults. */
function fallbackTimes(brand: BrandRow): {
  times: Array<{ hour: string; days: 'weekday' | 'weekend' }>;
  source: string;
} {
  const slots: Slot[] = brand.posting_slots.length ? brand.posting_slots : DEFAULT_SLOTS;
  const times: Array<{ hour: string; days: 'weekday' | 'weekend' }> = [];
  for (const s of slots) {
    if (s.days.some((d) => d <= 5)) times.push({ hour: s.time, days: 'weekday' });
    if (s.days.some((d) => d >= 6)) times.push({ hour: s.time, days: 'weekend' });
  }
  return {
    times,
    source: brand.posting_slots.length
      ? "Using the brand's posting slots."
      : 'Using general defaults (10:00 every day, 19:00 on weekdays) because the brand has no posting slots.',
  };
}

export const BestTimesInput = z.object({
  brand: z.string(),
  platform: z.string().max(40).optional(),
  days: z.number().int().min(14).max(365).default(90),
});

export async function bestTimesFor(
  deps: Deps,
  caller: Caller,
  input: z.infer<typeof BestTimesInput>,
): Promise<{ brand: string; timezone: string; period_days: number; platforms: BestTimes[] }> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, input.brand);
    return { brand: brand.slug, ...(await bestTimesOf(deps, brand, input.days, input.platform)) };
  });
}

/** best_times for each connected platform of a brand (already inside the brand's scope). */
export async function bestTimesOf(
  deps: Deps,
  brand: BrandRow,
  lookbackDays: number,
  platform?: string,
): Promise<{ timezone: string; period_days: number; platforms: BestTimes[] }> {
  const now = deps.now();
  const samples = await loadSamples(
    deps,
    brand.id,
    new Date(now.getTime() - days(lookbackDays)),
    now,
    platform,
  );
  const platforms = platform
    ? [platform]
    : [...new Set((await listAccounts(deps.db, brand.id)).map((a) => a.platform))].sort();
  const fb = fallbackTimes(brand);
  return {
    timezone: brand.timezone,
    period_days: lookbackDays,
    platforms: platforms.map((p) => bestTimes(p, samples, brand.timezone, fb)),
  };
}

export const WeeklyReportInput = z.object({
  brand: z.string(),
  week_start: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .describe('Monday of the week, brand-local YYYY-MM-DD. Default: the last full week.'),
});

/** Statuses that count as "did not go out" in a report. */
const FAILED = ['failed', 'missed', 'needs_review'];

export async function weeklyReportData(
  deps: Deps,
  caller: Caller,
  input: z.infer<typeof WeeklyReportInput>,
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, input.brand);
    return weeklyReportOf(deps, brand, input.week_start);
  });
}

export async function weeklyReportOf(
  deps: Deps,
  brand: BrandRow,
  weekStart?: string,
): Promise<Record<string, unknown>> {
  const tz = brand.timezone;
  const now = DateTime.fromJSDate(deps.now(), { zone: tz });
  let start: DateTime;
  if (weekStart) {
    start = DateTime.fromISO(weekStart, { zone: tz }).startOf('day');
    if (!start.isValid || start.weekday !== 1)
      throw new ToolError(
        'invalid_week_start',
        `${weekStart} is not a Monday.`,
        `Pass the Monday of the week, e.g. ${now.startOf('week').minus({ weeks: 1 }).toISODate()}.`,
      );
  } else {
    start = now.startOf('week').minus({ weeks: 1 });
  }
  const end = start.plus({ weeks: 1 });
  const prevStart = start.minus({ weeks: 1 });
  const { top: _top, ...report } = await periodReportOf(deps, brand, start, end, prevStart, 3);
  return {
    brand: brand.slug,
    timezone: tz,
    week: { start: start.toISODate(), end: end.minus({ days: 1 }).toISODate() },
    previous_week: { start: prevStart.toISODate(), end: start.minus({ days: 1 }).toISODate() },
    ...report,
    metrics_note: report.recent_readings
      ? `${report.recent_readings} of ${report.posts_measured} posts this week have only their 1 h or 24 h reading so far (the 7-day reading comes later); their numbers will grow.`
      : null,
  };
}

/**
 * The numbers shared by the weekly and monthly reports for [start, end), compared with
 * [prevStart, start): totals with change, per-platform figures, top posts, content mix and
 * posts that did not go out.
 */
export async function periodReportOf(
  deps: Deps,
  brand: BrandRow,
  start: DateTime,
  end: DateTime,
  prevStart: DateTime,
  topN: number,
) {
  const tz = brand.timezone;
  const [cur, prev] = await Promise.all([
    loadSamples(deps, brand.id, start.toJSDate(), end.toJSDate()),
    loadSamples(deps, brand.id, prevStart.toJSDate(), start.toJSDate()),
  ]);
  const outcome = await many<{
    platform: string;
    status: string;
    category: string | null;
    n: string;
  }>(
    deps.db,
    `SELECT t.platform, t.status, p.category, count(*)::text AS n
       FROM post_targets t JOIN posts p ON p.id = t.post_id AND p.brand_id = t.brand_id
      WHERE t.brand_id = $1 AND COALESCE(t.published_at, t.scheduled_at) >= $2
        AND COALESCE(t.published_at, t.scheduled_at) < $3
      GROUP BY 1, 2, 3`,
    [brand.id, start.toJSDate(), end.toJSDate()],
  );
  const platforms = [
    ...new Set([...cur, ...prev].map((s) => s.platform).concat(outcome.map((o) => o.platform))),
  ].sort();
  const byPlatform = Object.fromEntries(
    platforms.map((p) => {
      const c = totals(cur.filter((s) => s.platform === p));
      const pr = totals(prev.filter((s) => s.platform === p));
      const count = (st: string[]) =>
        outcome
          .filter((o) => o.platform === p && st.includes(o.status))
          .reduce((a, o) => a + Number(o.n), 0);
      return [
        p,
        {
          published: count(['published', 'deleted']),
          did_not_publish: count(FAILED),
          totals: compareTotals(c, pr),
        },
      ];
    }),
  );
  const mixRows = outcome
    .filter((o) => o.status === 'published' || o.status === 'deleted')
    .flatMap((o) =>
      Array.from({ length: Number(o.n) }, () => ({ category: o.category, platform: o.platform })),
    );
  const top = rank(cur, 'engagement', topN) as RichSample[];
  return {
    totals: compareTotals(totals(cur), totals(prev)),
    by_platform: byPlatform,
    top_posts: top.map((s) => sampleView(s, tz)),
    content_mix: contentMix(
      mixRows,
      brand.profile.content_mix as Record<string, number> | undefined,
    ),
    did_not_publish: outcome
      .filter((o) => FAILED.includes(o.status))
      .reduce((a, o) => a + Number(o.n), 0),
    posts_measured: cur.length,
    recent_readings: cur.filter((s) => s.window === '1h' || s.window === '24h').length,
    audience_note: cur.some((s) => audienceOf(s.metrics) === null)
      ? 'Some platforms give no reach or views for these posts; engagement_rate uses only posts that do.'
      : null,
    top,
  };
}
