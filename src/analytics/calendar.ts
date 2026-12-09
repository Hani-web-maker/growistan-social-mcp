import { DateTime } from 'luxon';
import { capFor } from '../policy/engine.js';
import type { Policy } from '../policy/schema.js';

/**
 * Content calendar planning (#39), pure: suggest_slots and content_mix_report do the I/O in
 * services/calendar.ts and the decisions here. Design: docs/design/manager.md
 */

export interface Candidate {
  /** Brand-local wall-clock time "HH:mm". */
  time: string;
  /** ISO weekdays it applies to (1 = Monday … 7 = Sunday). */
  days: number[];
  /** Higher is better (best_times lift; posting slots 1). */
  weight: number;
  reason: string;
}

export interface Planned {
  platform: string;
  scheduledAt: Date;
}

export interface SlotRequest {
  tz: string;
  now: Date;
  /** First brand-local day to consider (inclusive). */
  from: DateTime;
  days: number;
  count: number;
  platforms: string[];
  policy: Policy;
  existing: readonly Planned[];
  candidates: readonly Candidate[];
}

export interface SuggestedSlot {
  at: Date;
  local: string;
  reason: string;
}

export interface SlotPlan {
  slots: SuggestedSlot[];
  /** Days with no slot left, with the reason (cap reached, everything too close, past). */
  full_days: Array<{ date: string; reason: string }>;
}

/** Earliest a suggestion may be: the same lead time `next_slot` uses. */
const LEAD_MS = 10 * 60_000;

/**
 * Free times for one post going to every platform in `platforms`: in the future, under each
 * platform's daily cap, and at least min_minutes_between_posts from every planned post on the
 * same platform (and from each other). Spreads across days first: one slot per day in the best
 * candidate time, then a second round, and so on, until `count` are found.
 */
export function suggestSlots(r: SlotRequest): SlotPlan {
  const gap = Math.max(r.policy.min_minutes_between_posts, 1) * 60_000;
  const planned: Planned[] = [...r.existing];
  const perDay = new Map<string, Array<{ at: DateTime; c: Candidate }>>();
  const days: string[] = [];
  for (let i = 0; i < r.days; i += 1) {
    const d = r.from.plus({ days: i });
    const date = d.toISODate()!;
    days.push(date);
    const options = r.candidates
      .filter((c) => c.days.includes(d.weekday))
      .map((c) => {
        const [h, m] = c.time.split(':').map(Number) as [number, number];
        return { at: d.set({ hour: h, minute: m, second: 0, millisecond: 0 }), c };
      })
      // A DST gap moves 02:30 to 03:30; keep the wall-clock time the brand asked for only.
      .filter((o) => o.at.toFormat('HH:mm') === o.c.time)
      .sort((a, b) => b.c.weight - a.c.weight || a.at.toMillis() - b.at.toMillis());
    perDay.set(date, options);
  }

  const slots: SuggestedSlot[] = [];
  const why = new Map<string, string>();
  const ok = (at: Date): string | null => {
    if (at.getTime() < r.now.getTime() + LEAD_MS) return 'in the past';
    const day = DateTime.fromJSDate(at, { zone: r.tz }).toISODate();
    for (const p of r.platforms) {
      const cap = capFor(r.policy, p);
      const sameDay = planned.filter(
        (e) =>
          e.platform === p &&
          DateTime.fromJSDate(e.scheduledAt, { zone: r.tz }).toISODate() === day,
      ).length;
      if (cap !== undefined && sameDay >= cap) return `${p} daily cap (${cap}) reached`;
      if (
        planned.some(
          (e) => e.platform === p && Math.abs(e.scheduledAt.getTime() - at.getTime()) < gap,
        )
      )
        return `too close to another ${p} post`;
    }
    return null;
  };

  let progress = true;
  while (slots.length < r.count && progress) {
    progress = false;
    for (const date of days) {
      if (slots.length >= r.count) break;
      const options = perDay.get(date)!;
      for (let i = 0; i < options.length; i += 1) {
        const o = options[i]!;
        const at = o.at.toJSDate();
        const blocked = ok(at);
        if (blocked) {
          why.set(date, blocked);
          continue;
        }
        options.splice(i, 1);
        for (const p of r.platforms) planned.push({ platform: p, scheduledAt: at });
        slots.push({ at, local: o.at.toFormat('yyyy-LL-dd HH:mm'), reason: o.c.reason });
        progress = true;
        break;
      }
    }
  }
  slots.sort((a, b) => a.at.getTime() - b.at.getTime());
  const used = new Set(slots.map((s) => s.local.slice(0, 10)));
  return {
    slots,
    full_days: days
      .filter((d) => !used.has(d) && why.has(d))
      .map((date) => ({ date, reason: why.get(date)! })),
  };
}

