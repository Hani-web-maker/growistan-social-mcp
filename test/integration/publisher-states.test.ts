/**
 * The publish state machine, every exit (#24): a scripted adapter drives each branch of
 * Publisher.process and Publisher.reconcile against real Postgres with the worker role.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AdapterError,
  type AdapterCapabilities,
  type MetricsSnapshot,
  type PlatformAdapter,
  type PublishRequest,
  type PublishResult,
  type ReconcileResult,
} from '../../src/adapters/types.js';
import { AdapterRegistry } from '../../src/adapters/registry.js';
import { ToolError } from '../../src/lib/errors.js';
import { GATES } from '../../src/rules/access.js';
import { setPolicy, upsertBrand } from '../../src/services/brands.js';
import { importMedia } from '../../src/services/media.js';
import { createPost, getPost, retryTarget } from '../../src/services/posts.js';
import { Publisher } from '../../src/worker/publisher.js';
import { RenditionWorker } from '../../src/worker/renditions.js';
import { claude, human, makeDeps, seedAccount, type TestDeps } from '../helpers.js';

type Step = (req: PublishRequest) => Promise<PublishResult>;
type Rec = (req: PublishRequest) => Promise<ReconcileResult>;

/** Registered as 'mock' so the mock platform rules apply; each test scripts its behaviour. */
class ScriptAdapter implements PlatformAdapter {
  readonly platform = 'mock';
  readonly capabilities: AdapterCapabilities = {
    delete: { supported: true },
    metrics: { supported: true },
  };
  onPublish: Step = async () => ({ remoteId: 'x' });
  onReconcile: Rec = async () => ({ state: 'not_published' });
  publish(req: PublishRequest) {
    return this.onPublish(req);
  }
  reconcile(req: PublishRequest) {
    return this.onReconcile(req);
  }
  async delete() {}
  async getMetrics(): Promise<MetricsSnapshot> {
    return { raw: {} };
  }
}

let deps: TestDeps;
const script = new ScriptAdapter();
const noAlert = async () => undefined;
let n = 0;

async function brand(): Promise<string> {
  n += 1;
  const slug = `states-${n}`;
  const r = await upsertBrand(deps, claude, { slug, name: slug, timezone: 'Asia/Karachi' });
  const id = (r.brand as { brand_id: string }).brand_id;
  await setPolicy(deps, human, id, { autonomy: 'full_auto', min_minutes_between_posts: 0 });
  await seedAccount(deps, id, 'mock');
  return slug;
}

async function post(slug: string, caption = `Post ${Math.random()}`): Promise<string> {
  const p = await createPost(deps, claude, {
    brand: slug,
    caption,
    media_ids: [],
    targets: ['mock'],
    per_platform: {},
    when: { type: 'now' },
  });
  return String(p.post_id);
}

async function target(postId: string) {
  const r = await deps.owner.query<{
    status: string;
    error_code: string | null;
    error_message: string | null;
    attempts: number;
    lease_owner: string | null;
    lease_until: Date | null;
    checkpoint: Record<string, unknown>;
    next_attempt_at: Date | null;
  }>('SELECT * FROM post_targets WHERE post_id = $1', [postId]);
  return r.rows[0]!;
}

/** Make the target look like a worker died mid-publish (lease expired). */
async function crashed(postId: string, checkpoint: Record<string, unknown>) {
  await deps.owner.query(
    `UPDATE post_targets SET status = 'publishing', lease_owner = 'dead', lease_until = $2,
       checkpoint = $3 WHERE post_id = $1`,
    [postId, new Date(deps.clock.now.getTime() - 1000), JSON.stringify(checkpoint)],
  );
}

beforeAll(async () => {
  deps = await makeDeps({ registry: new AdapterRegistry().register(script) });
});
afterAll(async () => deps.close());
beforeEach(() => {
  deps.clock.now = new Date('2026-12-07T09:00:00Z');
  script.onPublish = async () => ({ remoteId: 'x' });
  script.onReconcile = async () => ({ state: 'not_published' });
});

