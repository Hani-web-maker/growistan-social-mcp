import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { setPolicy, upsertBrand, setPaused } from '../../src/services/brands.js';
import { importMedia } from '../../src/services/media.js';
import {
  cancelPost,
  createPost,
  getPost,
  listPosts,
  retryTarget,
  updatePost,
  validatePost,
} from '../../src/services/posts.js';
import { setGlobalKill } from '../../src/db/repo.js';
import { Publisher } from '../../src/worker/publisher.js';
import { claude, human, jpeg, makeDeps, seedAccount, type TestDeps } from '../helpers.js';

let deps: TestDeps;
let brandId: string;
let mediaId: string;
const noAlert = async () => undefined;

async function makeBrand(
  slug: string,
  policy: Record<string, unknown> = { autonomy: 'full_auto' },
): Promise<string> {
  const r = await upsertBrand(deps, claude, { slug, name: slug, timezone: 'Asia/Karachi' });
  const id = (r.brand as { brand_id: string }).brand_id;
  await setPolicy(deps, human, id, policy);
  await seedAccount(deps, id, 'mock');
  return id;
}

beforeAll(async () => {
  deps = await makeDeps();
  brandId = await makeBrand('growistan');
  const m = await importMedia(deps, claude, {
    brand: 'growistan',
    source: { type: 'base64', data: (await jpeg()).toString('base64') },
  });
  mediaId = (m.media as Array<{ media_id: string }>)[0]!.media_id;
});
afterAll(async () => deps.close());
beforeEach(() => {
  deps.clock.now = new Date('2026-12-07T09:00:00Z');
});

const base = (over: Record<string, unknown> = {}) => ({
  brand: 'growistan',
  caption: `Unique caption ${Math.random()}`,
  media_ids: [] as string[],
  targets: ['mock'],
  per_platform: {},
  when: { type: 'at' as const, local: '2026-12-08T10:00' },
  ...over,
});

