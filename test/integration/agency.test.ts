/**
 * #41 onboard_brand and #42 monthly reports on real Postgres through the MCP client, with the
 * PDF printed by the real headless Chromium and served through the signed link.
 */
import request from 'supertest';
import type { Express } from 'express';
import { DateTime } from 'luxon';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { callerFor } from '../../src/auth/people.js';
import { createApp } from '../../src/http/app.js';
import { closeGraphics } from '../../src/studio/graphics.js';
import { claude, jpeg, makeDeps, seedAccount, type TestDeps } from '../helpers.js';
import { connectAs, type TestClient } from '../mcp-client.js';

let deps: TestDeps;
let app: Express;
let admin: TestClient;
let brandId: string;
let accountId: string;
const TZ = 'Asia/Karachi';
let seq = 0;

async function seedPublished(local: string, metrics: Record<string, number>, mediaId?: string) {
  seq += 1;
  const when = DateTime.fromISO(local, { zone: TZ }).toJSDate();
  const post = await deps.owner.query<{ id: string }>(
    `INSERT INTO posts (brand_id, status, caption, when_spec, scheduled_at, created_by, category, media_ids)
     VALUES ($1, 'published', $2, '{"type":"at"}', $3, 'test', 'project_showcase', $4) RETURNING id`,
    [brandId, `Kitchen project ${seq} <b>DHA</b>`, when, mediaId ? [mediaId] : []],
  );
  const t = await deps.owner.query<{ id: string }>(
    `INSERT INTO post_targets (post_id, brand_id, account_id, platform, status, content, scheduled_at, published_at, remote_id, remote_url)
     VALUES ($1, $2, $3, 'mock', 'published', $4, $5, $5, $6, $7) RETURNING id`,
    [
      post.rows[0]!.id,
      brandId,
      accountId,
      JSON.stringify({ caption: `Kitchen project ${seq}`, media_ids: [] }),
      when,
      `mock-a-${seq}`,
      `https://mock.example/p/a${seq}`,
    ],
  );
  await deps.owner.query(
    `INSERT INTO metrics_snapshots (brand_id, target_id, account_id, captured_at, window_label, metrics, status)
     VALUES ($1, $2, $3, $4, '7d', $5, 'ok')`,
    [brandId, t.rows[0]!.id, accountId, when, JSON.stringify({ raw: {}, ...metrics })],
  );
  return post.rows[0]!.id;
}

beforeAll(async () => {
  deps = await makeDeps({
    env: process.env.GRAPHICS_TEST_CHROMIUM
      ? { GRAPHICS_CHROMIUM_PATH: process.env.GRAPHICS_TEST_CHROMIUM }
      : {},
  });
  deps.clock.now = new Date('2026-12-05T09:00:00Z');
  app = createApp(deps).app;
  admin = await connectAs(deps, claude);
});

afterAll(async () => {
  await closeGraphics();
  await deps.close();
});