describe('publish exits', () => {
  it('published, with adapter warnings kept on the target', async () => {
    const p = await post(await brand());
    script.onPublish = async () => ({
      remoteId: 'R1',
      url: 'https://mock.test/R1',
      warnings: ['first comment failed'],
    });
    await new Publisher(deps.worker, noAlert).tick();
    const t = await target(p);
    expect(t.status).toBe('published');
    expect(t.checkpoint.warnings).toEqual(['first comment failed']);
  });

  it('an account that is no longer active fails with a reconnect fix', async () => {
    const slug = await brand();
    const p = await post(slug);
    await deps.owner.query(
      "UPDATE accounts SET status = 'needs_reconnect' WHERE id = (SELECT account_id FROM post_targets WHERE post_id = $1)",
      [p],
    );
    await new Publisher(deps.worker, noAlert).tick();
    expect(await target(p)).toMatchObject({
      status: 'failed',
      error_code: 'account_needs_reconnect',
    });
  });

  it('a platform switched off on this server fails as platform_disabled', async () => {
    const p = await post(await brand());
    const bare = new Publisher({ ...deps.worker, adapters: new AdapterRegistry() }, noAlert);
    await bare.tick();
    expect(await target(p)).toMatchObject({ status: 'failed', error_code: 'platform_disabled' });
  });

  it('a platform whose access is disabled fails even with its adapter registered', async () => {
    const p = await post(await brand());
    const gate = GATES.mock!;
    GATES.mock = { level: () => 'disabled' };
    try {
      await new Publisher(deps.worker, noAlert).tick();
    } finally {
      GATES.mock = gate;
    }
    expect(await target(p)).toMatchObject({ status: 'failed', error_code: 'platform_disabled' });
  });

  it('a lost lease is left to the new owner (no status written)', async () => {
    const p = await post(await brand());
    script.onPublish = async () => {
      // Another worker took the target over while this one was publishing.
      await deps.owner.query(
        "UPDATE post_targets SET lease_owner = 'other-worker' WHERE post_id = $1",
        [p],
      );
      return { remoteId: 'R2' };
    };
    await new Publisher(deps.worker, noAlert).tick();
    expect(await target(p)).toMatchObject({ status: 'publishing', lease_owner: 'other-worker' });
  });

  it('a ToolError from inside publishing fails the target with its code', async () => {
    const p = await post(await brand());
    script.onPublish = async () => {
      throw new ToolError('media_missing', 'A media file is gone.', 'Re-import it.');
    };
    await new Publisher(deps.worker, noAlert).tick();
    expect(await target(p)).toMatchObject({ status: 'failed', error_code: 'media_missing' });
  });

  it('an unexpected error is retried as internal, never shown with a stack', async () => {
    const p = await post(await brand());
    script.onPublish = async () => {
      throw new TypeError('cannot read x of undefined');
    };
    await new Publisher(deps.worker, noAlert).tick();
    const t = await target(p);
    expect(t.status).toBe('retry_wait');
    expect(t.attempts).toBe(1);
    expect(t.error_message).toBe('Internal error: cannot read x of undefined');
  });

  it('rate limits and defers wait without using an attempt', async () => {
    const p = await post(await brand());
    script.onPublish = async () => {
      throw new AdapterError('rate_limited', 'Slow down.', 'Waits.', 120_000);
    };
    await new Publisher(deps.worker, noAlert).tick();
    let t = await target(p);
    expect(t).toMatchObject({ status: 'retry_wait', attempts: 0, error_code: 'rate_limited' });
    expect(t.next_attempt_at!.getTime() - deps.clock.now.getTime()).toBe(120_000);

    deps.clock.now = new Date(t.next_attempt_at!.getTime() + 1);
    script.onPublish = async () => {
      throw new AdapterError('defer', 'Still processing.', '');
    };
    await new Publisher(deps.worker, noAlert).tick();
    t = await target(p);
    expect(t).toMatchObject({ status: 'retry_wait', attempts: 0, error_code: 'defer' });
    // No retryAfter: the default one-minute wait.
    expect(t.next_attempt_at!.getTime() - deps.clock.now.getTime()).toBe(60_000);
  });
});

