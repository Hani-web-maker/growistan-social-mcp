import { DateTime } from 'luxon';
import { z } from 'zod';
import type { Caller, Deps } from '../context.js';
import { listAccounts, many } from '../db/repo.js';
import { asActor } from '../db/scope.js';
import { ToolError } from '../lib/errors.js';
import { DEFAULT_SLOTS, formatLocal, type Slot } from '../lib/time.js';
import { contentMix, suggestSlots, type Candidate } from '../analytics/calendar.js';
import { bestTimesOf } from './analytics.js';
import { policyOf, requireBrand } from './brands.js';
import { LIVE_STATUSES } from './posts.js';

/**
 * Calendar tools (#39): suggest_slots and content_mix_report. Planning logic is pure, in
 * analytics/calendar.ts. Design: docs/design/manager.md
 */

export const SuggestSlotsInput = z.object({
  brand: z.string(),
  platforms: z
    .array(z.string().min(1).max(40))
    .min(1)
    .max(20)
    .optional()
    .describe('Platforms the posts will go to. Default: every connected platform.'),
  count: z.number().int().min(1).max(50).default(7),
  from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .describe('First brand-local day, YYYY-MM-DD. Default: today.'),
  days: z.number().int().min(1).max(62).default(7),
});

const WEEKDAYS = [1, 2, 3, 4, 5];
const WEEKEND = [6, 7];

export async function suggestSlotsFor(
  deps: Deps,
  caller: Caller,
  input: z.infer<typeof SuggestSlotsInput>,
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, input.brand);
    const tz = brand.timezone;
    const now = deps.now();
    const from = input.from
      ? DateTime.fromISO(input.from, { zone: tz }).startOf('day')
      : DateTime.fromJSDate(now, { zone: tz }).startOf('day');
    if (!from.isValid)
      throw new ToolError('invalid_date', `${input.from} is not a date.`, 'Use YYYY-MM-DD.');
    const accounts = (await listAccounts(deps.db, brand.id)).filter((a) => a.status === 'active');
    const platforms = input.platforms ?? [...new Set(accounts.map((a) => a.platform))].sort();
    if (!platforms.length)
      throw new ToolError(
        'no_accounts',
        'This brand has no connected accounts, so there is nothing to plan for.',
        'Connect accounts with get_connect_link, or pass platforms.',
      );

    // Candidates: the brand's posting slots (or defaults), lifted where history shows a better
    // hour, plus the best hours from history itself when confidence is at least medium.
    const best = await bestTimesOf(deps, brand, 90);
    const relevant = best.platforms.filter((b) => platforms.includes(b.platform));
    const lift = (time: string, days: number[]): { w: number; why: string | null } => {
      const hour = `${time.slice(0, 2)}:00`;
      const hits = relevant.flatMap((b) =>
        b.confidence === 'none'
          ? []
          : b.times.filter(
              (t) =>
                t.hour === hour &&
                (t.days === 'weekend' ? WEEKEND : WEEKDAYS).some((d) => days.includes(d)),
            ),
      );
      if (!hits.length) return { w: 1, why: null };
      const top = Math.max(...hits.map((h) => h.lift));
      return { w: top, why: `history: ${top}× average engagement at ${hour}` };
    };
    const slots: Slot[] = brand.posting_slots.length ? brand.posting_slots : DEFAULT_SLOTS;
    const candidates: Candidate[] = slots.map((s) => {
      const l = lift(s.time, s.days);
      return {
        time: s.time,
        days: s.days,
        weight: l.w,
        reason:
          l.why ?? (brand.posting_slots.length ? 'brand posting slot' : 'default posting time'),
      };
    });
    for (const b of relevant) {
      if (b.confidence !== 'high' && b.confidence !== 'medium') continue;
      for (const t of b.times) {
        const days = t.days === 'weekend' ? WEEKEND : WEEKDAYS;
        if (candidates.some((c) => c.time === t.hour && days.every((d) => c.days.includes(d))))
          continue;
        candidates.push({
          time: t.hour,
          days,
          weight: t.lift,
          reason: `history (${b.platform}, ${b.confidence} confidence): ${t.lift}× average engagement`,
        });
      }
    }

    const end = from.plus({ days: input.days });
    const existing = await many<{ platform: string; scheduled_at: Date }>(
      deps.db,
      `SELECT platform, scheduled_at FROM post_targets
        WHERE brand_id = $1 AND status = ANY($2::text[]) AND scheduled_at >= $3 AND scheduled_at < $4`,
      [
        brand.id,
        LIVE_STATUSES,
        from.minus({ days: 1 }).toJSDate(),
        end.plus({ days: 1 }).toJSDate(),
      ],
    );
    const plan = suggestSlots({
      tz,
      now,
      from,
      days: input.days,
      count: input.count,
      platforms,
      policy: policyOf(brand),
      existing: existing.map((e) => ({ platform: e.platform, scheduledAt: e.scheduled_at })),
      candidates,
    });
    const mix = await mixFor(deps, brand.id, now, 30, brand.profile.content_mix);
    const order = mix.suggest_next.length ? mix.suggest_next : ['educational'];
    return {
      brand: brand.slug,
      timezone: tz,
      platforms,
      slots: plan.slots.map((s, i) => ({
        local: s.local,
        when: { type: 'at', local: s.local.replace(' ', 'T') },
        at: s.at.toISOString(),
        scheduled_local: formatLocal(s.at, tz),
        reason: s.reason,
        suggested_category: order[i % order.length],
      })),
      ...(plan.slots.length < input.count
        ? {
            note: `Only ${plan.slots.length} of ${input.count} free slots in these ${input.days} days under the brand's caps and spacing. Widen days or relax max_posts_per_day.`,
          }
        : {}),
      full_days: plan.full_days,
      best_times_confidence: Object.fromEntries(relevant.map((b) => [b.platform, b.confidence])),
    };
  });
}

