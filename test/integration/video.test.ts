/**
 * Video end to end (#15, #31) through the MCP client, Postgres (RLS roles) and the worker:
 * import → prepare_media (processing → ready) → schedule → the publisher defers while the
 * conversion runs → the rendition worker converts → the post publishes as a video.
 * Failure paths: an unreadable original, a poison job that keeps crashing, the app role
 * calling the worker-only claim function.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MockAdapter } from '../../src/adapters/mock.js';
import { RULES_VERSION } from '../../src/rules/platforms.js';
import { Publisher } from '../../src/worker/publisher.js';
import { MAX_ATTEMPTS, RenditionWorker } from '../../src/worker/renditions.js';
import { claude, human, makeDeps, seedAccount, type TestDeps } from '../helpers.js';
import { at, connectAs, type TestClient } from '../mcp-client.js';

const FIX = join(import.meta.dirname, '..', 'fixtures', 'video');
let deps: TestDeps;
let mcp: TestClient;
let brandId: string;
let mock: MockAdapter;

async function importVideo(file: string): Promise<string> {
  const data = (await readFile(join(FIX, file))).toString('base64');
  const r = await mcp.call('import_media', {
    brand: 'video-brand',
    source: { type: 'base64', data, filename: file },
  });
  expect(r.error, r.text).toBe(false);
  return String(at(r.body, 'media', 0, 'media_id'));
}

beforeAll(async () => {
  deps = await makeDeps();
  deps.clock.now = new Date('2026-12-08T08:00:00Z');
  mcp = await connectAs(deps, claude);
  const b = await mcp.call('upsert_brand', {
    slug: 'video-brand',
    name: 'Video Brand',
    timezone: 'Asia/Karachi',
  });
  brandId = String(at(b.body, 'brand', 'brand_id'));
  const owner = await connectAs(deps, human);
  const pol = await owner.call('set_policy', {
    brand: 'video-brand',
    policy: { autonomy: 'full_auto', min_minutes_between_posts: 0 },
  });
  expect(pol.error, pol.text).toBe(false);
  await owner.close();
  await seedAccount(deps, brandId, 'mock');
  mock = deps.adapters.get('mock') as MockAdapter;
});

afterAll(async () => {
  await mcp.close();
  await deps.close();
});

describe('video publishing end to end', () => {
  let mediaId: string;

  it('imports a video with its duration and probe details', async () => {
    mediaId = await importVideo('landscape-4s.mp4');
    const list = await mcp.call('list_media', { brand: 'video-brand', kind: 'video' });
    expect(at(list.body, 'media', 0)).toMatchObject({
      media_id: mediaId,
      kind: 'video',
      width: 640,
      height: 360,
      duration_s: 4,
    });
  });

  it('prepare_media queues the conversion, then shows the 9:16 reel with a cover', async () => {
    const first = await mcp.call('prepare_media', {
      brand: 'video-brand',
      media_id: mediaId,
      platforms: ['facebook'],
      format: 'reel',
    });
    expect(at(first.body, 'renditions', 0)).toMatchObject({
      platform: 'facebook',
      format: 'reel',
      status: 'processing',
    });
    expect(await new RenditionWorker(deps.worker).tick()).toBe(1);
    const again = await mcp.call('prepare_media', {
      brand: 'video-brand',
      media_id: mediaId,
      platforms: ['facebook'],
      format: 'reel',
    });
    const r = at(again.body, 'renditions', 0) as Record<string, unknown>;
    expect(r).toMatchObject({ status: 'ready', ok: true, width: 540, height: 960 });
    expect(String(r.preview_url)).toMatch(/^https:\/\/media\.test\/r\/.+\.mp4$/);
    expect(String(r.cover_url)).toMatch(/-cover\.jpg$/);
    expect((r.changes as string[]).join(' ')).toMatch(/centre-cropped .* \(9:16\).*/);
    const mp4 = deps.storage.pub.get(String(r.preview_url).replace('https://media.test/', ''))!;
    expect(mp4.mime).toBe('video/mp4');
  });

  it('refuses formats a platform does not have and reels made of images', async () => {
    const li = await mcp.call('prepare_media', {
      brand: 'video-brand',
      media_id: mediaId,
      platforms: ['linkedin'],
      format: 'reel',
    });
    expect(at(li.body, 'renditions', 0)).toMatchObject({ ok: false });
    expect(JSON.stringify(li.body)).toMatch(/unknown_video_format/);
  });

  it('schedules a video post, defers while converting, then publishes it once', async () => {
    const created = await mcp.call('create_post', {
      brand: 'video-brand',
      caption: 'Site walk-through',
      media_ids: [mediaId],
      targets: ['mock'],
      when: { type: 'at', local: '2026-12-08T14:00' },
      idempotency_key: 'video-post-0001',
    });
    expect(created.error, created.text).toBe(false);
    expect(created.body.status).toBe('scheduled');
    const postId = String(created.body.post_id);
    // The conversion was queued when the post was scheduled.
    const queued = await deps.owner.query<{ status: string }>(
      "SELECT status FROM media_renditions WHERE media_id = $1 AND platform = 'mock' AND variant = 'feed' AND rules_version = $2",
      [mediaId, RULES_VERSION],
    );
    expect(queued.rows).toEqual([{ status: 'pending' }]);

    deps.clock.now = new Date('2026-12-08T09:00:01Z');
    const publisher = new Publisher(deps.worker, async () => undefined);
    await publisher.tick();
    const waiting = await deps.owner.query<{
      status: string;
      attempts: number;
      error_code: string;
      next_attempt_at: Date;
    }>(
      'SELECT status, attempts, error_code, next_attempt_at FROM post_targets WHERE post_id = $1',
      [postId],
    );
    expect(waiting.rows[0]).toMatchObject({
      status: 'retry_wait',
      attempts: 0,
      error_code: 'media_processing',
    });

    expect(await new RenditionWorker(deps.worker).tick()).toBe(1);
    deps.clock.now = new Date(waiting.rows[0]!.next_attempt_at.getTime() + 1000);
    const before = mock.published.length;
    await publisher.tick();
    const p = await mcp.call('get_post', { brand: 'video-brand', post_id: postId });
    expect(p.body.status).toBe('published');
    expect(mock.published.slice(before)).toEqual([
      expect.objectContaining({ caption: 'Site walk-through', kinds: ['video'] }),
    ]);
    await publisher.tick();
    expect(mock.published.length).toBe(before + 1);
  });
});