describe('what the adapter receives', () => {
  it('a video post: every content field, byte ranges, the cover and the video format', async () => {
    const slug = await brand();
    const data = (
      await readFile(join(import.meta.dirname, '..', 'fixtures', 'video', 'landscape-4s.mp4'))
    ).toString('base64');
    const m = await importMedia(deps, claude, {
      brand: slug,
      source: { type: 'base64', data, filename: 'site.mp4' },
    });
    const mediaId = (m.media as Array<{ media_id: string }>)[0]!.media_id;
    const created = await createPost(deps, claude, {
      brand: slug,
      caption: 'Site walk',
      link: 'https://example.com/site',
      first_comment: 'More soon',
      alt_text: 'A crane on site',
      media_ids: [mediaId],
      targets: ['mock'],
      per_platform: { mock: { title: 'Week 1' } },
      when: { type: 'now' },
    });
    expect(await new RenditionWorker(deps.worker).tick()).toBe(1);
    let seen: PublishRequest | undefined;
    let head = 0;
    let cover = 0;
    script.onPublish = async (req) => {
      seen = req;
      head = (await req.media[0]!.readRange(0, 8)).length;
      cover = (await req.media[0]!.loadCover!()).length;
      return { remoteId: 'V1' };
    };
    await new Publisher(deps.worker, noAlert).tick();
    expect(seen!.content).toMatchObject({
      caption: 'Site walk',
      title: 'Week 1',
      link: 'https://example.com/site',
      first_comment: 'More soon',
      alt_text: 'A crane on site',
      format: 'feed',
    });
    expect(seen!.media[0]).toMatchObject({ kind: 'video', mime: 'video/mp4' });
    expect(seen!.media[0]!.coverUrl).toMatch(/-cover\.jpg$/);
    expect(head).toBe(8);
    expect(cover).toBeGreaterThan(100);
    expect((await getPost(deps, claude, String(created.post_id))).status).toBe('published');
  });

  it('a ToolError without a fix gets the default fix', async () => {
    const p = await post(await brand());
    script.onPublish = async () => {
      throw new ToolError('bad_input', 'Something is wrong with the post.');
    };
    await new Publisher(deps.worker, noAlert).tick();
    const t = await deps.owner.query<{ error_fix: string }>(
      'SELECT error_fix FROM post_targets WHERE post_id = $1',
      [p],
    );
    expect(t.rows[0]!.error_fix).toBe('Fix the post and retry_post.');
  });

  it('losing the lease while recording an error leaves the target to its new owner', async () => {
    const p = await post(await brand());
    script.onPublish = async () => {
      await deps.owner.query(
        "UPDATE post_targets SET lease_owner = 'other-worker' WHERE post_id = $1",
        [p],
      );
      throw new AdapterError('retryable', 'Network blip.', 'Will retry.');
    };
    await new Publisher(deps.worker, noAlert).tick();
    expect(await target(p)).toMatchObject({
      status: 'publishing',
      lease_owner: 'other-worker',
      attempts: 0,
    });
  });
});

describe('a publish call that was sent but never answered', () => {
  /** The target as a retry finds it: due now, the marker saved, no post id. */
  async function sentEarlier(postId: string, extra: Record<string, unknown> = {}) {
    await deps.owner.query(
      `UPDATE post_targets SET status = 'retry_wait', next_attempt_at = $2, attempts = 1,
         checkpoint = $3 WHERE post_id = $1`,
      [
        postId,
        deps.clock.now,
        JSON.stringify({ publish_call_at: '2026-12-07T08:58:00Z', ...extra }),
      ],
    );
  }

  it('asks the platform first and does not post again when it is already live', async () => {
    const p = await post(await brand());
    await sentEarlier(p);
    let published = 0;
    script.onPublish = async () => {
      published += 1;
      return { remoteId: 'DUP' };
    };
    script.onReconcile = async () => ({ state: 'published', result: { remoteId: 'FIRST' } });
    await new Publisher(deps.worker, noAlert).tick();
    expect(published).toBe(0);
    expect(await target(p)).toMatchObject({ status: 'published' });
    const r = await deps.owner.query('SELECT remote_id FROM post_targets WHERE post_id = $1', [p]);
    expect(r.rows[0].remote_id).toBe('FIRST');
  });

  it('sends again only when the platform says it is not there, with the marker cleared first', async () => {
    const p = await post(await brand());
    await sentEarlier(p);
    let markerAtPublish: unknown = 'unset';
    script.onReconcile = async () => ({ state: 'not_published' });
    script.onPublish = async (req) => {
      markerAtPublish = req.checkpoint.publish_call_at;
      return { remoteId: 'ONCE' };
    };
    await new Publisher(deps.worker, noAlert).tick();
    expect(markerAtPublish).toBeNull();
    expect(await target(p)).toMatchObject({ status: 'published' });
  });

  it('cannot tell: needs a human, nothing is sent', async () => {
    const p = await post(await brand());
    await sentEarlier(p);
    let published = 0;
    script.onPublish = async () => {
      published += 1;
      return { remoteId: 'DUP' };
    };
    script.onReconcile = async () => ({ state: 'unknown', reason: 'Not found yet.' });
    await new Publisher(deps.worker, noAlert).tick();
    expect(published).toBe(0);
    expect(await target(p)).toMatchObject({
      status: 'needs_review',
      error_code: 'outcome_unknown',
    });
  });

  it('a failed target retried by hand is checked the same way', async () => {
    const slug = await brand();
    const p = await post(slug);
    await deps.owner.query(
      `UPDATE post_targets SET status = 'failed', checkpoint = $2 WHERE post_id = $1`,
      [p, JSON.stringify({ publish_call_at: '2026-12-07T08:58:00Z' })],
    );
    const t = await deps.owner.query<{ id: string }>(
      'SELECT id FROM post_targets WHERE post_id = $1',
      [p],
    );
    await retryTarget(deps, claude, t.rows[0]!.id);
    let reconciled = 0;
    script.onReconcile = async () => {
      reconciled += 1;
      return { state: 'published', result: { remoteId: 'FIRST' } };
    };
    await new Publisher(deps.worker, noAlert).tick();
    expect(reconciled).toBe(1);
    expect(await target(p)).toMatchObject({ status: 'published' });
  });

  it('a partial upload does not escape the 6-hour rule; a sent publish does', async () => {
    const late = new Date(deps.clock.now.getTime() - 3 * 86_400_000);
    const partial = await post(await brand());
    const sent = await post(await brand());
    for (const [id, cp] of [
      [partial, { photo_ids: ['P1', 'P2'] }],
      [sent, { publish_call_at: late.toISOString() }],
    ] as const)
      await deps.owner.query(
        `UPDATE post_targets SET status = 'scheduled', scheduled_at = $2, next_attempt_at = $2,
           checkpoint = $3 WHERE post_id = $1`,
        [id, late, JSON.stringify(cp)],
      );
    script.onReconcile = async () => ({ state: 'published', result: { remoteId: 'R' } });
    await new Publisher(deps.worker, noAlert).tick();
    expect(await target(partial)).toMatchObject({ status: 'missed' });
    expect(await target(sent)).toMatchObject({ status: 'published' });
  });
});

