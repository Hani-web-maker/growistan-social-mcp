/**
 * Milestone D: analytics (#36) and the content calendar (#39), end to end through the MCP
 * client on real Postgres: top_posts, best_times, weekly_report_data, suggest_slots,
 * content_mix_report, post categories, perceptual-hash duplicates, and both backfill jobs.
 */
import { DateTime } from 'luxon';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { backfillMetrics } from '../../src/services/metrics.js';
import { backfillPhashes } from '../../src/worker/maintenance.js';
import { claude, human, makeDeps, seedAccount, type TestDeps } from '../helpers.js';
import { at, connectAs, type TestClient } from '../mcp-client.js';

const TZ = 'Asia/Karachi';
const NOW = DateTime.fromISO('2026-12-09T09:00', { zone: TZ }); // Wednesday
let deps: TestDeps;
let mcp: TestClient;
let owner: TestClient;
let brandId: string;
let accountId: string;
let seq = 0;

/** Insert a published post with a stored metrics reading, directly (as the worker would). */
async function seedPublished(
  local: string,
  metrics: Record<string, number> | null,
  p: { category?: string | null; status?: string; window?: string; platform?: string } = {},
): Promise<string> {
  seq += 1;
  const when = DateTime.fromISO(local, { zone: TZ }).toJSDate();
  const post = await deps.owner.query<{ id: string }>(
    `INSERT INTO posts (brand_id, status, caption, when_spec, scheduled_at, created_by, category)
     VALUES ($1, $2, $3, '{"type":"at"}', $4, 'test', $5) RETURNING id`,
    [brandId, p.status ?? 'published', `Seeded post ${seq}`, when, p.category ?? null],
  );
  const status = p.status ?? 'published';
  const t = await deps.owner.query<{ id: string }>(
    `INSERT INTO post_targets (post_id, brand_id, account_id, platform, status, content, scheduled_at, published_at, remote_id, remote_url)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
    [
      post.rows[0]!.id,
      brandId,
      accountId,
      p.platform ?? 'mock',
      status,
      JSON.stringify({ caption: `Seeded post ${seq}`, media_ids: [] }),
      when,
      status === 'published' ? when : null,
      `mock-${String(seq).padStart(4, '0')}`,
      `https://mock.example/p/${seq}`,
    ],
  );
  if (metrics)
    await deps.owner.query(
      `INSERT INTO metrics_snapshots (brand_id, target_id, account_id, captured_at, window_label, metrics, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'ok')`,
      [
        brandId,
        t.rows[0]!.id,
        accountId,
        when,
        p.window ?? '7d',
        JSON.stringify({ raw: {}, ...metrics }),
      ],
    );
  return post.rows[0]!.id;
}

/** A photo-like test image with structure (flat colours carry no perceptual detail). */
async function photo(variant: number, w = 800, h = 600): Promise<Buffer> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
    <rect width="100%" height="100%" fill="#${variant ? '246' : '642'}"/>
    <circle cx="${w * (variant ? 0.7 : 0.3)}" cy="${h / 2}" r="${h / 4}" fill="#eee"/>
    <rect x="${w * (variant ? 0.1 : 0.6)}" y="${h * 0.1}" width="${w / 5}" height="${h * 0.8}" fill="#111"/></svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 90 }).toBuffer();
}

beforeAll(async () => {
  deps = await makeDeps();
  deps.clock.now = NOW.toJSDate();
  mcp = await connectAs(deps, claude);
  owner = await connectAs(deps, human);
  const b = await mcp.call('upsert_brand', {
    slug: 'mgr-brand',
    name: 'Manager Brand',
    timezone: TZ,
    posting_slots: [
      { days: [1, 2, 3, 4, 5, 6, 7], time: '10:00' },
      { days: [1, 2, 3, 4, 5], time: '19:00' },
    ],
    profile: { content_mix: { educational: 4, project_showcase: 4, offer: 2 } },
  });
  expect(b.error, b.text).toBe(false);
  brandId = String(at(b.body, 'brand', 'brand_id'));
  const pol = await owner.call('set_policy', {
    brand: 'mgr-brand',
    policy: {
      autonomy: 'full_auto',
      max_posts_per_day: { default: 2 },
      min_minutes_between_posts: 60,
    },
  });
  expect(pol.error, pol.text).toBe(false);
  accountId = await seedAccount(deps, brandId, 'mock');
});

afterAll(async () => {
  await mcp.close();
  await owner.close();
  await deps.close();
});