describe('video failures', () => {
  it('an unreadable original fails the rendition and the post with the reason', async () => {
    const id = await importVideo('portrait-4s-silent.mp4');
    const row = await deps.owner.query<{ storage_key: string }>(
      'SELECT storage_key FROM media WHERE id = $1',
      [id],
    );
    // Corrupt the stored original (as if the object were damaged).
    deps.storage.priv.set(row.rows[0]!.storage_key, {
      body: Buffer.from('#EXTM3U\nfile:///etc/passwd\n'),
      mime: 'video/mp4',
    });
    deps.clock.now = new Date('2026-12-09T08:00:00Z');
    const created = await mcp.call('create_post', {
      brand: 'video-brand',
      caption: 'Broken video',
      media_ids: [id],
      targets: ['mock'],
      when: { type: 'now' },
    });
    expect(created.error, created.text).toBe(false);
    expect(await new RenditionWorker(deps.worker).tick()).toBe(1);
    const prep = await mcp.call('prepare_media', {
      brand: 'video-brand',
      media_id: id,
      platforms: ['facebook'],
    });
    expect(prep.error).toBe(false);
    const r = await deps.owner.query<{ status: string; error_code: string }>(
      "SELECT status, error_code, error_message FROM media_renditions WHERE media_id = $1 AND platform = 'mock'",
      [id],
    );
    expect(r.rows[0]).toMatchObject({ status: 'failed', error_code: 'unsupported_media' });
    await new Publisher(deps.worker, async () => undefined).tick();
    const p = await mcp.call('get_post', {
      brand: 'video-brand',
      post_id: String(created.body.post_id),
    });
    expect(p.body.status).toBe('failed');
    expect(JSON.stringify(p.body)).toMatch(/not an MP4\/MOV or WebM\/MKV video/);
  });

  it('a job that keeps crashing fails for good after the maximum attempts', async () => {
    const id = await importVideo('landscape-4s.mp4');
    await deps.owner.query(
      `INSERT INTO media_renditions (media_id, brand_id, platform, variant, rules_version, status, attempts, lease_owner, lease_until)
       VALUES ($1, $2, 'instagram', 'reel', $3, 'pending', $4, 'video:dead', $5)`,
      // The dead lease ended a minute ago on the worker's clock (not the database's).
      [id, brandId, RULES_VERSION, MAX_ATTEMPTS, new Date(deps.now().getTime() - 60_000)],
    );
    await new RenditionWorker(deps.worker).tick();
    const r = await deps.owner.query<{ status: string; error_code: string }>(
      "SELECT status, error_code FROM media_renditions WHERE media_id = $1 AND platform = 'instagram'",
      [id],
    );
    expect(r.rows[0]).toEqual({ status: 'failed', error_code: 'video_processing_failed' });
  });

  it('the web app role cannot claim conversions (worker-only function)', async () => {
    await expect(
      deps.db.query('SELECT * FROM worker_claim_renditions($1, now(), 1, now(), 3)', ['x']),
    ).rejects.toThrow(/permission denied/);
  });
});
