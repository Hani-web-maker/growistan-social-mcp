import { DateTime } from 'luxon';
import sharp from 'sharp';
import { z } from 'zod';
import type { Caller, Deps } from '../context.js';
import { audit, many, one, type BrandRow } from '../db/repo.js';
import { asActor } from '../db/scope.js';
import { hmacHex, randomToken, safeEqual } from '../lib/crypto.js';
import { ToolError } from '../lib/errors.js';
import { formatLocal } from '../lib/time.js';
import { monthlyReportHtml, type ReportView } from '../reports/monthly-html.js';
import { renderPdf } from '../studio/graphics.js';
import { bestTimesOf, periodReportOf } from './analytics.js';
import { requireBrand } from './brands.js';

/**
 * Monthly reports (issue #42): monthly_report_data (numbers) and make_monthly_report (a PDF
 * in private storage behind a signed, expiring link). Design: docs/design/agency.md
 */

export const REPORT_LINK_DAYS = 30;
const PLANNED = ['scheduled', 'pending_approval', 'retry_wait'];

export const MonthlyReportInput = z.object({
  brand: z.string(),
  month: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
    .optional()
    .describe('YYYY-MM in the brand time zone. Default: the last full month.'),
});

function monthOf(deps: Deps, brand: BrandRow, month?: string): DateTime {
  const now = DateTime.fromJSDate(deps.now(), { zone: brand.timezone });
  if (!month) return now.startOf('month').minus({ months: 1 });
  const start = DateTime.fromFormat(month, 'yyyy-MM', { zone: brand.timezone }).startOf('month');
  if (start > now.startOf('month'))
    throw new ToolError(
      'invalid_month',
      `${month} has not started yet.`,
      `Pass this month or an earlier one, e.g. ${now.minus({ months: 1 }).toFormat('yyyy-MM')}.`,
    );
  return start;
}

export async function monthlyReportOf(deps: Deps, brand: BrandRow, month?: string) {
  const start = monthOf(deps, brand, month);
  const end = start.plus({ months: 1 });
  const prevStart = start.minus({ months: 1 });
  const { top, ...report } = await periodReportOf(deps, brand, start, end, prevStart, 5);
  const nextEnd = end.plus({ months: 1 });
  const scheduled = await many<{ platform: string; category: string | null; n: string }>(
    deps.db,
    `SELECT t.platform, p.category, count(*)::text AS n
       FROM post_targets t JOIN posts p ON p.id = t.post_id AND p.brand_id = t.brand_id
      WHERE t.brand_id = $1 AND t.status = ANY($2::text[])
        AND t.scheduled_at >= $3 AND t.scheduled_at < $4
      GROUP BY 1, 2 ORDER BY 1, 2`,
    [brand.id, PLANNED, end.toJSDate(), nextEnd.toJSDate()],
  );
  const best = await bestTimesOf(deps, brand, 90);
  const isComplete = end <= DateTime.fromJSDate(deps.now(), { zone: brand.timezone });
  return {
    data: {
      brand: brand.slug,
      timezone: brand.timezone,
      month: start.toFormat('yyyy-MM'),
      complete: isComplete,
      period: { start: start.toISODate(), end: end.minus({ days: 1 }).toISODate() },
      previous_month: prevStart.toFormat('yyyy-MM'),
      ...report,
      next_month: {
        month: end.toFormat('yyyy-MM'),
        scheduled_by_platform: Object.entries(
          scheduled.reduce<Record<string, number>>(
            (acc, r) => ({ ...acc, [r.platform]: (acc[r.platform] ?? 0) + Number(r.n) }),
            {},
          ),
        ).map(([platform, posts]) => ({ platform, posts })),
        scheduled_by_category: scheduled.reduce<Record<string, number>>(
          (acc, r) => ({
            ...acc,
            [r.category ?? 'uncategorized']:
              (acc[r.category ?? 'uncategorized'] ?? 0) + Number(r.n),
          }),
          {},
        ),
        focus_categories: report.content_mix.suggest_next,
        best_times: best.platforms,
      },
      metrics_note: report.recent_readings
        ? `${report.recent_readings} of ${report.posts_measured} posts have only an early reading; final numbers come with the 7-day reading.`
        : null,
      ...(isComplete ? {} : { partial_note: 'This month is not over yet; numbers are so far.' }),
    },
    top,
  };
}

export async function monthlyReportData(
  deps: Deps,
  caller: Caller,
  input: z.infer<typeof MonthlyReportInput>,
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, input.brand);
    return (await monthlyReportOf(deps, brand, input.month)).data;
  });
}