describe('analytics (#36)', () => {
  it('best_times falls back to the posting slots with too little history', async () => {
    const r = await mcp.call('best_times', { brand: 'mgr-brand' });
    expect(r.error, r.text).toBe(false);
    const mock = (r.body.platforms as Array<Record<string, unknown>>)[0]!;
    expect(mock).toMatchObject({ platform: 'mock', confidence: 'none', sample_size: 0 });
    expect(String(mock.fallback)).toContain("brand's posting slots");
    expect((mock.times as Array<{ hour: string }>).map((t) => t.hour)).toEqual([
      '10:00',
      '10:00',
      '19:00',
    ]);
  });

  it('top_posts ranks published posts by their stored readings', async () => {
    await seedPublished(
      '2026-11-20T10:05',
      { reach: 1000, reactions: 40, comments: 5 },
      { category: 'offer' },
    );
    await seedPublished(
      '2026-11-21T19:05',
      { reach: 200, reactions: 30, comments: 10 },
      { category: 'educational' },
    );
    await seedPublished(
      '2026-11-22T19:05',
      { reactions: 3 },
      { category: 'educational', window: '24h' },
    );
    const r = await mcp.call('top_posts', { brand: 'mgr-brand', days: 30 });
    expect(r.error, r.text).toBe(false);
    const top = r.body.top as Array<Record<string, unknown>>;
    expect(top.map((t) => t.engagement)).toEqual([45, 40, 3]);
    expect(top[0]).toMatchObject({
      platform: 'mock',
      category: 'offer',
      engagement_rate: 0.045,
      metrics_window: '7d',
    });
    expect(String(top[0]!.published_local)).toContain('2026-11-20 10:05');
    const byRate = await mcp.call('top_posts', {
      brand: 'mgr-brand',
      by: 'engagement_rate',
      limit: 1,
    });
    expect((byRate.body.top as Array<Record<string, unknown>>)[0]!.engagement).toBe(40);
    const none = await mcp.call('top_posts', { brand: 'mgr-brand', platform: 'instagram' });
    expect(none.body.top).toEqual([]);
    expect(String(none.body.note)).toContain('No published posts with metrics');
  });

  it('best_times learns the better hour once there is enough history', async () => {
    for (let i = 0; i < 8; i += 1) {
      const day = DateTime.fromISO('2026-10-05', { zone: TZ }).plus({ days: i * 3 + (i % 2) });
      if (day.weekday >= 6) continue;
      await seedPublished(day.set({ hour: 10, minute: 0 }).toISO()!, {
        reach: 1000,
        reactions: 10,
      });
      await seedPublished(day.set({ hour: 19, minute: 0 }).toISO()!, {
        reach: 1000,
        reactions: 40,
      });
    }
    const r = await mcp.call('best_times', { brand: 'mgr-brand', platform: 'mock' });
    const mock = (r.body.platforms as Array<Record<string, unknown>>)[0]!;
    expect(mock.confidence).not.toBe('none');
    expect((mock.times as Array<{ hour: string; days: string }>)[0]).toMatchObject({
      hour: '19:00',
      days: 'weekday',
    });
  });

  it('weekly_report_data compares the last full week with the one before', async () => {
    // Last full week: Mon 2026-11-30 … Sun 2026-12-06. Previous: 2026-11-23 … 2026-11-29.
    await seedPublished(
      '2026-12-01T10:00',
      { reach: 500, reactions: 50, comments: 10 },
      { category: 'project_showcase' },
    );
    await seedPublished(
      '2026-12-03T19:00',
      { reach: 500, reactions: 20 },
      { category: 'offer', window: '24h' },
    );
    await seedPublished('2026-12-04T10:00', null, { status: 'failed' });
    await seedPublished(
      '2026-11-24T10:00',
      { reach: 400, reactions: 40 },
      { category: 'educational' },
    );
    const r = await mcp.call('weekly_report_data', { brand: 'mgr-brand' });
    expect(r.error, r.text).toBe(false);
    expect(r.body.week).toEqual({ start: '2026-11-30', end: '2026-12-06' });
    expect(r.body.previous_week).toEqual({ start: '2026-11-23', end: '2026-11-29' });
    const totals = r.body.totals as Record<string, Record<string, unknown>>;
    expect(totals.posts).toEqual({ current: 2, previous: 1, change: 1, change_pct: 100 });
    expect(totals.engagement).toEqual({ current: 80, previous: 40, change: 40, change_pct: 100 });
    expect(totals.engagement_rate).toMatchObject({ current: 0.08, previous: 0.1 });
    expect(r.body.did_not_publish).toBe(1);
    expect((r.body.by_platform as Record<string, Record<string, unknown>>).mock).toMatchObject({
      published: 2,
      did_not_publish: 1,
    });
    expect((r.body.top_posts as unknown[]).length).toBe(2);
    expect(String(r.body.metrics_note)).toContain('1 of 2 posts');
    const mix = r.body.content_mix as Record<string, unknown>;
    expect(mix.total_posts).toBe(2);

    const explicit = await mcp.call('weekly_report_data', {
      brand: 'mgr-brand',
      week_start: '2026-11-23',
    });
    expect((explicit.body.totals as Record<string, Record<string, unknown>>).posts!.current).toBe(
      1,
    );
    const bad = await mcp.call('weekly_report_data', {
      brand: 'mgr-brand',
      week_start: '2026-11-25',
    });
    expect(bad.error).toBe(true);
    expect(bad.body.error).toBe('invalid_week_start');
  });

  it('backfills a lifetime reading for old posts that never got their 7-day one', async () => {
    const postId = await seedPublished('2026-10-20T10:00', null, { category: 'tips' });
    expect(await backfillMetrics(deps.worker)).toBe(1);
    expect(await backfillMetrics(deps.worker)).toBe(0); // settled
    const m = await mcp.call('get_metrics', { post_id: postId });
    expect(m.error, m.text).toBe(false);
    const windows = (m.body.targets as Array<Record<string, Record<string, unknown>>>)[0]!.windows!;
    expect(windows.lifetime).toMatchObject({
      views: expect.any(Number),
      reach: expect.any(Number),
    });
    expect(windows['7d']).toBeNull();
    const top = await mcp.call('top_posts', { brand: 'mgr-brand', days: 60, by: 'views' });
    expect(
      (top.body.top as Array<Record<string, unknown>>).some((t) => t.metrics_window === 'lifetime'),
    ).toBe(true);
  });
});