describe('create_post', () => {
  it('schedules a post at Karachi local time in UTC', async () => {
    const r = await createPost(deps, claude, base({ media_ids: [mediaId] }));
    expect(r).toMatchObject({ status: 'scheduled', scheduled_at: '2026-12-08T05:00:00.000Z' });
    expect(r.scheduled_local).toBe('2026-12-08 10:00 Asia/Karachi (UTC+05:00)');
  });

  it('is idempotent: the same call twice gives one post', async () => {
    const input = base({
      idempotency_key: 'key-idem-1',
      when: { type: 'at', local: '2026-12-09T10:00' },
    });
    const [a, b] = await Promise.all([
      createPost(deps, claude, input),
      createPost(deps, claude, input),
    ]);
    expect(a.post_id).toBe(b.post_id);
    const c = await createPost(deps, claude, input);
    expect(c.post_id).toBe(a.post_id);
    expect(c.idempotent_replay).toBe(true);
    const n = await deps.owner.query(
      "SELECT count(*)::int AS n FROM posts WHERE idempotency_key = 'key-idem-1'",
    );
    expect(n.rows[0].n).toBe(1);
  });

  it('rejects an idempotency key reused for a different request', async () => {
    await createPost(
      deps,
      claude,
      base({ idempotency_key: 'key-idem-2', when: { type: 'at', local: '2026-12-10T10:00' } }),
    );
    await expect(
      createPost(deps, claude, base({ idempotency_key: 'key-idem-2', caption: 'different' })),
    ).rejects.toMatchObject({ code: 'idempotency_conflict' });
  });

  it('dry_run saves nothing', async () => {
    const before = await deps.owner.query('SELECT count(*)::int AS n FROM posts');
    const r = await createPost(
      deps,
      claude,
      base({ dry_run: true, when: { type: 'at', local: '2026-12-11T10:00' } }),
    );
    expect(r).toMatchObject({ dry_run: true, would_succeed: true, outcome: 'publish' });
    const after = await deps.owner.query('SELECT count(*)::int AS n FROM posts');
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it('blocks banned words and audits the block', async () => {
    await setPolicy(deps, human, brandId, { banned_words: ['guaranteed'] });
    await expect(
      createPost(
        deps,
        claude,
        base({ caption: 'Results guaranteed!', when: { type: 'at', local: '2026-12-12T10:00' } }),
      ),
    ).rejects.toMatchObject({ code: 'policy_blocked' });
    const a = await deps.owner.query(
      "SELECT result FROM audit_log WHERE action = 'post.create' AND result = 'blocked'",
    );
    expect(a.rowCount).toBeGreaterThan(0);
    await setPolicy(deps, human, brandId, { banned_words: [] });
  });

  it('enforces the daily cap and spacing', async () => {
    const b = await makeBrand('capped', {
      autonomy: 'full_auto',
      max_posts_per_day: { mock: 1 },
      min_minutes_between_posts: 0,
    });
    await createPost(
      deps,
      claude,
      base({ brand: b, when: { type: 'at', local: '2026-12-15T09:00' } }),
    );
    await expect(
      createPost(deps, claude, base({ brand: b, when: { type: 'at', local: '2026-12-15T18:00' } })),
    ).rejects.toMatchObject({ code: 'policy_blocked' });
  });

  it('blocks duplicates of an earlier caption', async () => {
    const caption = 'Our new kitchen project in DHA is complete, see the photos';
    await createPost(
      deps,
      claude,
      base({ caption, when: { type: 'at', local: '2026-12-16T10:00' } }),
    );
    await expect(
      createPost(
        deps,
        claude,
        base({ caption: `${caption}!`, when: { type: 'at', local: '2026-12-17T10:00' } }),
      ),
    ).rejects.toMatchObject({
      code: 'policy_blocked',
      details: { violations: [expect.objectContaining({ code: 'duplicate' })] },
    });
  });

  it('forces regulated brands into approval with a link', async () => {
    const b = await makeBrand('clinic', { autonomy: 'full_auto', regulated: true });
    const r = await createPost(deps, claude, base({ brand: b }));
    expect(r.status).toBe('pending_approval');
    expect(String(r.approval_url)).toMatch(/\/approve\/apv_/);
    const again = await getPost(deps, claude, String(r.post_id));
    expect(again.approval_url).toBe(r.approval_url);
  });

  it('keeps drafts_only brands to drafts', async () => {
    const b = await makeBrand('drafty', { autonomy: 'drafts_only' });
    const r = await createPost(deps, claude, base({ brand: b }));
    expect(r.status).toBe('draft');
  });

  it('refuses to publish when paused or killed, but still saves drafts', async () => {
    const b = await makeBrand('pausy');
    await setPaused(deps, claude, b, true, 'test');
    await expect(createPost(deps, claude, base({ brand: b }))).rejects.toMatchObject({
      code: 'policy_blocked',
    });
    expect(
      (await createPost(deps, claude, base({ brand: b, when: { type: 'draft' } }))).status,
    ).toBe('draft');
    await setPaused(deps, claude, b, false);
    await setGlobalKill(deps.owner, true, 'test');
    await expect(createPost(deps, claude, base({ brand: b }))).rejects.toMatchObject({
      code: 'policy_blocked',
    });
    await setGlobalKill(deps.owner, false, 'test');
  });

  it('returns rule errors with exact fixes and saves nothing', async () => {
    await expect(
      createPost(deps, claude, base({ caption: 'x'.repeat(5001) })),
    ).rejects.toMatchObject({ code: 'validation_failed' });
    const v = await validatePost(deps, claude, base({ caption: 'x'.repeat(5001) }));
    expect(v.ok).toBe(false);
  });
});

describe('tenant isolation', () => {
  it('a caller limited to one brand cannot see or touch another brand', async () => {
    const other = await makeBrand('other-client');
    const p = await createPost(
      deps,
      claude,
      base({ brand: other, when: { type: 'at', local: '2026-12-20T10:00' } }),
    );
    const limited = { ...claude, brandAccess: [brandId] };
    await expect(getPost(deps, limited, String(p.post_id))).rejects.toMatchObject({
      code: 'post_not_found',
    });
    await expect(cancelPost(deps, limited, String(p.post_id))).rejects.toMatchObject({
      code: 'post_not_found',
    });
    await expect(
      listPosts(deps, limited, { brand: 'other-client', limit: 10 }),
    ).rejects.toMatchObject({ code: 'brand_not_found' });
    await expect(
      createPost(deps, limited, base({ brand: 'other-client', media_ids: [mediaId] })),
    ).rejects.toMatchObject({ code: 'brand_not_found' });
  });
  it('media from another brand cannot be attached', async () => {
    await expect(
      createPost(deps, claude, base({ brand: 'other-client', media_ids: [mediaId] })),
    ).rejects.toMatchObject({ code: 'media_not_found' });
  });
});

describe('update, cancel, list', () => {
  it('updates and cancels a scheduled post', async () => {
    const p = await createPost(
      deps,
      claude,
      base({ when: { type: 'at', local: '2026-12-21T10:00' } }),
    );
    const u = await updatePost(deps, claude, {
      post_id: String(p.post_id),
      caption: 'Updated caption text here',
      when: { type: 'at', local: '2026-12-21T12:00' },
    });
    expect(u).toMatchObject({ status: 'scheduled', scheduled_at: '2026-12-21T07:00:00.000Z' });
    const c = await cancelPost(deps, claude, String(p.post_id));
    expect(c.cancelled).toEqual(['mock']);
    expect((await getPost(deps, claude, String(p.post_id))).status).toBe('cancelled');
  });
  it('lists the calendar with a cursor', async () => {
    const r = await listPosts(deps, claude, { brand: 'growistan', limit: 2, to: '2027-01-31' });
    expect((r.posts as unknown[]).length).toBe(2);
    expect(r.next_cursor).toBeTruthy();
    const r2 = await listPosts(deps, claude, {
      brand: 'growistan',
      limit: 2,
      to: '2027-01-31',
      cursor: String(r.next_cursor),
    });
    expect((r2.posts as Array<{ post_id: string }>)[0]!.post_id).not.toBe(
      (r.posts as Array<{ post_id: string }>)[0]!.post_id,
    );
  });
});

describe('worker', () => {
  it('publishes due posts exactly once, even with two workers racing', async () => {
    const b = await makeBrand('worker-a');
    const p = await createPost(
      deps,
      claude,
      base({ brand: b, media_ids: [], when: { type: 'at', local: '2026-12-07T14:05' } }),
    );
    deps.clock.now = new Date('2026-12-07T09:06:00Z');
    const w1 = new Publisher(deps.worker, noAlert, async () => undefined);
    const w2 = new Publisher(deps.worker, noAlert, async () => undefined);
    const before = deps.mock.published.length;
    await Promise.all([w1.tick(), w2.tick(), w1.tick(), w2.tick()]);
    expect(deps.mock.published.length - before).toBe(1);
    const g = await getPost(deps, claude, String(p.post_id));
    expect(g.status).toBe('published');
    expect((g.targets as Array<{ url: string }>)[0]!.url).toMatch(/\/mock\/mock_/);
  });

  it('retries temporary errors at 2, 10, 30 minutes, then fails', async () => {
    const b = await makeBrand('worker-b');
    const p = await createPost(
      deps,
      claude,
      base({ brand: b, caption: 'boom #fail', when: { type: 'now' } }),
    );
    const w = new Publisher(deps.worker, noAlert, async () => undefined);
    const times: string[] = [];
    for (const wait of [0, 2, 10, 30]) {
      deps.clock.now = new Date(deps.clock.now.getTime() + wait * 60_000);
      await w.tick();
      const t = (
        await deps.owner.query(
          'SELECT status, next_attempt_at FROM post_targets WHERE post_id = $1',
          [p.post_id],
        )
      ).rows[0];
      times.push(
        `${t.status}@${t.next_attempt_at ? (new Date(t.next_attempt_at).getTime() - deps.clock.now.getTime()) / 60_000 : '-'}`,
      );
    }
    expect(times).toEqual(['retry_wait@2', 'retry_wait@10', 'retry_wait@30', 'failed@-']);
  });

  it('marks the account for reconnect on auth errors and does not retry', async () => {
    const b = await makeBrand('worker-c');
    const p = await createPost(
      deps,
      claude,
      base({ brand: b, caption: 'x #authfail', when: { type: 'now' } }),
    );
    await new Publisher(deps.worker, noAlert).tick();
    const g = await getPost(deps, claude, String(p.post_id));
    expect((g.targets as Array<{ status: string }>)[0]!.status).toBe('failed');
    const acc = await deps.owner.query(
      "SELECT status FROM accounts WHERE brand_id = $1 AND platform = 'mock'",
      [b],
    );
    expect(acc.rows[0].status).toBe('needs_reconnect');
  });

  it('never publishes more than 6 hours late; retry_post publishes it now', async () => {
    const b = await makeBrand('worker-d');
    const p = await createPost(
      deps,
      claude,
      base({ brand: b, when: { type: 'at', local: '2026-12-07T15:00' } }),
    );
    deps.clock.now = new Date('2026-12-07T16:30:00Z');
    await new Publisher(deps.worker, noAlert).tick();
    const g = await getPost(deps, claude, String(p.post_id));
    expect(g.status).toBe('missed');
    const target = (g.targets as Array<{ target_id: string }>)[0]!.target_id;
    await retryTarget(deps, claude, target);
    await new Publisher(deps.worker, noAlert).tick();
    expect((await getPost(deps, claude, String(p.post_id))).status).toBe('published');
  });

  it('holds posts while the brand is paused and publishes after resume', async () => {
    const b = await makeBrand('worker-e');
    const p = await createPost(deps, claude, base({ brand: b, when: { type: 'now' } }));
    await setPaused(deps, human, b, true, 'client asked');
    await new Publisher(deps.worker, noAlert).tick();
    expect((await getPost(deps, claude, String(p.post_id))).status).toBe('scheduled');
    await expect(setPaused(deps, claude, b, false)).rejects.toMatchObject({ code: 'human_pause' });
    await setPaused(deps, human, b, false);
    deps.clock.now = new Date(deps.clock.now.getTime() + 61_000);
    await new Publisher(deps.worker, noAlert).tick();
    expect((await getPost(deps, claude, String(p.post_id))).status).toBe('published');
  });

  it('after a crash mid-publish it reconciles instead of posting twice', async () => {
    const b = await makeBrand('worker-f');
    const p = await createPost(deps, claude, base({ brand: b, when: { type: 'now' } }));
    // Simulate a worker that sent the publish call and died before recording the result.
    await deps.owner.query(
      `UPDATE post_targets SET status = 'publishing', lease_owner = 'dead', lease_until = $2,
         checkpoint = '{"publish_call_at":"2026-12-07T09:00:00Z"}' WHERE post_id = $1`,
      [p.post_id, new Date(deps.clock.now.getTime() - 1000)],
    );
    const before = deps.mock.published.length;
    await new Publisher(deps.worker, noAlert).tick();
    expect(deps.mock.published.length).toBe(before);
    const g = await getPost(deps, claude, String(p.post_id));
    expect(g.status).toBe('needs_review');
    const target = (g.targets as Array<{ target_id: string; fix: string }>)[0]!;
    expect(target.fix).toMatch(/confirm_not_published/);
    await expect(retryTarget(deps, claude, target.target_id)).rejects.toMatchObject({
      code: 'confirm_required',
    });
    await retryTarget(deps, claude, target.target_id, true);
    await new Publisher(deps.worker, noAlert).tick();
    expect((await getPost(deps, claude, String(p.post_id))).status).toBe('published');
  });

  it('a crash before the publish call is retried safely', async () => {
    const b = await makeBrand('worker-g');
    const p = await createPost(deps, claude, base({ brand: b, when: { type: 'now' } }));
    await deps.owner.query(
      `UPDATE post_targets SET status = 'publishing', lease_owner = 'dead', lease_until = $2 WHERE post_id = $1`,
      [p.post_id, new Date(deps.clock.now.getTime() - 1000)],
    );
    const w = new Publisher(deps.worker, noAlert);
    await w.tick();
    await w.tick();
    expect((await getPost(deps, claude, String(p.post_id))).status).toBe('published');
  });
});

describe('audit log', () => {
  it('is append-only', async () => {
    await expect(deps.owner.query('UPDATE audit_log SET action = $1', ['x'])).rejects.toThrow(
      /append-only/,
    );
    await expect(deps.owner.query('DELETE FROM audit_log')).rejects.toThrow(/append-only/);
  });
});
