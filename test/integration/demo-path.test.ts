/**
 * The Phase 1 demo path with the real adapters and recorded API shapes (no network):
 * Drive folder "Social/Photos" → latest photo → Facebook Page + Instagram + LinkedIn
 * at 10:00 Asia/Karachi tomorrow → worker → live URLs in get_post.
 * Doubles as the adapter contract tests (request shapes, error classification).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildRegistry } from '../../src/adapters/registry.js';
import { loadConfig } from '../../src/config.js';
import { tx } from '../../src/db/pool.js';
import { upsertAccount } from '../../src/services/accounts.js';
import { setPolicy, upsertBrand } from '../../src/services/brands.js';
import { importMedia } from '../../src/services/media.js';
import { createPost, getPost } from '../../src/services/posts.js';
import { Publisher } from '../../src/worker/publisher.js';
import { claude, human, jpeg, makeDeps, testEnv, type TestDeps, asAdmin } from '../helpers.js';

interface Seen {
  method: string;
  url: URL;
  body: unknown;
  headers: Record<string, string>;
}
type Handler = (s: Seen) => Response | Promise<Response>;

const json = (b: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(b), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

let deps: TestDeps;
let brandId: string;
let photo: Buffer;
const seen: Seen[] = [];
let overrides: Array<{ match: (s: Seen) => boolean; handler: Handler }> = [];

function route(s: Seen): Response | Promise<Response> {
  const o = overrides.find((x) => x.match(s));
  if (o) return o.handler(s);
  const { method, url } = s;
  const p = url.pathname;
  const qq = url.searchParams.get('q') ?? '';
  // ---- Google Drive ----
  if (url.host === 'www.googleapis.com' && p === '/drive/v3/files') {
    if (qq.includes("'root' in parents") && qq.includes("name = 'Social'"))
      return json({ files: [{ id: 'folder_social_1', name: 'Social' }] });
    if (qq.includes("'folder_social_1' in parents") && qq.includes("name = 'Photos'"))
      return json({ files: [{ id: 'folder_photos_1', name: 'Photos' }] });
    if (qq.includes("'folder_photos_1' in parents")) {
      expect(url.searchParams.get('orderBy')).toBe('createdTime desc');
      return json({
        files: [
          {
            id: 'photo_newest_0001',
            name: 'newest.jpg',
            mimeType: 'image/jpeg',
            createdTime: '2026-12-06T10:00:00Z',
          },
        ],
      });
    }
  }
  if (url.host === 'www.googleapis.com' && p === '/drive/v3/files/photo_newest_0001') {
    if (url.searchParams.get('alt') === 'media')
      return new Response(new Uint8Array(photo), { headers: { 'content-type': 'image/jpeg' } });
    return json({ id: 'photo_newest_0001', name: 'newest.jpg', mimeType: 'image/jpeg' });
  }
  // ---- Meta Graph ----
  if (url.host === 'graph.facebook.com') {
    const path = p.replace(/^\/v\d+\.\d+/, '');
    if (method === 'POST' && path === '/PAGE1/photos')
      return json({ id: 'ph1', post_id: 'PAGE1_POST1' });
    if (method === 'GET' && path === '/PAGE1_POST1')
      return json({ permalink_url: 'https://www.facebook.com/growistan/posts/PAGE1_POST1' });
    if (method === 'POST' && path === '/IG1/media') return json({ id: 'CONTAINER1' });
    if (method === 'GET' && path === '/CONTAINER1') return json({ status_code: 'FINISHED' });
    if (method === 'GET' && path === '/IG1/content_publishing_limit')
      return json({ data: [{ quota_usage: 2, config: { quota_total: 50 } }] });
    if (method === 'POST' && path === '/IG1/media_publish') return json({ id: 'IGMEDIA1' });
    if (method === 'GET' && path === '/IGMEDIA1')
      return json({ permalink: 'https://www.instagram.com/p/DEMO1/' });
  }
  // ---- LinkedIn ----
  if (url.host === 'api.linkedin.com') {
    if (
      method === 'POST' &&
      p === '/rest/images' &&
      url.searchParams.get('action') === 'initializeUpload'
    )
      return json({
        value: {
          uploadUrl: 'https://www.linkedin.com/dms-uploads/up1',
          image: 'urn:li:image:IMG1',
        },
      });
    if (method === 'POST' && p === '/rest/posts')
      return new Response(null, { status: 201, headers: { 'x-restli-id': 'urn:li:share:7001' } });
  }
  if (url.host === 'www.linkedin.com' && method === 'PUT' && p === '/dms-uploads/up1')
    return new Response(null, { status: 201 });
  throw new Error(`Unexpected request in test: ${method} ${url}`);
}

const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const headers: Record<string, string> = {};
  new Headers(init?.headers).forEach((v, k) => {
    headers[k] = v;
  });
  let body: unknown = init?.body;
  if (body instanceof URLSearchParams) body = Object.fromEntries(body);
  else if (body instanceof FormData)
    body = Object.fromEntries(
      [...body.entries()].map(([k, v]) => [
        k,
        typeof v === 'string' ? v : `<file ${(v as File).type}>`,
      ]),
    );
  else if (typeof body === 'string' && body.startsWith('{')) body = JSON.parse(body);
  const s: Seen = { method: init?.method ?? 'GET', url, body, headers };
  seen.push(s);
  return route(s);
};

async function account(platform: string, remoteId: string, extra: Record<string, unknown> = {}) {
  return asAdmin(() =>
    tx(deps.db, (c) =>
      upsertAccount(c, deps, {
        brandId,
        platform,
        remoteId,
        displayName: `${platform} acct`,
        token: `tok-${platform}`,
        ...extra,
      }),
    ),
  );
}

beforeAll(async () => {
  photo = await jpeg(1600, 1200, '#aa5533');
  const cfg = loadConfig(testEnv());
  deps = await makeDeps({ fetchFn, registry: buildRegistry(cfg, fetchFn) });
  const r = await upsertBrand(deps, claude, {
    slug: 'growistan-ventures',
    name: 'Growistan Ventures',
    timezone: 'Asia/Karachi',
  });
  brandId = (r.brand as { brand_id: string }).brand_id;
  await setPolicy(deps, human, brandId, { autonomy: 'full_auto' });
  await account('facebook', 'PAGE1');
  await account('instagram', 'IG1');
  await account('linkedin', 'urn:li:person:abc');
  await account('google_drive', 'drive-user', {
    refreshToken: 'refresh-drive',
    tokenExpiresAt: new Date('2030-01-01T00:00:00Z'),
  });
});
afterAll(async () => deps.close());
beforeEach(async () => {
  await deps.owner.query("UPDATE accounts SET status = 'active'");
  seen.length = 0;
  overrides = [];
  deps.clock.now = new Date('2026-12-07T09:00:00Z');
});

async function scheduleDemo(caption: string, day = 8): Promise<string> {
  const d = String(day).padStart(2, '0');
  photo = await jpeg(1600, 1200, `#${(day * 9).toString(16).padStart(2, '0')}5533`);
  deps.clock.now = new Date(`2026-12-${String(day - 1).padStart(2, '0')}T09:00:00Z`);
  const m = await importMedia(deps, claude, {
    brand: 'growistan-ventures',
    source: { type: 'drive_folder', path: 'Social/Photos', pick: 'latest', limit: 1 },
  });
  const mediaId = (m.media as Array<{ media_id: string }>)[0]!.media_id;
  const post = await createPost(deps, claude, {
    brand: 'growistan-ventures',
    caption,
    media_ids: [mediaId],
    targets: ['facebook', 'instagram', 'linkedin'],
    per_platform: {
      instagram: { hashtags: ['growistan'] },
      linkedin: { caption: `${caption} (LinkedIn)` },
    },
    when: { type: 'at', local: `2026-12-${d}T10:00` },
  });
  expect(post.status).toBe('scheduled');
  expect(post.scheduled_at).toBe(`2026-12-${d}T05:00:00.000Z`);
  return String(post.post_id);
}

describe('demo path: Drive → Facebook + Instagram + LinkedIn', () => {
  it('imports the latest Drive photo, publishes at 10:00 Karachi, and returns live URLs', async () => {
    const postId = await scheduleDemo('Demo post one');
    const worker = new Publisher(deps.worker, async () => undefined);

    // Before the time: nothing goes out.
    deps.clock.now = new Date('2026-12-08T04:59:00Z');
    seen.length = 0;
    await worker.tick();
    expect(seen.filter((s) => s.url.host !== 'www.googleapis.com')).toHaveLength(0);

    deps.clock.now = new Date('2026-12-08T05:00:05Z');
    await worker.tick();
    const p = await getPost(deps, claude, postId);
    expect(p.status).toBe('published');
    const urls = Object.fromEntries(
      (p.targets as Array<{ platform: string; url: string; status: string }>).map((t) => [
        t.platform,
        t.url,
      ]),
    );
    expect(urls).toEqual({
      facebook: 'https://www.facebook.com/growistan/posts/PAGE1_POST1',
      instagram: 'https://www.instagram.com/p/DEMO1/',
      linkedin: 'https://www.linkedin.com/feed/update/urn:li:share:7001/',
    });

    // ---- contract checks on what we sent ----
    const fb = seen.find((s) => s.method === 'POST' && s.url.pathname.endsWith('/PAGE1/photos'))!;
    expect(fb.url.pathname).toMatch(/^\/v\d+\.0\/PAGE1\/photos$/);
    expect(fb.headers.authorization).toBe('Bearer tok-facebook');
    expect(fb.body).toMatchObject({
      caption: 'Demo post one',
      published: 'true',
      source: '<file image/jpeg>',
    });
    expect(fb.url.searchParams.get('access_token')).toBeNull(); // token never in URLs

    const igC = seen.find((s) => s.method === 'POST' && s.url.pathname.endsWith('/IG1/media'))!;
    const igBody = igC.body as Record<string, string>;
    expect(igBody.caption).toBe('Demo post one\n\n#growistan');
    expect(igBody.image_url).toMatch(/^https:\/\/media\.test\/.+\.jpg$/);
    const igPub = seen.find((s) => s.url.pathname.endsWith('/IG1/media_publish'))!;
    expect(igPub.body).toEqual({ creation_id: 'CONTAINER1' });

    const liPost = seen.find(
      (s) => s.url.host === 'api.linkedin.com' && s.url.pathname === '/rest/posts',
    )!;
    expect(liPost.headers['linkedin-version']).toMatch(/^\d{6}$/);
    expect(liPost.headers['x-restli-protocol-version']).toBe('2.0.0');
    expect(liPost.body).toMatchObject({
      author: 'urn:li:person:abc',
      commentary: 'Demo post one \\(LinkedIn\\)',
      visibility: 'PUBLIC',
      lifecycleState: 'PUBLISHED',
      content: { media: { id: 'urn:li:image:IMG1' } },
    });
    const upload = seen.find((s) => s.method === 'PUT')!;
    expect(upload.headers['content-type']).toBe('image/jpeg');

    // Exactly once: another tick sends nothing.
    seen.length = 0;
    deps.clock.now = new Date('2026-12-08T05:10:00Z');
    await worker.tick();
    expect(seen).toHaveLength(0);
  });

  it('marks Instagram needs_reconnect on an expired token (code 190) without retrying, others still publish', async () => {
    overrides.push({
      match: (s) => s.url.host === 'graph.facebook.com' && s.url.pathname.endsWith('/IG1/media'),
      handler: () =>
        json(
          {
            error: { message: 'Error validating access token', type: 'OAuthException', code: 190 },
          },
          400,
        ),
    });
    const postId = await scheduleDemo('Demo post two', 10);
    deps.clock.now = new Date('2026-12-10T05:00:05Z');
    await new Publisher(deps.worker, async () => undefined).tick();
    const p = await getPost(deps, claude, postId);
    const byPlatform = Object.fromEntries(
      (p.targets as Array<{ platform: string; status: string }>).map((t) => [t.platform, t.status]),
    );
    expect(byPlatform).toEqual({
      facebook: 'published',
      instagram: 'failed',
      linkedin: 'published',
    });
    expect(p.status).toBe('partially_published');
    const igErr = await deps.owner.query(
      "SELECT attempts, error_message, error_fix FROM post_targets WHERE post_id = $1 AND platform = 'instagram'",
      [postId],
    );
    expect(igErr.rows[0].error_fix).toMatch(/reconnect/i);
    const acc = await deps.owner.query(
      "SELECT status FROM accounts WHERE platform = 'instagram' AND brand_id = $1",
      [brandId],
    );
    try {
      expect(acc.rows[0].status).toBe('needs_reconnect');
    } finally {
      await deps.owner.query("UPDATE accounts SET status = 'active' WHERE platform = 'instagram'");
    }
  });

  it('treats a Graph rate limit (code 4) as rate_limited without consuming an attempt', async () => {
    overrides.push({
      match: (s) => s.url.host === 'graph.facebook.com' && s.url.pathname.endsWith('/PAGE1/photos'),
      handler: () =>
        json({ error: { message: 'Application request limit reached', code: 4 } }, 400),
    });
    const postId = await scheduleDemo('Demo post three', 12);
    deps.clock.now = new Date('2026-12-12T05:00:05Z');
    await new Publisher(deps.worker, async () => undefined).tick();
    const r = await deps.owner.query(
      "SELECT status, attempts, next_attempt_at FROM post_targets WHERE post_id = $1 AND platform = 'facebook'",
      [postId],
    );
    expect(r.rows[0].status).toBe('retry_wait');
    expect(r.rows[0].attempts).toBe(0);
    expect(new Date(r.rows[0].next_attempt_at).getTime()).toBeGreaterThan(deps.clock.now.getTime());
  });

  it('surfaces a missing Drive folder as a tool error with a fix', async () => {
    overrides.push({
      match: (s) =>
        s.url.host === 'www.googleapis.com' &&
        (s.url.searchParams.get('q') ?? '').includes("name = 'Social'"),
      handler: () => json({ files: [] }),
    });
    await expect(
      importMedia(deps, claude, {
        brand: 'growistan-ventures',
        source: { type: 'drive_folder', path: 'Social/Photos', pick: 'latest', limit: 1 },
      }),
    ).rejects.toMatchObject({ code: 'drive_folder_not_found' });
  });

  it('asks to reconnect Drive when Google rejects the token', async () => {
    overrides.push({
      match: (s) => s.url.host === 'www.googleapis.com',
      handler: () => json({ error: { message: 'Invalid Credentials' } }, 401),
    });
    await expect(
      importMedia(deps, claude, {
        brand: 'growistan-ventures',
        source: { type: 'drive_file', file_id: 'photo_newest_0001' },
      }),
    ).rejects.toMatchObject({ code: 'drive_reconnect' });
  });

  it('LinkedIn: a retired API version fails clearly with the config fix', async () => {
    overrides.push({
      match: (s) => s.url.host === 'api.linkedin.com' && s.url.pathname === '/rest/images',
      handler: () => json({ message: 'Requested version 202301 is not active', status: 426 }, 426),
    });
    const postId = await scheduleDemo('Demo post four', 14);
    deps.clock.now = new Date('2026-12-14T05:00:05Z');
    await new Publisher(deps.worker, async () => undefined).tick();
    const r = await deps.owner.query(
      "SELECT status, error_fix FROM post_targets WHERE post_id = $1 AND platform = 'linkedin'",
      [postId],
    );
    expect(r.rows[0].status).toBe('failed');
    expect(r.rows[0].error_fix).toContain('LINKEDIN_API_VERSION');
  });
});