// ---------------- content mix ----------------

export interface MixRow {
  category: string | null;
  platform: string;
}

export interface MixLine {
  category: string;
  posts: number;
  share_pct: number;
  target_pct?: number;
  /** Positive: more than the target; negative: fewer. Percentage points. */
  gap_pts?: number;
}

export interface MixReport {
  total_posts: number;
  uncategorized: number;
  categories: MixLine[];
  by_platform: Record<string, Record<string, number>>;
  /** Categories to post next, most under-represented first. */
  suggest_next: string[];
  warnings: string[];
}

/** Categories proposed when the brand set no target mix. */
export const DEFAULT_CATEGORIES = [
  'educational',
  'project_showcase',
  'behind_the_scenes',
  'testimonial',
  'offer',
] as const;

/** Above this share one category dominates, when there is no target to compare with. */
const DOMINANT_PCT = 50;

export function contentMix(rows: readonly MixRow[], target?: Record<string, number>): MixReport {
  const counts = new Map<string, number>();
  const byPlatform: Record<string, Record<string, number>> = {};
  let uncategorized = 0;
  for (const r of rows) {
    const c = r.category ?? 'uncategorized';
    if (!r.category) uncategorized += 1;
    else counts.set(c, (counts.get(c) ?? 0) + 1);
    byPlatform[r.platform] ??= {};
    byPlatform[r.platform]![c] = (byPlatform[r.platform]![c] ?? 0) + 1;
  }
  const categorized = rows.length - uncategorized;
  const weights = target && Object.keys(target).length ? target : null;
  const weightSum = weights ? Object.values(weights).reduce((a, b) => a + b, 0) : 0;
  const names = new Set([...counts.keys(), ...(weights ? Object.keys(weights) : [])]);
  const pct = (n: number) => (categorized ? Math.round((n / categorized) * 1000) / 10 : 0);
  const lines: MixLine[] = [...names].map((category) => {
    const posts = counts.get(category) ?? 0;
    const line: MixLine = { category, posts, share_pct: pct(posts) };
    if (weights) {
      const t = Math.round(((weights[category] ?? 0) / weightSum) * 1000) / 10;
      line.target_pct = t;
      line.gap_pts = Math.round((line.share_pct - t) * 10) / 10;
    }
    return line;
  });
  lines.sort((a, b) => b.posts - a.posts || a.category.localeCompare(b.category));

  const warnings: string[] = [];
  let suggest: string[];
  if (weights) {
    suggest = lines
      .filter((l) => (l.target_pct ?? 0) > 0 && (l.gap_pts ?? 0) < 0)
      .sort((a, b) => (a.gap_pts ?? 0) - (b.gap_pts ?? 0))
      .map((l) => l.category);
    for (const l of lines)
      if ((l.gap_pts ?? 0) >= 15)
        warnings.push(`${l.category} is ${l.gap_pts} points above its target share.`);
  } else {
    const unused = DEFAULT_CATEGORIES.filter((c) => !counts.has(c));
    const least = lines
      .filter((l) => l.posts > 0)
      .reverse()
      .map((l) => l.category);
    suggest = [...unused, ...least.filter((c) => !unused.includes(c as never))];
    for (const l of lines)
      if (l.share_pct > DOMINANT_PCT && categorized >= 4)
        warnings.push(`${l.category} is ${l.share_pct}% of posts: the mix is one-sided.`);
  }
  if (rows.length && uncategorized / rows.length > 0.3)
    warnings.push(
      `${uncategorized} of ${rows.length} posts have no category: pass category in create_post so the mix is measurable.`,
    );
  return {
    total_posts: rows.length,
    uncategorized,
    categories: lines,
    by_platform: byPlatform,
    suggest_next: suggest.slice(0, 5),
    warnings,
  };
}