describe('reconcile exits', () => {
  it('confirms a post that did go out, without publishing again', async () => {
    const p = await post(await brand());
    await crashed(p, { publish_call_at: '2026-12-07T08:59:00Z' });
    let published = 0;
    script.onPublish = async () => {
      published += 1;
      return { remoteId: 'never' };
    };
    script.onReconcile = async () => ({ state: 'published', result: { remoteId: 'FOUND' } });
    await new Publisher(deps.worker, noAlert).tick();
    expect(published).toBe(0);
    expect((await getPost(deps, claude, p)).status).toBe('published');
  });

  it('retries a publish that never left, counting an attempt, and publishes it once', async () => {
    const p = await post(await brand());
    await crashed(p, {});
    let published = 0;
    script.onPublish = async () => {
      published += 1;
      return { remoteId: 'R3' };
    };
    // One tick: reconcile frees the target (not published) and the same pass publishes it.
    await new Publisher(deps.worker, noAlert).tick();
    expect(await target(p)).toMatchObject({ status: 'published', attempts: 1 });
    expect(published).toBe(1);
  });

  it('cannot check when the platform adapter is gone: needs_review', async () => {
    const p = await post(await brand());
    await crashed(p, { publish_call_at: '2026-12-07T08:59:00Z' });
    await new Publisher({ ...deps.worker, adapters: new AdapterRegistry() }, noAlert).tick();
    expect(await target(p)).toMatchObject({
      status: 'needs_review',
      error_code: 'reconcile_impossible',
    });
  });

  it('a failing check releases the lease for two minutes and tries again', async () => {
    const p = await post(await brand());
    await crashed(p, { publish_call_at: '2026-12-07T08:59:00Z' });
    script.onReconcile = async () => {
      throw new Error('platform down');
    };
    await new Publisher(deps.worker, noAlert).tick();
    const t = await target(p);
    expect(t.status).toBe('publishing');
    expect(t.lease_owner).toBeNull();
    expect(t.lease_until!.getTime() - deps.clock.now.getTime()).toBe(120_000);
  });

  it('a lease lost during the check is left alone', async () => {
    const p = await post(await brand());
    await crashed(p, { publish_call_at: '2026-12-07T08:59:00Z' });
    script.onReconcile = async () => {
      await deps.owner.query(
        "UPDATE post_targets SET lease_owner = 'other-worker' WHERE post_id = $1",
        [p],
      );
      return { state: 'not_published' };
    };
    await new Publisher(deps.worker, noAlert).tick();
    expect(await target(p)).toMatchObject({ status: 'publishing', lease_owner: 'other-worker' });
  });
});