describe('content calendar (#39)', () => {
  it('content_mix_report compares the last 30 days with the target mix', async () => {
    const r = await mcp.call('content_mix_report', { brand: 'mgr-brand' });
    expect(r.error, r.text).toBe(false);
    expect(r.body.target_mix).toEqual({ educational: 4, project_showcase: 4, offer: 2 });
    const by = Object.fromEntries(
      (r.body.categories as Array<Record<string, unknown>>).map((c) => [c.category, c]),
    );
    // Last 30 days: offer ×2, educational ×3, project_showcase ×1 (the failed post is not counted).
    expect(r.body.total_posts).toBe(6);
    expect(r.body.uncategorized).toBe(0);
    expect(by.offer).toMatchObject({ posts: 2, share_pct: 33.3, target_pct: 20, gap_pts: 13.3 });
    expect(by.project_showcase).toMatchObject({ posts: 1, target_pct: 40, gap_pts: -23.3 });
    expect(r.body.suggest_next).toEqual(['project_showcase']);
  });

  it('create_post stores a category; an invalid one is refused', async () => {
    const ok = await mcp.call('create_post', {
      brand: 'mgr-brand',
      caption: 'How we waterproof a basement, step by step.',
      targets: ['mock'],
      category: 'educational',
      when: { type: 'draft' },
    });
    expect(ok.error, ok.text).toBe(false);
    expect(ok.body.category).toBe('educational');
    const bad = await mcp.call('create_post', {
      brand: 'mgr-brand',
      caption: 'x',
      targets: ['mock'],
      category: 'Bad Category!',
      when: { type: 'draft' },
    });
    expect(bad.error).toBe(true);
  });

  it('suggest_slots avoids planned posts, respects caps and suggests categories', async () => {
    // A post already planned for today 19:00 (and the cap is 2 a day).
    const planned = await mcp.call('create_post', {
      brand: 'mgr-brand',
      caption: 'Already planned tonight',
      targets: ['mock'],
      category: 'offer',
      when: { type: 'at', local: '2026-12-09T19:00' },
    });
    expect(planned.error, planned.text).toBe(false);
    const r = await mcp.call('suggest_slots', { brand: 'mgr-brand', count: 3, days: 2 });
    expect(r.error, r.text).toBe(false);
    const slots = r.body.slots as Array<Record<string, unknown>>;
    expect(slots.map((s) => s.local)).toEqual([
      '2026-12-09 10:00',
      '2026-12-10 10:00',
      '2026-12-10 19:00',
    ]);
    expect(slots[0]!.when).toEqual({ type: 'at', local: '2026-12-09T10:00' });
    expect(slots.every((s) => typeof s.suggested_category === 'string')).toBe(true);
    expect(slots[2]!.reason).toContain('history');

    // A suggested slot is accepted by create_post as-is.
    const use = await mcp.call('create_post', {
      brand: 'mgr-brand',
      caption: 'Project showcase: a new kitchen in Gulberg',
      targets: ['mock'],
      category: 'project_showcase',
      when: slots[1]!.when,
    });
    expect(use.error, use.text).toBe(false);
    expect(use.body.status).toBe('scheduled');

    const fresh = await mcp.call('upsert_brand', {
      slug: 'empty-brand',
      name: 'Empty',
      timezone: TZ,
    });
    expect(fresh.error, fresh.text).toBe(false);
    const none = await mcp.call('suggest_slots', { brand: 'empty-brand' });
    expect(none.body.error).toBe('no_accounts');
  });

  it('blocks a near-duplicate photo (perceptual hash) on the same platform', async () => {
    const original = await photo(0);
    const resized = await sharp(original).resize(640, 480).jpeg({ quality: 60 }).toBuffer();
    const ids: string[] = [];
    for (const img of [original, resized, await photo(1)]) {
      const m = await mcp.call('import_media', {
        brand: 'mgr-brand',
        source: { type: 'base64', data: img.toString('base64') },
      });
      expect(m.error, m.text).toBe(false);
      ids.push(String(at(m.body, 'media', 0, 'media_id')));
    }
    const first = await mcp.call('create_post', {
      brand: 'mgr-brand',
      caption: 'Finished patio, Model Town',
      media_ids: [ids[0]],
      targets: ['mock'],
      when: { type: 'at', local: '2026-12-12T10:00' },
    });
    expect(first.error, first.text).toBe(false);
    const again = await mcp.call('validate_post', {
      brand: 'mgr-brand',
      caption: 'A completely different caption about outdoor living',
      media_ids: [ids[1]],
      targets: ['mock'],
      when: { type: 'at', local: '2026-12-14T10:00' },
    });
    expect(JSON.stringify(again.body)).toContain('a photo that looks the same');
    const other = await mcp.call('validate_post', {
      brand: 'mgr-brand',
      caption: 'A completely different caption about outdoor living',
      media_ids: [ids[2]],
      targets: ['mock'],
      when: { type: 'at', local: '2026-12-14T10:00' },
    });
    expect(JSON.stringify(other.body)).not.toContain('duplicate');
  });

  it('backfills perceptual hashes for older images and their post targets', async () => {
    const before = await deps.owner.query<{ id: string; phash: string }>(
      'SELECT id, phash FROM media WHERE brand_id = $1 AND phash IS NOT NULL ORDER BY created_at LIMIT 1',
      [brandId],
    );
    const m = before.rows[0]!;
    await deps.owner.query('UPDATE media SET phash = NULL WHERE id = $1', [m.id]);
    await deps.owner.query(
      "UPDATE post_targets SET media_phashes = '{}' WHERE content->'media_ids' ? $1",
      [m.id],
    );
    // An undecodable "image" is marked once and not retried.
    await deps.storage.putPrivate(
      `brands/${brandId}/originals/broken`,
      Buffer.from('not an image'),
      'image/jpeg',
    );
    await deps.owner.query(
      `INSERT INTO media (brand_id, kind, mime, width, height, bytes, sha256, storage_key, source)
       VALUES ($1, 'image', 'image/jpeg', 10, 10, 12, 'broken-sha', $2, '{"type":"base64"}')`,
      [brandId, `brands/${brandId}/originals/broken`],
    );

    expect(await backfillPhashes(deps.worker)).toBe(2);
    expect(await backfillPhashes(deps.worker)).toBe(0);
    const after = await deps.owner.query<{ phash: string }>(
      'SELECT phash FROM media WHERE id = $1',
      [m.id],
    );
    expect(after.rows[0]!.phash).toBe(m.phash);
    const t = await deps.owner.query<{ media_phashes: string[] }>(
      "SELECT media_phashes FROM post_targets WHERE content->'media_ids' ? $1",
      [m.id],
    );
    expect(t.rows[0]!.media_phashes).toEqual([m.phash]);
    const broken = await deps.owner.query<{ phash: string | null; probe: Record<string, unknown> }>(
      "SELECT phash, probe FROM media WHERE sha256 = 'broken-sha'",
    );
    expect(broken.rows[0]!.phash).toBeNull();
    expect(broken.rows[0]!.probe.phash_error).toEqual(expect.any(String));
  });
});