/** A small square JPEG of a post's first image, inline; null for videos or unreadable files. */
async function thumbOf(deps: Deps, postId: string): Promise<string | null> {
  const m = await one<{ kind: string; storage_key: string }>(
    deps.db,
    `SELECT m.kind, m.storage_key FROM posts p JOIN media m ON m.id = p.media_ids[1] AND m.brand_id = p.brand_id
      WHERE p.id = $1`,
    [postId],
  );
  if (!m || m.kind !== 'image') return null;
  try {
    const buf = await sharp(await deps.storage.getPrivate(m.storage_key), {
      limitInputPixels: 50_000_000,
    })
      .rotate()
      .resize(300, 300, { fit: 'cover' })
      .jpeg({ quality: 72 })
      .toBuffer();
    return `data:image/jpeg;base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

async function logoOf(deps: Deps, brandId: string): Promise<string | null> {
  const a = await one<{ storage_key: string }>(
    deps.db,
    "SELECT storage_key FROM brand_assets WHERE brand_id = $1 AND kind = 'logo' AND retired_at IS NULL ORDER BY created_at DESC LIMIT 1",
    [brandId],
  );
  if (!a) return null;
  try {
    const buf = await sharp(await deps.storage.getPrivate(a.storage_key), {
      limitInputPixels: 50_000_000,
    })
      .resize(600, 240, { fit: 'inside' })
      .png()
      .toBuffer();
    return `data:image/png;base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

/** Signed, expiring link to a stored report: no sign-in needed, so it can go to the client. */
export function reportToken(deps: Pick<Deps, 'cfg'>, key: string, expires: Date): string {
  const body = Buffer.from(JSON.stringify({ k: key, e: expires.getTime() })).toString('base64url');
  return `${body}.${hmacHex(deps.cfg.SESSION_SECRET, `report:${body}`)}`;
}

export function readReportToken(
  deps: Pick<Deps, 'cfg' | 'now'>,
  token: string,
): { key: string } | { error: 'invalid' | 'expired' } {
  const [body, sig, extra] = token.split('.');
  if (!body || !sig || extra !== undefined || !/^[A-Za-z0-9_-]{10,600}$/.test(body))
    return { error: 'invalid' };
  if (!safeEqual(sig, hmacHex(deps.cfg.SESSION_SECRET, `report:${body}`)))
    return { error: 'invalid' };
  let parsed: { k?: unknown; e?: unknown };
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as typeof parsed;
  } catch {
    return { error: 'invalid' };
  }
  if (typeof parsed.k !== 'string' || !/^reports\/[0-9a-f-]{36}\/[\w.-]+\.pdf$/.test(parsed.k))
    return { error: 'invalid' };
  if (typeof parsed.e !== 'number' || parsed.e < deps.now().getTime()) return { error: 'expired' };
  return { key: parsed.k };
}

export async function makeMonthlyReport(
  deps: Deps,
  caller: Caller,
  input: z.infer<typeof MonthlyReportInput>,
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, input.brand);
    const { data, top } = await monthlyReportOf(deps, brand, input.month);
    const t = data.totals;
    const thumbs = await Promise.all(top.map((s) => thumbOf(deps, s.postId)));
    const view: ReportView = {
      brandName: brand.name,
      monthLabel: DateTime.fromFormat(data.month, 'yyyy-MM').toFormat('LLLL yyyy'),
      timezone: brand.timezone,
      color: String(
        (brand.brand_kit.colors as { primary?: string } | undefined)?.primary ?? '#1f4e79',
      ),
      logo: await logoOf(deps, brand.id),
      kpis: [
        { label: 'People reached', delta: t.reach },
        { label: 'Views', delta: t.views },
        { label: 'Interactions', delta: t.engagement },
        { label: 'Engagement rate', delta: t.engagement_rate, percent: true },
        { label: 'Posts measured', delta: t.posts },
        { label: 'Comments', delta: t.comments },
      ],
      top: top.map((s, i) => ({
        platform: s.platform,
        caption: s.caption.length > 220 ? `${s.caption.slice(0, 220)}…` : s.caption,
        published: formatLocal(s.publishedAt, brand.timezone),
        engagement: Number((data.top_posts[i] as { engagement: number }).engagement),
        rate: (data.top_posts[i] as { engagement_rate: number | null }).engagement_rate,
        url: s.remoteUrl,
        thumb: thumbs[i] ?? null,
      })),
      platforms: Object.entries(data.by_platform).map(([platform, v]) => ({
        platform,
        published: v.published,
        failed: v.did_not_publish,
        reach: v.totals.reach.current,
        engagement: v.totals.engagement.current,
        change_pct: v.totals.engagement.change_pct,
      })),
      plan: {
        scheduled: data.next_month.scheduled_by_platform,
        focus: data.next_month.focus_categories,
        bestTimes: data.next_month.best_times
          .filter((b) => b.times.length)
          .map((b) => ({
            platform: b.platform,
            hours: b.times.map((x) => `${x.hour} ${x.days}`).join(', '),
            confidence: b.confidence,
          })),
      },
      notes: [data.metrics_note, data.audience_note, data.partial_note].filter(
        (n): n is string => typeof n === 'string',
      ),
      generatedAt: formatLocal(deps.now(), brand.timezone),
    };
    const pdf = await renderPdf(monthlyReportHtml(view), {
      ...(deps.cfg.GRAPHICS_CHROMIUM_PATH
        ? { executablePath: deps.cfg.GRAPHICS_CHROMIUM_PATH }
        : {}),
      sandbox: deps.cfg.GRAPHICS_SANDBOX,
      timeoutMs: Math.max(deps.cfg.GRAPHICS_TIMEOUT_MS, 30_000),
      concurrency: deps.cfg.GRAPHICS_CONCURRENCY,
    });
    const key = `reports/${brand.id}/${data.month}-${randomToken().slice(0, 16)}.pdf`;
    await deps.storage.putPrivate(key, pdf, 'application/pdf');
    const expires = new Date(deps.now().getTime() + REPORT_LINK_DAYS * 86_400_000);
    await audit(deps.db, {
      brandId: brand.id,
      actor: caller.actor,
      action: 'report.monthly',
      target: key,
      result: 'ok',
      detail: { month: data.month, bytes: pdf.length },
    });
    return {
      month: data.month,
      url: `${deps.cfg.PUBLIC_BASE_URL}/reports/${reportToken(deps, key, expires)}`,
      expires_at: expires.toISOString(),
      bytes: pdf.length,
      totals: data.totals,
      message: `PDF ready. The link works for ${REPORT_LINK_DAYS} days without sign-in, so share it only with the client.`,
    };
  });
}
