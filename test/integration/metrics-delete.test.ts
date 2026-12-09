/**
 * #16 metrics at 1 h / 24 h / 7 d, #17 delete_published_post, #23 token-expiry warnings.
 * Through the MCP client, real Postgres (app + worker roles) and the worker functions.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MockAdapter } from '../../src/adapters/mock.js';
import type { Caller } from '../../src/context.js';
import { ToolError } from '../../src/lib/errors.js';
import { GATES } from '../../src/rules/access.js';
import { deletePublishedPost } from '../../src/services/delete.js';
import { collectDueMetrics } from '../../src/services/metrics.js';
import { checkAccounts } from '../../src/worker/maintenance.js';
import { Publisher } from '../../src/worker/publisher.js';
import { claude, human, makeDeps, seedAccount, type TestDeps } from '../helpers.js';
import { at, connectAs, type TestClient } from '../mcp-client.js';

let deps: TestDeps;
let mcp: TestClient;
let owner: TestClient;
let brandId: string;
let mock: MockAdapter;
const H = 3_600_000;
const T0 = new Date('2026-12-10T06:00:00Z');

async function publishNow(caption: string): Promise<{ postId: string; publishedAt: Date }> {
  const created = await mcp.call('create_post', {
    brand: 'metrics-brand',
    caption,
    targets: ['mock'],
    when: { type: 'now' },
  });
  expect(created.error, created.text).toBe(false);
  await new Publisher(deps.worker, async () => undefined).tick();
  const p = await mcp.call('get_post', {
    brand: 'metrics-brand',
    post_id: String(created.body.post_id),
  });
  expect(p.body.status).toBe('published');
  return { postId: String(created.body.post_id), publishedAt: new Date(deps.clock.now) };
}

beforeAll(async () => {
  deps = await makeDeps();
  deps.clock.now = new Date(T0);
  mcp = await connectAs(deps, claude);
  owner = await connectAs(deps, human);
  const b = await mcp.call('upsert_brand', {
    slug: 'metrics-brand',
    name: 'Metrics Brand',
    timezone: 'Asia/Karachi',
  });
  brandId = String(at(b.body, 'brand', 'brand_id'));
  const pol = await owner.call('set_policy', {
    brand: 'metrics-brand',
    policy: { autonomy: 'full_auto', min_minutes_between_posts: 0, duplicate_window_days: 0 },
  });
  expect(pol.error, pol.text).toBe(false);
  await seedAccount(deps, brandId, 'mock');
  mock = deps.adapters.get('mock') as MockAdapter;
});

afterAll(async () => {
  await mcp.close();
  await owner.close();
  await deps.close();
});

describe('metrics windows (#16)', () => {
  it('reads each window once when it falls due, and get_metrics shows them', async () => {
    deps.clock.now = new Date(T0);
    const { postId, publishedAt } = await publishNow('Metrics post one');
    const at0 = publishedAt.getTime();

    deps.clock.now = new Date(at0 + 30 * 60_000);
    expect(await collectDueMetrics(deps.worker)).toBe(0);

    deps.clock.now = new Date(at0 + H + 1000);
    expect(await collectDueMetrics(deps.worker)).toBe(1);
    expect(await collectDueMetrics(deps.worker)).toBe(0); // settled: never read twice

    deps.clock.now = new Date(at0 + 24 * H + 1000);
    expect(await collectDueMetrics(deps.worker)).toBe(1);
    deps.clock.now = new Date(at0 + 7 * 24 * H + 1000);
    expect(await collectDueMetrics(deps.worker)).toBe(1);

    const m = await mcp.call('get_metrics', { post_id: postId });
    expect(m.error, m.text).toBe(false);
    const w = at(m.body, 'targets', 0, 'windows') as Record<string, Record<string, unknown>>;
    expect(Object.keys(w)).toEqual(['1h', '24h', '7d']);
    for (const k of ['1h', '24h', '7d']) {
      expect(w[k]).toMatchObject({ views: expect.any(Number), reach: expect.any(Number) });
      expect(w[k]!.raw).toMatchObject({ impressions: expect.any(Number) });
    }

    const live = await mcp.call('get_metrics', { post_id: postId, live: true });
    expect(at(live.body, 'targets', 0, 'live')).toMatchObject({ views: expect.any(Number) });
  });

  it('a late worker still reads every window, marked as late', async () => {
    deps.clock.now = new Date(T0.getTime() + 20 * 24 * H);
    const { postId, publishedAt } = await publishNow('Metrics post late');
    deps.clock.now = new Date(publishedAt.getTime() + 8 * 24 * H);
    expect(await collectDueMetrics(deps.worker)).toBe(3);
    const m = await mcp.call('get_metrics', { post_id: postId });
    expect(at(m.body, 'targets', 0, 'windows', '1h', 'late_by_minutes')).toBeGreaterThan(60);
  });

  it('retries a failed reading after 30 minutes, at most 3 times', async () => {
    deps.clock.now = new Date(T0.getTime() + 40 * 24 * H);
    const { postId, publishedAt } = await publishNow('Metrics post gone');
    const target = await deps.owner.query<{ remote_id: string }>(
      'SELECT remote_id FROM post_targets WHERE post_id = $1',
      [postId],
    );
    mock.deleted.push(target.rows[0]!.remote_id); // the platform says the post is gone
    let now = publishedAt.getTime() + H + 1000;
    deps.clock.now = new Date(now);
    expect(await collectDueMetrics(deps.worker)).toBe(1);
    expect(await collectDueMetrics(deps.worker)).toBe(0); // waits 30 minutes
    for (let i = 0; i < 2; i += 1) {
      now += 31 * 60_000;
      deps.clock.now = new Date(now);
      expect(await collectDueMetrics(deps.worker)).toBe(1);
    }
    now += 31 * 60_000;
    deps.clock.now = new Date(now);
    expect(await collectDueMetrics(deps.worker)).toBe(0); // gave up after 3
    const row = await deps.owner.query<{ status: string; attempts: number; error: string }>(
      "SELECT status, attempts, error FROM metrics_snapshots WHERE window_label = '1h' AND target_id = (SELECT id FROM post_targets WHERE post_id = $1)",
      [postId],
    );
    expect(row.rows[0]).toMatchObject({ status: 'error', attempts: 3 });
    const m = await mcp.call('get_metrics', { post_id: postId });
    expect(at(m.body, 'targets', 0, 'windows', '1h')).toMatchObject({ status: 'error' });
  });

  it('a platform without metrics is recorded once as not supported, with the reason and doc link', async () => {
    const saved = mock.capabilities.metrics;
    mock.capabilities.metrics = {
      supported: false,
      reason: 'No analytics API for this kind of account.',
      docUrl: 'https://example.test/docs/analytics',
    };
    try {
      deps.clock.now = new Date(T0.getTime() + 120 * 24 * H);
      const { postId, publishedAt } = await publishNow('Metrics post unsupported');
      deps.clock.now = new Date(publishedAt.getTime() + H + 1000);
      expect(await collectDueMetrics(deps.worker)).toBe(1);
      deps.clock.now = new Date(publishedAt.getTime() + 2 * H);
      expect(await collectDueMetrics(deps.worker)).toBe(0);
      const m = await mcp.call('get_metrics', { post_id: postId });
      expect(at(m.body, 'targets', 0, 'error')).toEqual({
        code: 'not_supported_by_platform',
        message: 'No analytics API for this kind of account.',
        doc_url: 'https://example.test/docs/analytics',
      });
    } finally {
      mock.capabilities.metrics = saved;
    }
  });

  it('draft posts have no metrics; other brands cannot read them', async () => {
    const d = await mcp.call('create_post', {
      brand: 'metrics-brand',
      caption: 'Draft only',
      targets: ['mock'],
      when: { type: 'draft' },
    });
    const m = await mcp.call('get_metrics', { post_id: String(d.body.post_id) });
    expect(at(m.body, 'targets', 0)).toMatchObject({ status: 'draft', metrics: null });
    const outsider = await connectAs(deps, {
      actor: { id: 'outsider@example.com', type: 'human', email: 'outsider@example.com' },
      brandAccess: [],
    });
    const r = await outsider.call('get_metrics', { post_id: String(d.body.post_id) });
    expect(r.error).toBe(true);
    expect(r.body.error).toBe('post_not_found');
    await outsider.close();
  });
});

describe('delete_published_post (#17)', () => {
  let postId: string;

  it('is blocked by policy until a human allows can_delete', async () => {
    deps.clock.now = new Date(T0.getTime() + 160 * 24 * H);
    ({ postId } = await publishNow('Delete me later'));
    const r = await mcp.call('delete_published_post', {
      brand: 'metrics-brand',
      post_id: postId,
      confirm: `DELETE ${postId}`,
    });
    expect(r.error).toBe(true);
    expect(r.body.error).toBe('policy_blocked');
    // Claude cannot loosen it alone: it needs an approval.
    const ask = await mcp.call('set_policy', {
      brand: 'metrics-brand',
      policy: { can_delete: true },
    });
    expect(ask.body).toMatchObject({
      applied: false,
      needs_approval: true,
      loosened: ['can_delete'],
    });
    const ok = await owner.call('set_policy', {
      brand: 'metrics-brand',
      policy: { can_delete: true },
    });
    expect(ok.error, ok.text).toBe(false);
  });

  it('needs the exact confirmation string; dry_run previews', async () => {
    const dry = await mcp.call('delete_published_post', {
      brand: 'metrics-brand',
      post_id: postId,
      dry_run: true,
    });
    expect(dry.body).toMatchObject({
      dry_run: true,
      confirm_with: `DELETE ${postId}`,
      targets: [{ platform: 'mock', will_delete: true }],
    });
    for (const confirm of [undefined, 'yes', `delete ${postId}`, `DELETE ${postId} `]) {
      const r = await mcp.call('delete_published_post', {
        brand: 'metrics-brand',
        post_id: postId,
        ...(confirm === undefined ? {} : { confirm }),
      });
      expect(r.error).toBe(true);
      expect(r.body.error).toBe('confirmation_required');
      expect(String(r.body.fix)).toContain(`DELETE ${postId}`);
    }
    expect(mock.deleted).not.toContain(expect.stringMatching(/./));
  });

  it('deletes once, marks the target and post deleted, audits, and is idempotent', async () => {
    const before = mock.deleted.length;
    const args = {
      brand: 'metrics-brand',
      post_id: postId,
      confirm: `DELETE ${postId}`,
      reason: 'Wrong price in the caption',
      idempotency_key: 'delete-key-0001',
    };
    const r = await mcp.call('delete_published_post', args);
    expect(r.error, r.text).toBe(false);
    expect(r.body).toEqual({ post_id: postId, targets: [{ platform: 'mock', deleted: true }] });
    expect(mock.deleted.length).toBe(before + 1);
    const again = await mcp.call('delete_published_post', args);
    expect(again.body.idempotent_replay).toBe(true);
    expect(mock.deleted.length).toBe(before + 1);
    const p = await mcp.call('get_post', { brand: 'metrics-brand', post_id: postId });
    expect(p.body.status).toBe('deleted');
    expect(at(p.body, 'targets', 0, 'status')).toBe('deleted');
    const audit = await deps.owner.query<{ detail: { reason: string } }>(
      "SELECT detail FROM audit_log WHERE action = 'post.delete' AND result = 'ok' AND brand_id = $1",
      [brandId],
    );
    expect(audit.rows.map((a) => a.detail.reason)).toEqual(['Wrong price in the caption']);
    const none = await mcp.call('delete_published_post', {
      brand: 'metrics-brand',
      post_id: postId,
      confirm: `DELETE ${postId}`,
    });
    expect(none.body.error).toBe('nothing_to_delete');
  });

  it('a brand viewer cannot delete: refused before anything reaches the platform', async () => {
    deps.clock.now = new Date(T0.getTime() + 180 * 24 * H);
    const { postId: id } = await publishNow('Viewer cannot delete this');
    await deps.owner.query(
      "INSERT INTO users (email, created_by) VALUES ('viewer@example.com', 'test') ON CONFLICT DO NOTHING",
    );
    await deps.owner.query(
      "INSERT INTO brand_members (brand_id, user_email, role, created_by) VALUES ($1, 'viewer@example.com', 'viewer', 'test')",
      [brandId],
    );
    const viewer: Caller = {
      actor: { id: 'claude-client-v', type: 'claude', email: 'viewer@example.com', requestId: 'v' },
      brandAccess: 'all',
    };
    const before = mock.deleted.length;
    const e = await deletePublishedPost(deps, viewer, {
      brand: 'metrics-brand',
      post_id: id,
      confirm: `DELETE ${id}`,
    }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ToolError);
    expect((e as ToolError).code).toBe('forbidden');
    expect(mock.deleted.length).toBe(before);
    const p = await mcp.call('get_post', { brand: 'metrics-brand', post_id: id });
    expect(p.body.status).toBe('published');
  });

  it('a platform waiting for API approval is not called', async () => {
    deps.clock.now = new Date(T0.getTime() + 190 * 24 * H);
    const { postId: id } = await publishNow('Gate closed later');
    const gate = GATES.mock!;
    GATES.mock = { level: () => 'awaiting_api_approval', issue: 99 };
    const before = mock.deleted.length;
    try {
      const r = await mcp.call('delete_published_post', {
        brand: 'metrics-brand',
        post_id: id,
        confirm: `DELETE ${id}`,
      });
      expect(r.error, r.text).toBe(false);
      expect(at(r.body, 'targets', 0)).toMatchObject({
        platform: 'mock',
        will_delete: false,
        error: { code: 'awaiting_api_approval' },
      });
      expect(mock.deleted.length).toBe(before);
    } finally {
      GATES.mock = gate;
    }
  });

  it('returns not_supported_by_platform with a doc link where the API cannot delete', async () => {
    const saved = mock.capabilities.delete;
    mock.capabilities.delete = {
      supported: false,
      reason: 'This platform has no delete endpoint for this post type.',
      docUrl: 'https://example.test/docs/delete',
    };
    try {
      deps.clock.now = new Date(T0.getTime() + 200 * 24 * H);
      const { postId: id } = await publishNow('Cannot delete');
      const r = await mcp.call('delete_published_post', {
        brand: 'metrics-brand',
        post_id: id,
        confirm: `DELETE ${id}`,
      });
      expect(r.error, r.text).toBe(false);
      expect(at(r.body, 'targets', 0)).toEqual({
        platform: 'mock',
        will_delete: false,
        error: {
          code: 'not_supported_by_platform',
          message: 'This platform has no delete endpoint for this post type.',
          doc_url: 'https://example.test/docs/delete',
        },
      });
      const p = await mcp.call('get_post', { brand: 'metrics-brand', post_id: id });
      expect(p.body.status).toBe('published');
    } finally {
      mock.capabilities.delete = saved;
    }
  });
});

describe('token expiry warnings (#23)', () => {
  it('warns once, 7 days ahead, for tokens that cannot refresh; a reconnect re-arms it', async () => {
    const accountId = await seedAccount(deps, brandId, 'linkedin', 'urn:li:person:exp');
    const alerts: string[] = [];
    const alert = async (subject: string) => {
      alerts.push(subject);
    };
    // linkedin is not registered in this test server, so only the expiry logic runs.
    const now = new Date('2027-03-01T08:00:00Z');
    deps.clock.now = now;
    const setExpiry = (d: Date) =>
      deps.owner.query(
        'UPDATE accounts SET token_expires_at = $2, last_checked_at = NULL WHERE id = $1',
        [accountId, d],
      );

    await setExpiry(new Date(now.getTime() + 20 * 24 * H));
    await checkAccounts(deps.worker, alert);
    expect(alerts.filter((a) => a.startsWith('linkedin'))).toEqual([]);

    await setExpiry(new Date(now.getTime() + 6 * 24 * H + H));
    await checkAccounts(deps.worker, alert);
    expect(alerts.filter((a) => a.startsWith('linkedin'))).toEqual([
      'linkedin connection expires in 6 days',
    ]);

    deps.clock.now = new Date(now.getTime() + 24 * H);
    await deps.owner.query('UPDATE accounts SET last_checked_at = NULL WHERE id = $1', [accountId]);
    await checkAccounts(deps.worker, alert);
    expect(alerts.filter((a) => a.startsWith('linkedin'))).toHaveLength(1); // once per token

    // Reconnected: a new token that expires in 60 days, later close to expiry again.
    deps.clock.now = new Date(now.getTime() + 54 * 24 * H);
    await setExpiry(new Date(now.getTime() + 60 * 24 * H));
    await checkAccounts(deps.worker, alert);
    expect(alerts.filter((a) => a.startsWith('linkedin'))).toHaveLength(2);
    const list = await mcp.call('list_accounts', { brand: 'metrics-brand' });
    expect(JSON.stringify(list.body)).toMatch(/Token expires in \d days/);
  });
});
