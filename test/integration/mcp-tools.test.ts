/** Every Phase 1 tool through the MCP protocol (in-memory transport), plus resources, prompts, worker loop and maintenance. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildRegistry } from '../../src/adapters/registry.js';
import type { MockAdapter } from '../../src/adapters/mock.js';
import { loadConfig } from '../../src/config.js';
import { setGlobalKill } from '../../src/db/repo.js';
import { createAlerter } from '../../src/lib/alerts.js';
import { createLogger } from '../../src/lib/logger.js';
import { buildMcpServer } from '../../src/mcp/server.js';
import { setPolicy } from '../../src/services/brands.js';
import { checkAccounts, cleanup } from '../../src/worker/maintenance.js';
import { DUE_CHANNEL, runWorker } from '../../src/worker/run.js';
import { claude, human, jpeg, makeDeps, seedAccount, testEnv, type TestDeps } from '../helpers.js';

let deps: TestDeps;
let client: Client;
let brandId: string;
let mediaId: string;

async function call(name: string, args: Record<string, unknown> = {}) {
  const r = (await client.callTool({ name, arguments: args })) as {
    content: Array<{ text: string }>;
    isError?: boolean;
  };
  const text = r.content[0]!.text;
  // Protocol-level errors (schema validation) are plain text, tool errors are JSON.
  const body = (text.startsWith('{') ? JSON.parse(text) : { protocol_error: text }) as Record<
    string,
    any
  >;
  return { error: r.isError === true, body };
}

beforeAll(async () => {
  const fetchFn = async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.host === 'graph.facebook.com' && url.pathname.endsWith('/PAGE_BAD'))
      return new Response(
        JSON.stringify({ error: { message: 'Session has expired', code: 190 } }),
        { status: 400 },
      );
    if (url.host === 'graph.facebook.com')
      return new Response(JSON.stringify({ id: 'PAGE_OK', name: 'ok' }));
    throw new Error(`unexpected ${url}`);
  };
  const cfg = loadConfig(testEnv());
  const registry = buildRegistry(cfg, fetchFn);
  deps = await makeDeps({ fetchFn, registry });
  deps.mock = registry.get('mock') as MockAdapter;
  // Audit rows use the database clock; keep the test clock real.
  deps.clock.now = new Date();
  const server = buildMcpServer(deps, claude);
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'tools-test', version: '1.0.0' });
  await Promise.all([server.connect(a), client.connect(b)]);
});
afterAll(async () => {
  await client.close();
  await deps.close();
});

describe('brands, accounts, media', () => {
  it('creates, reads, updates and lists brands', async () => {
    const created = await call('upsert_brand', {
      slug: 'tools-brand',
      name: 'Tools Brand',
      timezone: 'Asia/Karachi',
      profile: { industry: 'Agency', location: 'Karachi' },
      brand_kit: { voice: 'Friendly, clear', default_hashtags: ['#growistan'] },
    });
    expect(created.error, JSON.stringify(created.body)).toBe(false);
    brandId = created.body.brand.brand_id;
    const got = await call('get_brand', { brand: 'tools-brand' });
    expect(got.body.name).toBe('Tools Brand');
    expect(got.body.brand_kit.default_hashtags).toEqual(['#growistan']);
    const upd = await call('upsert_brand', { brand: 'tools-brand', name: 'Tools Brand 2' });
    expect(upd.body.brand.name).toBe('Tools Brand 2');
    const list = await call('list_brands');
    expect(JSON.stringify(list.body)).toContain('tools-brand');
    const badTz = await call('upsert_brand', { slug: 'bad-tz', name: 'x', timezone: 'Mars/Base' });
    expect(badTz.error).toBe(true);
    await setPolicy(deps, human, brandId, { autonomy: 'full_auto' });
  });

  it('lists accounts with health and makes connect links', async () => {
    await seedAccount(deps, brandId, 'mock');
    await seedAccount(deps, brandId, 'facebook', 'PAGE_OK');
    const r = await call('list_accounts', { brand: 'tools-brand' });
    expect(r.body.accounts.length).toBe(2);
    expect(JSON.stringify(r.body)).not.toContain('tok-'); // never return tokens
    const link = await call('get_connect_link', { brand: 'tools-brand', platform: 'linkedin' });
    expect(link.body.url).toMatch(/\/connect\/cl_/);
    // Every connect platform passes the tool schema; the gate or missing app answers.
    const yt = await call('get_connect_link', { brand: 'tools-brand', platform: 'youtube' });
    expect(yt.body.url).toMatch(/\/connect\/cl_/); // Google client configured, development
    expect(yt.body.access_notice).toMatch(/100 uploads/);
    const tt = await call('get_connect_link', { brand: 'tools-brand', platform: 'tiktok' });
    expect([tt.error, tt.body.error]).toEqual([true, 'platform_not_configured']);
    const x = await call('get_connect_link', { brand: 'tools-brand', platform: 'x' });
    expect([x.error, x.body.error]).toEqual([true, 'platform_not_configured']);
    const bad = await call('get_connect_link', { brand: 'tools-brand', platform: 'myspace' });
    expect(bad.error).toBe(true);
    expect(bad.body.protocol_error ?? bad.body.error).toBeTruthy();
  });

  it('imports media idempotently, lists it and prepares renditions', async () => {
    const data = (await jpeg(1080, 1350)).toString('base64');
    const a = await call('import_media', {
      brand: 'tools-brand',
      source: { type: 'base64', data },
      tags: ['launch'],
      idempotency_key: 'media-key-001',
    });
    expect(a.error, JSON.stringify(a.body)).toBe(false);
    mediaId = a.body.media[0].media_id;
    const again = await call('import_media', {
      brand: 'tools-brand',
      source: { type: 'base64', data },
      tags: ['launch'],
      idempotency_key: 'media-key-001',
    });
    expect(again.body.idempotent_replay).toBe(true);
    const conflict = await call('import_media', {
      brand: 'tools-brand',
      source: { type: 'base64', data: 'eA==' },
      idempotency_key: 'media-key-001',
    });
    expect(conflict.body.error).toBe('idempotency_conflict');
    const list = await call('list_media', { brand: 'tools-brand', tag: 'launch', limit: 5 });
    expect(list.body.media.length).toBe(1);
    const prep = await call('prepare_media', {
      brand: 'tools-brand',
      media_id: mediaId,
      platforms: ['instagram', 'facebook'],
    });
    expect(prep.error, JSON.stringify(prep.body)).toBe(false);
    expect(JSON.stringify(prep.body)).toContain('https://media.test/');
    const bad = await call('import_media', {
      brand: 'tools-brand',
      source: { type: 'base64', data: Buffer.from('not an image').toString('base64') },
    });
    expect(bad.error).toBe(true);
  });
});

describe('posting tools', () => {
  let postId: string;
  it('validates without saving', async () => {
    const v = await call('validate_post', {
      brand: 'tools-brand',
      caption: 'x'.repeat(64_000),
      media_ids: [mediaId],
      targets: ['facebook'],
      when: { type: 'draft' },
    });
    expect(JSON.stringify(v.body)).toMatch(/63206|63,206|caption/i);
    const n = await deps.owner.query('SELECT count(*)::int AS n FROM posts');
    expect(n.rows[0].n).toBe(0);
  });

  it('creates, updates, lists and cancels', async () => {
    const c = await call('create_post', {
      brand: 'tools-brand',
      caption: 'Tools test post',
      media_ids: [mediaId],
      targets: ['mock'],
      when: { type: 'at', local: '2026-12-20T18:00' },
      idempotency_key: 'tools-post-001',
    });
    expect(c.error, JSON.stringify(c.body)).toBe(false);
    postId = c.body.post_id;
    const u = await call('update_post', {
      post_id: postId,
      caption: 'Tools test post, edited',
      when: { type: 'at', local: '2026-12-21T18:00' },
    });
    expect(u.error, JSON.stringify(u.body)).toBe(false);
    expect(u.body.scheduled_local).toContain('2026-12-21 18:00');
    const l = await call('list_posts', { brand: 'tools-brand', status: 'scheduled' });
    expect(l.body.posts.map((p: { post_id: string }) => p.post_id)).toContain(postId);
    const x = await call('cancel_post', { post_id: postId, reason: 'test' });
    expect(x.body.cancelled).toEqual(['mock']);
    const g = await call('get_post', { post_id: postId });
    expect(g.body.status).toBe('cancelled');
    const missing = await call('get_post', { post_id: '00000000-0000-4000-8000-000000000000' });
    expect(missing.body.error).toBe('post_not_found');
  });

  it('retries a failed target', async () => {
    const c = await call('create_post', {
      brand: 'tools-brand',
      caption: 'will fail #fatal',
      targets: ['mock'],
      when: { type: 'now' },
    });
    await (
      await import('../../src/worker/publisher.js')
    ).Publisher.prototype.tick.call(
      new (await import('../../src/worker/publisher.js')).Publisher(
        deps.worker,
        async () => undefined,
      ),
    );
    const g = await call('get_post', { post_id: c.body.post_id });
    expect(g.body.targets[0].status).toBe('failed');
    const r = await call('retry_post', { target_id: g.body.targets[0].target_id });
    expect(r.error, JSON.stringify(r.body)).toBe(false);
  });
});

describe('control tools', () => {
  it('reads policy, tightens directly, asks approval to loosen, dry-runs', async () => {
    const p = await call('get_policy', { brand: 'tools-brand' });
    expect(p.body.policy.autonomy).toBe('full_auto');
    const dry = await call('set_policy', {
      brand: 'tools-brand',
      policy: { autonomy: 'drafts_only' },
      dry_run: true,
    });
    expect(dry.body).toMatchObject({ dry_run: true, loosened: [], tightened: ['autonomy'] });
    expect((await call('get_policy', { brand: 'tools-brand' })).body.policy.autonomy).toBe(
      'full_auto',
    );
    await call('set_policy', { brand: 'tools-brand', policy: { autonomy: 'approve_first' } });
    expect((await call('get_policy', { brand: 'tools-brand' })).body.policy.autonomy).toBe(
      'approve_first',
    );
    const loosen = await call('set_policy', {
      brand: 'tools-brand',
      policy: { autonomy: 'full_auto' },
    });
    expect(loosen.body.approval_url).toMatch(/\/approve\/apv_/);
    expect((await call('get_policy', { brand: 'tools-brand' })).body.policy.autonomy).toBe(
      'approve_first',
    );
  });

  it('pauses and resumes a brand', async () => {
    const p = await call('pause_brand', { brand: 'tools-brand', reason: 'client asked' });
    expect(p.error).toBe(false);
    const r = await call('resume_brand', { brand: 'tools-brand' });
    expect(r.error).toBe(false);
  });

  it('engages the kill switch but offers no way to disengage it', async () => {
    const k = await call('engage_kill_switch', { reason: 'testing the brake' });
    expect(k.body.global_kill_switch).toBe(true);
    const blocked = await call('create_post', {
      brand: 'tools-brand',
      caption: 'nope',
      targets: ['mock'],
      when: { type: 'now' },
    });
    expect(blocked.error).toBe(true);
    await setGlobalKill(deps.owner, false, 'test', 'reset');
  });

  it('returns the activity log with pagination and validates times', async () => {
    const log = await call('get_activity_log', { brand: 'tools-brand', limit: 3 });
    expect(log.body.entries.length).toBe(3);
    expect(log.body.next_cursor).toBeTruthy();
    const next = await call('get_activity_log', {
      brand: 'tools-brand',
      limit: 3,
      cursor: log.body.next_cursor,
    });
    expect(next.body.entries[0]).not.toEqual(log.body.entries[0]);
    const all = await call('get_activity_log', {});
    expect(all.body.entries.length).toBeGreaterThan(0);
    const bad = await call('get_activity_log', { since: 'yesterday-ish' });
    expect(bad.body.error).toBe('invalid_time');
  });

  it('rejects invalid tool input with a schema error', async () => {
    const r = await call('get_post', { post_id: 'not-a-uuid' });
    expect(r.error).toBe(true);
  });
});

describe('get_platform_rules', () => {
  it('returns the compact rules with API access per platform', async () => {
    const all = await call('get_platform_rules');
    expect(all.error).toBe(false);
    const names = all.body.platforms.map((p: { platform: string }) => p.platform);
    expect(names).toEqual(expect.arrayContaining(['facebook', 'instagram', 'linkedin']));
    expect(names).not.toContain('mock');
    const ig = (await call('get_platform_rules', { platforms: ['instagram'] })).body.platforms[0];
    expect(ig).toMatchObject({
      platform: 'instagram',
      carousel_max: 20,
      access: 'development',
      issue_url: expect.stringMatching(/\/issues\/1$/),
      go_live: 'META_APP_REVIEW=approved',
    });
    expect(ig.access_notice).toMatch(/Development mode/);
    const li = (await call('get_platform_rules', { platforms: ['linkedin'] })).body.platforms[0];
    expect(li).toMatchObject({ access: 'live' });
    expect(li.issue_url).toBeUndefined();
    const bad = await call('get_platform_rules', { platforms: ['myspace'] });
    expect(bad).toMatchObject({ error: true, body: { error: 'platform_unsupported' } });
  });
});

describe('resources and prompts', () => {
  it('serves platform rules and the brand kit', async () => {
    const rules = await client.readResource({ uri: 'rules://platforms' });
    expect((rules.contents[0] as { text: string }).text).toContain('instagram');
    const kit = await client.readResource({ uri: 'brand://tools-brand/kit' });
    expect((kit.contents[0] as { text: string }).text).toContain('#growistan');
    const listed = await client.listResources();
    expect(listed.resources.map((r) => r.uri)).toEqual(
      expect.arrayContaining([
        'brand://tools-brand/kit',
        'brand://tools-brand/calendar',
        'rules://platforms',
        'templates://studio',
      ]),
    );
    const tpl = JSON.parse(
      (
        (await client.readResource({ uri: 'templates://studio' })).contents[0] as {
          text: string;
        }
      ).text,
    );
    expect(Object.keys(tpl.graphic_templates)).toContain('before_after');
    expect(tpl.content_categories).toContain('educational');
    const cal = JSON.parse(
      (
        (await client.readResource({ uri: 'brand://tools-brand/calendar' })).contents[0] as {
          text: string;
        }
      ).text,
    );
    expect(cal.brand).toBe('tools-brand');
    expect(Array.isArray(cal.posts)).toBe(true);
    await expect(client.readResource({ uri: 'brand://nobody-brand/calendar' })).rejects.toThrow();
  });

  it('offers the daily run and weekly plan prompts', async () => {
    const prompts = (await client.listPrompts()).prompts.map((p) => p.name);
    expect(prompts).toEqual(
      expect.arrayContaining([
        'daily_posting_run',
        'plan_week',
        'reply_to_new_comments',
        'weekly_client_report',
        'monthly_client_report',
        'onboard_brand',
      ]),
    );
    for (const [name, args, needle] of [
      ['reply_to_new_comments', { brand: 'tools-brand' }, 'list_comments'],
      ['weekly_client_report', { brand: 'tools-brand' }, 'weekly_report_data'],
      ['onboard_brand', { name: 'Acme Builders' }, 'connect link'],
      ['monthly_client_report', { brand: 'tools-brand' }, 'make_monthly_report'],
      ['monthly_client_report', { brand: 'tools-brand', month: '2026-11' }, '2026-11'],
      ['plan_week', { brand: 'tools-brand', week_start: '2026-12-14' }, 'suggest_slots'],
    ] as const) {
      const got = await client.getPrompt({ name, arguments: args });
      expect(JSON.stringify(got.messages), name).toContain(needle);
    }
    await expect(
      client.getPrompt({ name: 'plan_week', arguments: { brand: 'x', week_start: 'monday' } }),
    ).rejects.toThrow();
    const p = await client.getPrompt({
      name: 'daily_posting_run',
      arguments: { brand: 'tools-brand' },
    });
    expect(JSON.stringify(p.messages)).toContain('tools-brand');
    const w = await client.getPrompt({
      name: 'plan_week',
      arguments: { brand: 'tools-brand', week_start: '2026-12-14' },
    });
    expect(w.messages.length).toBeGreaterThan(0);
  });
});

describe('manager tools through MCP (#35-#39)', () => {
  it('lists the engagement, analytics and calendar tools with the right hints', async () => {
    const { tools } = await client.listTools();
    const by = new Map(tools.map((t) => [t.name, t]));
    const read = [
      'list_comments',
      'list_reviews',
      'top_posts',
      'best_times',
      'weekly_report_data',
      'suggest_slots',
      'content_mix_report',
    ];
    const write = ['reply_to_comment', 'reply_to_review', 'hide_comment'];
    for (const name of read) expect(by.get(name)?.annotations?.readOnlyHint, name).toBe(true);
    for (const name of write) {
      expect(by.get(name)?.annotations?.readOnlyHint, name).not.toBe(true);
      expect(by.get(name)!.inputSchema.properties, name).toHaveProperty('idempotency_key');
    }
  });

  it('answers the calendar and analytics tools for a brand with no history', async () => {
    const slots = await call('suggest_slots', { brand: 'tools-brand', days: 3, count: 3 });
    expect(slots.error, JSON.stringify(slots.body)).toBe(false);
    expect(slots.body.slots.length).toBeGreaterThan(0);
    const best = await call('best_times', { brand: 'tools-brand' });
    expect(best.error, JSON.stringify(best.body)).toBe(false);
    const mix = await call('content_mix_report', { brand: 'tools-brand' });
    expect(mix.error, JSON.stringify(mix.body)).toBe(false);
    const inbox = await call('list_comments', { brand: 'tools-brand' });
    expect(inbox.error, JSON.stringify(inbox.body)).toBe(false);
    const bad = await call('reply_to_comment', {
      brand: 'tools-brand',
      item_id: '00000000-0000-0000-0000-000000000000',
      text: 'Thanks!',
    });
    expect(bad.error).toBe(true);
  });
});

describe('agency tools through MCP (#40-#42)', () => {
  it('lists the team, onboarding and report tools with the right hints', async () => {
    const { tools } = await client.listTools();
    const by = new Map(tools.map((t) => [t.name, t]));
    for (const name of ['list_team', 'monthly_report_data'])
      expect(by.get(name)?.annotations?.readOnlyHint, name).toBe(true);
    for (const name of ['onboard_brand', 'make_monthly_report', 'set_team_member'])
      expect(by.get(name)?.annotations?.readOnlyHint, name).not.toBe(true);
    expect(by.get('remove_team_member')?.annotations?.destructiveHint).toBe(true);
    expect(by.get('make_monthly_report')?.description).toContain('30 days');
  });

  it('onboards a client, lists its team, and reports on a month', async () => {
    const plan = await call('onboard_brand', {
      slug: 'mcp-onboard',
      name: 'MCP Onboard Ltd',
      timezone: 'Asia/Karachi',
      platforms: ['linkedin'],
      owners: ['owner@mcp-onboard.test'],
      dry_run: true,
    });
    expect(plan.error, JSON.stringify(plan.body)).toBe(false);
    expect(await deps.owner.query("SELECT 1 FROM brands WHERE slug = 'mcp-onboard'")).toMatchObject(
      { rowCount: 0 },
    );
    const made = await call('onboard_brand', {
      slug: 'mcp-onboard',
      name: 'MCP Onboard Ltd',
      timezone: 'Asia/Karachi',
      platforms: ['linkedin'],
      owners: ['owner@mcp-onboard.test'],
    });
    expect(made.error, JSON.stringify(made.body)).toBe(false);
    expect(made.body.created).toBe(true);
    expect(made.body.ready).toBe(false);
    expect(JSON.stringify(made.body.connect_links)).toContain('/connect/');
    const team = await call('list_team', { brand: 'mcp-onboard' });
    expect(JSON.stringify(team.body)).toContain('owner@mcp-onboard.test');

    const data = await call('monthly_report_data', { brand: 'tools-brand', month: '2026-11' });
    expect(data.error, JSON.stringify(data.body)).toBe(false);
    expect(data.body.month).toBe('2026-11');
    const bad = await call('monthly_report_data', { brand: 'tools-brand', month: '2026-13' });
    expect(bad.error).toBe(true);
    const pdf = await call('make_monthly_report', { brand: 'tools-brand', month: '2026-11' });
    expect(pdf.error, JSON.stringify(pdf.body)).toBe(false);
    expect(pdf.body.url).toMatch(/^http:\/\/localhost:3999\/reports\/[\w-]+\.[0-9a-f]{64}$/);
    expect(pdf.body.bytes).toBeGreaterThan(1000);
  }, 60_000);
});

describe('worker loop and maintenance', () => {
  it('wakes on NOTIFY, publishes, and stops on abort', async () => {
    await setPolicy(deps, human, brandId, { autonomy: 'full_auto', min_minutes_between_posts: 0 });
    deps.cfg.WORKER_POLL_MS = 60_000;
    deps.clock.now = new Date();
    const c = await call('create_post', {
      brand: 'tools-brand',
      caption: `Loop test ${Date.now()}`,
      targets: ['mock'],
      when: { type: 'now' },
    });
    expect(c.error, JSON.stringify(c.body)).toBe(false);
    const ctrl = new AbortController();
    const done = runWorker(deps.worker, async () => undefined, ctrl.signal);
    await deps.owner.query(`NOTIFY ${DUE_CHANNEL}`);
    let status = '';
    for (let i = 0; i < 50 && status !== 'published'; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      status = (await call('get_post', { post_id: c.body.post_id })).body.status;
    }
    expect(status).toBe('published');
    ctrl.abort();
    await done;
  });

  it('flags expired and revoked accounts and alerts', async () => {
    const alerts: string[] = [];
    const alert = async (subject: string) => {
      alerts.push(subject);
    };
    const bad = await seedAccount(deps, brandId, 'facebook', 'PAGE_BAD');
    const li = await seedAccount(deps, brandId, 'linkedin', 'urn:li:person:x');
    await deps.owner.query(
      "UPDATE accounts SET token_expires_at = now() - interval '1 day' WHERE id = $1",
      [li],
    );
    deps.clock.now = new Date();
    const n = await checkAccounts(deps.worker, alert);
    expect(n).toBeGreaterThanOrEqual(2);
    const rows = await deps.owner.query('SELECT id, status FROM accounts WHERE brand_id = $1', [
      brandId,
    ]);
    const status = Object.fromEntries(rows.rows.map((r) => [r.id, r.status]));
    expect(status[bad]).toBe('needs_reconnect');
    expect(status[li]).toBe('needs_reconnect');
    expect(alerts).toEqual(
      expect.arrayContaining(['linkedin token expired', 'facebook account needs reconnect']),
    );
    expect(await checkAccounts(deps.worker, alert)).toBe(0); // checked once a day
    await cleanup(deps.worker);
  });

  it('logs alerts when no SMTP is configured', async () => {
    const lines: string[] = [];
    const log = createLogger('info');
    log.error = ((o: unknown, m?: string) => {
      lines.push(JSON.stringify(o) + (m ?? ''));
    }) as typeof log.error;
    await createAlerter(deps.cfg, log)('Subject', 'Body', { a: 1 });
    expect(lines.join()).toContain('Subject');
  });
});

describe('media studio through MCP (#32, #33, #34)', () => {
  it('lists the studio tools with the right hints', async () => {
    const { tools } = await client.listTools();
    const by = new Map(tools.map((t) => [t.name, t]));
    for (const name of [
      'upload_brand_asset',
      'list_brand_assets',
      'retire_brand_asset',
      'make_video',
      'render_graphic',
      'import_drive_folder',
      'get_studio_job',
    ])
      expect(by.has(name), name).toBe(true);
    expect(by.get('get_studio_job')!.annotations?.readOnlyHint).toBe(true);
    expect(by.get('make_video')!.inputSchema.properties).toHaveProperty('idempotency_key');
    expect(by.get('render_graphic')!.description).toContain('before_after');
  });

  it('uploads licensed music, plans and queues a video, draws a graphic, and picks least-used media', async () => {
    const { readFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const mp3 = await readFile(join(import.meta.dirname, '..', 'fixtures', 'audio', 'tone-8s.mp3'));
    const noLicence = await call('upload_brand_asset', {
      brand: 'tools-brand',
      kind: 'music',
      name: 'Tone',
      source: { type: 'base64', data: mp3.toString('base64') },
    });
    expect(noLicence).toMatchObject({ error: true, body: { error: 'licence_required' } });
    const up = await call('upload_brand_asset', {
      brand: 'tools-brand',
      kind: 'music',
      name: 'Tone',
      source: { type: 'base64', data: mp3.toString('base64') },
      licence: { note: 'Generated test tone, no rights needed' },
      idempotency_key: 'music-upload-0001',
    });
    expect(up.error, JSON.stringify(up.body)).toBe(false);
    const assetId = up.body.asset.asset_id as string;

    const plan = await call('make_video', {
      brand: 'tools-brand',
      scenes: [{ media_id: mediaId, caption: 'Hello' }, { media_id: mediaId }],
      music: { asset_id: assetId },
      dry_run: true,
    });
    expect(plan.error, JSON.stringify(plan.body)).toBe(false);
    expect(plan.body.plan.duration_s).toBe(15);
    const queued = await call('make_video', {
      brand: 'tools-brand',
      draft: true,
      scenes: [{ media_id: mediaId }, { media_id: mediaId }],
      idempotency_key: 'video-0001',
    });
    expect(queued.body.status, JSON.stringify(queued.body)).toBe('queued');
    const job = await call('get_studio_job', { brand: 'tools-brand', job_id: queued.body.job_id });
    expect(job.body.status).toBe('queued');
    const replay = await call('make_video', {
      brand: 'tools-brand',
      draft: true,
      scenes: [{ media_id: mediaId }, { media_id: mediaId }],
      idempotency_key: 'video-0001',
    });
    expect(replay.body).toMatchObject({ job_id: queued.body.job_id, idempotent_replay: true });

    const g = await call('render_graphic', {
      brand: 'tools-brand',
      template: 'stat',
      size: '1:1',
      fields: { value: '250+', label: 'kitchens fitted' },
    });
    expect(g.error, JSON.stringify(g.body)).toBe(false);
    expect(g.body.media[0]).toMatchObject({ kind: 'image', width: 1080, height: 1080 });

    const least = await call('list_media', { brand: 'tools-brand', order: 'least_used' });
    expect(least.body.media[0]).toHaveProperty('times_used');
    const drive = await call('import_drive_folder', {
      brand: 'tools-brand',
      path: 'Social/Photos',
    });
    expect(drive.body.error).toBe('drive_not_connected');
    const { closeGraphics } = await import('../../src/studio/graphics.js');
    await closeGraphics();
  }, 60_000);
});