async function mixFor(
  deps: Deps,
  brandId: string,
  now: Date,
  days: number,
  target: unknown,
  platform?: string,
) {
  const rows = await many<{ category: string | null; platform: string }>(
    deps.db,
    `SELECT p.category, t.platform
       FROM post_targets t JOIN posts p ON p.id = t.post_id AND p.brand_id = t.brand_id
      WHERE t.brand_id = $1 AND t.status = ANY($2::text[])
        AND COALESCE(t.published_at, t.scheduled_at) >= $3
        AND COALESCE(t.published_at, t.scheduled_at) < $4
        AND ($5::text IS NULL OR t.platform = $5)`,
    [
      brandId,
      [...LIVE_STATUSES, 'deleted'],
      new Date(now.getTime() - days * 86_400_000),
      new Date(now.getTime() + 14 * 86_400_000),
      platform ?? null,
    ],
  );
  return contentMix(rows, target as Record<string, number> | undefined);
}

export const ContentMixInput = z.object({
  brand: z.string(),
  days: z.number().int().min(1).max(365).default(30),
  platform: z.string().max(40).optional(),
});

export async function contentMixReport(
  deps: Deps,
  caller: Caller,
  input: z.infer<typeof ContentMixInput>,
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, input.brand);
    const target = brand.profile.content_mix;
    const report = await mixFor(deps, brand.id, deps.now(), input.days, target, input.platform);
    return {
      brand: brand.slug,
      period: `last ${input.days} days plus posts scheduled in the next 14 days`,
      counted: 'one per platform post (a post to 3 platforms counts 3 times)',
      target_mix: target ?? null,
      ...report,
      ...(target
        ? {}
        : {
            hint: 'Set profile.content_mix with upsert_brand (e.g. {"educational": 3, "project_showcase": 3, "offer": 1}) to compare against a target.',
          }),
    };
  });
}