describe('onboard_brand (#41)', () => {
  it('previews with dry_run and changes nothing', async () => {
    const r = await admin.call('onboard_brand', {
      slug: 'acme-builders',
      name: 'Acme Builders',
      timezone: TZ,
      owners: ['Owner@Acme.Example'],
      platforms: ['facebook'],
      dry_run: true,
    });
    expect(r.body).toMatchObject({
      dry_run: true,
      would: 'create',
      team: [{ email: 'owner@acme.example', role: 'owner' }],
    });
    const b = await deps.owner.query("SELECT 1 FROM brands WHERE slug = 'acme-builders'");
    expect(b.rowCount).toBe(0);
  });

  it('creates the brand, team and connect links, and returns a checklist', async () => {
    const r = await admin.call('onboard_brand', {
      slug: 'acme-builders',
      name: 'Acme Builders',
      timezone: TZ,
      profile: { industry: 'Construction', location: 'Lahore', services: ['Kitchens'] },
      brand_kit: {
        voice: 'Warm, practical',
        default_hashtags: ['#AcmeBuilds'],
        colors: { primary: '#0b6e4f' },
      },
      posting_slots: [{ days: [1, 3, 5], time: '10:00' }],
      owners: ['owner@acme.example'],
      managers: ['approver@example.com'],
      platforms: ['facebook', 'instagram', 'linkedin', 'tiktok'],
    });
    expect(r.error, r.text).toBe(false);
    expect(r.body.created).toBe(true);
    brandId = String((r.body.brand as Record<string, unknown>).brand_id);
    expect(r.body.team).toEqual([
      { email: 'owner@acme.example', role: 'owner', ok: true },
      expect.objectContaining({ email: 'approver@example.com', ok: false, error: 'is_admin' }),
    ]);
    const links = r.body.connect_links as Array<Record<string, unknown>>;
    expect(links.map((l) => l.platform)).toEqual(['facebook', 'linkedin', 'tiktok']);
    expect(String(links[0]!.url)).toMatch(/\/connect\/cl_/);
    expect(links[2]).toMatchObject({ error: 'platform_not_configured' });
    const checklist = r.body.checklist as Array<{ item: string; done: boolean; fix?: string }>;
    const byItem = Object.fromEntries(checklist.map((c) => [c.item, c]));
    expect(byItem['Profile: industry, location and services']!.done).toBe(true);
    expect(byItem['Voice and default hashtags']!.done).toBe(true);
    expect(byItem['Posting times']!.done).toBe(true);
    expect(byItem['Logo uploaded']).toMatchObject({
      done: false,
      fix: expect.stringContaining('upload_brand_asset'),
    });
    expect(byItem['At least one client owner on the team']!.done).toBe(true);
    expect(byItem['tiktok connected']!.fix).toContain('.env');
    expect(r.body.ready).toBe(false);
    const policy = await deps.owner.query('SELECT policy FROM brands WHERE id = $1', [brandId]);
    expect(policy.rows[0]!.policy.autonomy).toBe('approve_first');
  });

  it('is safe to call again and skips accounts already connected', async () => {
    accountId = await seedAccount(deps, brandId, 'facebook');
    const r = await admin.call('onboard_brand', {
      slug: 'acme-builders',
      name: 'Acme Builders Ltd',
      timezone: TZ,
      owners: ['owner@acme.example'],
      platforms: ['facebook'],
    });
    expect(r.error, r.text).toBe(false);
    expect(r.body.created).toBe(false);
    expect(r.body.connect_links).toEqual([{ platform: 'facebook', already_connected: true }]);
    expect((r.body.accounts as unknown[]).length).toBe(1);
    const name = await deps.owner.query('SELECT name FROM brands WHERE id = $1', [brandId]);
    expect(name.rows[0]!.name).toBe('Acme Builders Ltd');
  });

  it('only admins create brands; an owner may complete their own', async () => {
    const owner = await connectAs(
      deps,
      await callerFor(deps, { id: 'c', type: 'claude', email: 'owner@acme.example' }),
    );
    const created = await owner.call('onboard_brand', {
      slug: 'new-co',
      name: 'New',
      timezone: TZ,
    });
    expect(created.body.error).toBe('forbidden');
    const mine = await owner.call('onboard_brand', {
      slug: 'acme-builders',
      name: 'Acme Builders Ltd',
      timezone: TZ,
      managers: ['site-lead@acme.example'],
    });
    expect(mine.error, mine.text).toBe(false);
    expect(mine.body.team).toEqual([
      { email: 'site-lead@acme.example', role: 'manager', ok: true },
    ]);
  });
});

describe('monthly reports (#42)', () => {
  let url: string;

  beforeAll(async () => {
    accountId = await seedAccount(deps, brandId, 'mock');
    const img = await admin.call('import_media', {
      brand: 'acme-builders',
      source: {
        type: 'base64',
        data: (await jpeg(800, 600, '#aa5533')).toString('base64'),
        filename: 'k.jpg',
      },
    });
    expect(img.error, img.text).toBe(false);
    const mediaId = String((img.body.media as Array<{ media_id: string }>)[0]!.media_id);
    await seedPublished(
      '2026-11-04T10:00',
      { reach: 1000, reactions: 80, comments: 12, shares: 4 },
      mediaId,
    );
    await seedPublished('2026-11-12T18:00', { reach: 600, reactions: 30, comments: 2 });
    await seedPublished('2026-10-20T10:00', { reach: 500, reactions: 20, comments: 1 });
  });

  it('gives last month with month-over-month change and next month', async () => {
    const r = await admin.call('monthly_report_data', { brand: 'acme-builders' });
    expect(r.error, r.text).toBe(false);
    expect(r.body).toMatchObject({ month: '2026-11', previous_month: '2026-10', complete: true });
    const totals = r.body.totals as Record<
      string,
      { current: number; previous: number; change_pct: number }
    >;
    expect(totals.reach).toMatchObject({ current: 1600, previous: 500, change_pct: 220 });
    expect((r.body.top_posts as unknown[]).length).toBe(2);
    expect(r.body.next_month).toMatchObject({ month: '2026-12' });
    const bad = await admin.call('monthly_report_data', {
      brand: 'acme-builders',
      month: '2027-05',
    });
    expect(bad.body.error).toBe('invalid_month');
    const partial = await admin.call('monthly_report_data', {
      brand: 'acme-builders',
      month: '2026-12',
    });
    expect(partial.body).toMatchObject({ complete: false, partial_note: expect.any(String) });
  });

  it('makes a PDF behind a signed link that expires', async () => {
    const r = await admin.call('make_monthly_report', { brand: 'acme-builders', month: '2026-11' });
    expect(r.error, r.text).toBe(false);
    url = String(r.body.url);
    expect(url).toMatch(/^http:\/\/localhost:3999\/reports\//);
    const path = new URL(url).pathname;
    const res = await request(app)
      .get(path)
      .buffer(true)
      .parse((resp, cb) => {
        const chunks: Buffer[] = [];
        resp.on('data', (c: Buffer) => chunks.push(c));
        resp.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['cache-control']).toBe('private, no-store');
    const pdf = res.body as Buffer;
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect((pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length).toBe(4);
    const audit = await deps.owner.query(
      "SELECT detail FROM audit_log WHERE action = 'report.monthly' AND brand_id = $1",
      [brandId],
    );
    expect(audit.rows[0]!.detail.month).toBe('2026-11');
  }, 60_000);

  it('refuses tampered, foreign and expired links', async () => {
    const token = new URL(url).pathname.split('/').pop()!;
    const [body, sig] = token.split('.');
    const forged = Buffer.from(
      JSON.stringify({ k: `reports/${brandId}/../../secret.pdf`, e: Date.now() + 1e9 }),
    ).toString('base64url');
    for (const t of [
      `${body}.${'0'.repeat(64)}`,
      `${forged}.${sig}`,
      'nonsense',
      `${body}.${sig}.x`,
    ]) {
      expect((await request(app).get(`/reports/${t}`)).status, t).toBe(404);
    }
    const real = deps.clock.now;
    deps.clock.now = new Date(real.getTime() + 31 * 86_400_000);
    const late = await request(app).get(`/reports/${token}`);
    deps.clock.now = real;
    expect(late.status).toBe(410);
  });

  it('a viewer reads report data but cannot make the PDF', async () => {
    const owner = await connectAs(
      deps,
      await callerFor(deps, { id: 'c', type: 'claude', email: 'owner@acme.example' }),
    );
    await owner.call('set_team_member', {
      brand: 'acme-builders',
      email: 'viewer@acme.example',
      role: 'viewer',
    });
    const viewer = await connectAs(
      deps,
      await callerFor(deps, { id: 'v', type: 'claude', email: 'viewer@acme.example' }),
    );
    expect((await viewer.call('monthly_report_data', { brand: 'acme-builders' })).error).toBe(
      false,
    );
    expect((await viewer.call('make_monthly_report', { brand: 'acme-builders' })).body.error).toBe(
      'forbidden',
    );
  });
});
