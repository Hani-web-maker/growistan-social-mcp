/** Adapter contract tests: request shapes, resumable checkpoints, reconcile and error classification (fixtures only). */
import { describe, expect, it } from 'vitest';
import { LinkedInAdapter, toLittleText } from '../../src/adapters/linkedin.js';
import { FacebookAdapter } from '../../src/adapters/meta/facebook.js';
import { classifyGraph, Graph, graphError } from '../../src/adapters/meta/graph.js';
import { InstagramAdapter } from '../../src/adapters/meta/instagram.js';
import { MockAdapter } from '../../src/adapters/mock.js';
import { AdapterError, httpKind, sameText, type PublishRequest } from '../../src/adapters/types.js';

interface Call {
  method: string;
  url: URL;
  body: Record<string, unknown>;
}
type Route = (c: Call) => unknown;

function fixture(routes: Array<[string, Route]>) {
  const calls: Call[] = [];
  const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    let body: Record<string, unknown> = {};
    if (init?.body instanceof URLSearchParams) body = Object.fromEntries(init.body);
    else if (init?.body instanceof FormData)
      body = Object.fromEntries(
        [...init.body.entries()].map(([k, v]) => [k, typeof v === 'string' ? v : '<file>']),
      );
    else if (typeof init?.body === 'string')
      body = JSON.parse(init.body) as Record<string, unknown>;
    const c = { method, url, body };
    calls.push(c);
    const key = `${method} ${url.pathname.replace(/^\/v\d+\.\d+/, '')}`;
    const r = routes.find(([k]) => k === key);
    if (!r) throw new Error(`unexpected ${key}`);
    const out = r[1](c);
    return out instanceof Response ? out : new Response(JSON.stringify(out), { status: 200 });
  };
  return { calls, fetchFn };
}

const err = (code: number, status = 400, message = 'boom') =>
  new Response(JSON.stringify({ error: { code, message } }), { status });

function req(
  over: Partial<PublishRequest> = {},
  images = 1,
): PublishRequest & { saved: Record<string, unknown> } {
  const saved: Record<string, unknown> = { ...(over.checkpoint ?? {}) };
  return {
    account: { id: 'acc', remoteId: 'R1', token: 'tok', meta: {} },
    content: { caption: 'Hello world #growth' },
    media: Array.from({ length: images }, (_, i) => ({
      mediaId: `m${i}`,
      url: `https://media.test/m${i}.jpg`,
      mime: 'image/jpeg',
      width: 1080,
      height: 1080,
      load: async () => Buffer.from(`img${i}`),
    })),
    attemptStartedAt: new Date('2026-12-08T05:00:00Z'),
    sleep: async () => undefined,
    ...over,
    checkpoint: saved,
    saveCheckpoint: async (p) => {
      Object.assign(saved, p);
    },
    saved,
  };
}

describe('Graph error classification', () => {
  it.each([
    [190, 400, 'auth'],
    [102, 400, 'auth'],
    [10, 400, 'permission'],
    [200, 403, 'permission'],
    [4, 400, 'rate_limited'],
    [17, 400, 'rate_limited'],
    [32, 400, 'rate_limited'],
    [613, 400, 'rate_limited'],
    [9007, 400, 'defer'],
    [1, 500, 'retryable'],
    [2, 503, 'retryable'],
    [100, 400, 'invalid'],
  ])('code %i → %s', (code, status, kind) => {
    expect(classifyGraph(status, { code })).toBe(kind as string);
  });
  it('falls back to HTTP status', () => {
    expect(classifyGraph(401, undefined)).toBe('auth');
    expect(classifyGraph(403, undefined)).toBe('permission');
    expect(classifyGraph(429, undefined)).toBe('rate_limited');
    expect(classifyGraph(502, undefined)).toBe('retryable');
    expect(classifyGraph(408, undefined)).toBe('retryable');
    expect(classifyGraph(400, undefined)).toBe('invalid');
    expect(classifyGraph(400, { code: 999, is_transient: true })).toBe('retryable');
  });
  it('builds errors with fixes and retry hints', () => {
    const e = graphError(
      400,
      { error: { code: 4, message: 'slow down', error_subcode: 2446079 } },
      'Facebook post',
    );
    expect(e.kind).toBe('rate_limited');
    expect(e.message).toBe('Facebook post: slow down (code 4/2446079)');
    expect(e.retryAfterMs).toBe(15 * 60_000);
    expect(graphError(400, { error: { code: 190 } }, 'x').needsReconnect).toBe(true);
    expect(graphError(500, {}, 'x').message).toBe('x: HTTP 500');
  });
  it('maps HTTP status kinds and compares text', () => {
    expect(httpKind(401)).toBe('auth');
    expect(httpKind(403)).toBe('permission');
    expect(httpKind(429)).toBe('rate_limited');
    expect(httpKind(500)).toBe('retryable');
    expect(httpKind(422)).toBe('invalid');
    expect(sameText('Hello  World\n', 'Hello World')).toBe(true);
    expect(sameText('Hello', 'hello')).toBe(false);
    expect(sameText(undefined, 'x')).toBe(false);
  });
});

describe('FacebookAdapter', () => {
  it('posts text with a link to the feed', async () => {
    const f = fixture([
      ['POST /R1/feed', () => ({ id: 'R1_9' })],
      ['GET /R1_9', () => ({ permalink_url: 'https://www.facebook.com/p/9' })],
    ]);
    const r = req({ content: { caption: 'Read this', link: 'https://growistan.com' } }, 0);
    const out = await new FacebookAdapter(new Graph('v26.0', f.fetchFn)).publish(r);
    expect(out).toEqual({ remoteId: 'R1_9', url: 'https://www.facebook.com/p/9' });
    expect(f.calls[0]!.body).toEqual({ message: 'Read this', link: 'https://growistan.com' });
    expect(f.calls[0]!.url.searchParams.get('access_token')).toBeNull();
  });

  it('uploads multiple photos unpublished, resumes from the checkpoint, then attaches them', async () => {
    let n = 0;
    const f = fixture([
      [
        'POST /R1/photos',
        (c) => {
          expect(c.body.published).toBe('false');
          n += 1;
          return { id: `ph${n + 1}` };
        },
      ],
      ['POST /R1/feed', () => ({ id: 'R1_10' })],
      ['GET /R1_10', () => err(100)], // permalink lookup fails: fallback URL
      ['POST /R1_10/comments', () => ({ id: 'cm1' })],
    ]);
    const r = req(
      {
        checkpoint: { photo_ids: ['ph1'] },
        content: { caption: 'Album', first_comment: 'More at growistan.com' },
      },
      3,
    );
    const out = await new FacebookAdapter(new Graph('v26.0', f.fetchFn)).publish(r);
    expect(n).toBe(2); // photo 1 was already uploaded before the crash
    const feed = f.calls.find((c) => c.url.pathname.endsWith('/R1/feed'))!;
    expect(feed.body).toMatchObject({
      message: 'Album',
      'attached_media[0]': '{"media_fbid":"ph1"}',
      'attached_media[2]': '{"media_fbid":"ph3"}',
    });
    expect(out.url).toBe('https://www.facebook.com/R1_10');
    expect(r.saved.first_comment_id).toBe('cm1');
  });

  it('reports a failed first comment as a warning, not a failure', async () => {
    const f = fixture([
      ['POST /R1/photos', () => ({ id: 'ph', post_id: 'R1_11' })],
      ['GET /R1_11', () => ({})],
      ['POST /R1_11/comments', () => err(200, 403, 'no permission')],
    ]);
    const out = await new FacebookAdapter(new Graph('v26.0', f.fetchFn)).publish(
      req({ content: { caption: 'x', first_comment: 'y' } }),
    );
    expect(out.warnings?.[0]).toMatch(/first comment failed/);
  });

  it('refuses an empty post and a missing post id', async () => {
    const fb = new FacebookAdapter(
      new Graph('v26.0', fixture([['POST /R1/feed', () => ({})]]).fetchFn),
    );
    await expect(fb.publish(req({ content: { caption: '' } }, 0))).rejects.toMatchObject({
      kind: 'invalid',
    });
    await expect(fb.publish(req({}, 0))).rejects.toMatchObject({ kind: 'retryable' });
  });

  it('reconciles: done, never sent, found in the feed, captionless unknown, not found', async () => {
    const f = fixture([
      [
        'GET /R1/feed',
        (c) => {
          expect(Number(c.url.searchParams.get('since'))).toBeGreaterThan(0);
          return { data: [{ id: 'R1_5', message: 'Hello world #growth' }] };
        },
      ],
      ['GET /R1_5', () => ({ permalink_url: 'https://fb/5' })],
      ['GET /R1_1', () => ({ permalink_url: 'https://fb/1' })],
    ]);
    const fb = new FacebookAdapter(new Graph('v26.0', f.fetchFn));
    expect(await fb.reconcile(req({ checkpoint: { post_id: 'R1_1' } }))).toMatchObject({
      state: 'published',
      result: { url: 'https://fb/1' },
    });
    expect(await fb.reconcile(req())).toEqual({ state: 'not_published' });
    const sent = req({ checkpoint: { publish_call_at: '2026-12-08T05:00:00Z' } });
    expect(await fb.reconcile(sent)).toMatchObject({
      state: 'published',
      result: { remoteId: 'R1_5' },
    });
    expect(sent.saved.post_id).toBe('R1_5');
    expect(
      await fb.reconcile(
        req({ checkpoint: { publish_call_at: '2026-12-08T05:00:00Z' }, content: { caption: '' } }),
      ),
    ).toMatchObject({ state: 'unknown' });
    expect(
      await fb.reconcile(
        req({
          checkpoint: { publish_call_at: '2026-12-08T05:00:00Z' },
          content: { caption: 'other' },
        }),
      ),
    ).toEqual({ state: 'not_published' });
  });

  it('checks health and deletes', async () => {
    const f = fixture([
      ['GET /R1', () => ({ id: 'R1' })],
      ['GET /BAD', () => err(190, 400, 'expired')],
      ['DELETE /R1_1', () => ({ success: true })],
    ]);
    const fb = new FacebookAdapter(new Graph('v26.0', f.fetchFn));
    expect(await fb.checkHealth({ id: 'a', remoteId: 'R1', token: 't', meta: {} })).toEqual({
      ok: true,
    });
    expect(await fb.checkHealth({ id: 'a', remoteId: 'BAD', token: 't', meta: {} })).toMatchObject({
      ok: false,
      needsReconnect: true,
    });
    await fb.delete({ id: 'a', remoteId: 'R1', token: 't', meta: {} }, 'R1_1');
    expect(f.calls.at(-1)!.method).toBe('DELETE');
  });
});

describe('InstagramAdapter', () => {
  it('publishes a carousel: children, wait, parent, quota, publish, permalink, first comment', async () => {
    let child = 0;
    let polls = 0;
    const f = fixture([
      [
        'POST /R1/media',
        (c) => {
          if (c.body.media_type === 'CAROUSEL') {
            expect(c.body.children).toBe('ch1,ch2');
            expect(c.body.caption).toBe('Hello world #growth');
            return { id: 'PARENT' };
          }
          expect(c.body.is_carousel_item).toBe('true');
          expect(c.body.alt_text).toBe('A photo');
          child += 1;
          return { id: `ch${child}` };
        },
      ],
      ['GET /ch1', () => ({ status_code: 'FINISHED' })],
      ['GET /ch2', () => ({ status_code: 'FINISHED' })],
      [
        'GET /PARENT',
        () => {
          polls += 1;
          return { status_code: polls < 2 ? 'IN_PROGRESS' : 'FINISHED' };
        },
      ],
      ['GET /R1/content_publishing_limit', () => err(1, 500)], // advisory: ignored
      ['POST /R1/media_publish', () => ({ id: 'IGM' })],
      ['GET /IGM', () => ({ permalink: 'https://instagram.com/p/x' })],
      ['POST /IGM/comments', () => ({ id: 'c1' })],
    ]);
    const r = req(
      { content: { caption: 'Hello world #growth', alt_text: 'A photo', first_comment: '#more' } },
      2,
    );
    const out = await new InstagramAdapter(new Graph('v26.0', f.fetchFn)).publish(r);
    expect(out).toEqual({ remoteId: 'IGM', url: 'https://instagram.com/p/x' });
    expect(polls).toBe(2);
    expect(r.saved).toMatchObject({
      container_id: 'PARENT',
      media_id: 'IGM',
      first_comment_id: 'c1',
      child_ids: ['ch1', 'ch2'],
    });
  });

  it('stops when the quota is used up, and fails clearly on a bad container', async () => {
    const quota = fixture([
      ['POST /R1/media', () => ({ id: 'C' })],
      ['GET /C', () => ({ status_code: 'FINISHED' })],
      [
        'GET /R1/content_publishing_limit',
        () => ({ data: [{ quota_usage: 50, config: { quota_total: 50 } }] }),
      ],
    ]);
    await expect(
      new InstagramAdapter(new Graph('v26.0', quota.fetchFn)).publish(req()),
    ).rejects.toMatchObject({ kind: 'rate_limited' });

    const bad = fixture([
      ['POST /R1/media', () => ({ id: 'C' })],
      ['GET /C', () => ({ status_code: 'ERROR' })],
    ]);
    const r = req();
    await expect(
      new InstagramAdapter(new Graph('v26.0', bad.fetchFn)).publish(r),
    ).rejects.toMatchObject({ kind: 'invalid' });
    expect(r.saved.container_id).toBeNull(); // next attempt builds a fresh container
  });

  it('defers while Instagram is still processing', async () => {
    const f = fixture([
      ['POST /R1/media', () => ({ id: 'C' })],
      ['GET /C', () => ({ status_code: 'IN_PROGRESS' })],
    ]);
    await expect(
      new InstagramAdapter(new Graph('v26.0', f.fetchFn)).publish(req()),
    ).rejects.toMatchObject({ kind: 'defer' });
  });

  it('refuses posts without media and responses without ids', async () => {
    const f = fixture([
      ['GET /C', () => ({ status_code: 'FINISHED' })],
      ['GET /R1/content_publishing_limit', () => ({ data: [] })],
      ['POST /R1/media_publish', () => ({})],
    ]);
    const ig = new InstagramAdapter(new Graph('v26.0', f.fetchFn));
    await expect(ig.publish(req({}, 0))).rejects.toMatchObject({ kind: 'invalid' });
    await expect(ig.publish(req({ checkpoint: { container_id: 'C' } }))).rejects.toMatchObject({
      kind: 'retryable',
    });
  });

  it('reconciles via container status and recent media', async () => {
    const f = fixture([
      ['GET /C_PUB', () => ({ status_code: 'PUBLISHED' })],
      ['GET /C_NEW', () => ({ status_code: 'FINISHED' })],
      [
        'GET /R1/media',
        () => ({
          data: [{ id: 'IG5', caption: 'Hello world #growth', timestamp: '2026-12-08T05:00:30Z' }],
        }),
      ],
      ['GET /IG5', () => ({ permalink: 'https://instagram.com/p/5' })],
      ['GET /IG1', () => err(100)],
    ]);
    const ig = new InstagramAdapter(new Graph('v26.0', f.fetchFn));
    expect(await ig.reconcile(req({ checkpoint: { media_id: 'IG1' } }))).toMatchObject({
      state: 'published',
      result: { warnings: [expect.stringMatching(/permalink/)] },
    });
    expect(await ig.reconcile(req())).toEqual({ state: 'not_published' });
    expect(await ig.reconcile(req({ checkpoint: { container_id: 'C_NEW' } }))).toEqual({
      state: 'not_published',
    });
    expect(
      await ig.reconcile(
        req({ checkpoint: { container_id: 'C_PUB', publish_call_at: '2026-12-08T05:00:00Z' } }),
      ),
    ).toMatchObject({ state: 'published', result: { url: 'https://instagram.com/p/5' } });
    expect(
      await ig.reconcile(
        req({ checkpoint: { container_id: 'C_PUB' }, content: { caption: 'something else' } }),
      ),
    ).toMatchObject({ state: 'unknown' });
  });

  it('checks health', async () => {
    const f = fixture([['GET /R1', () => ({ id: 'R1' })]]);
    expect(
      await new InstagramAdapter(new Graph('v26.0', f.fetchFn)).checkHealth!({
        id: 'a',
        remoteId: 'R1',
        token: 't',
        meta: {},
      }),
    ).toEqual({ ok: true });
  });
});

describe('LinkedInAdapter', () => {
  const li = (routes: Array<[string, Route]>) => {
    const f = fixture(routes);
    return { f, a: new LinkedInAdapter('202609', f.fetchFn) };
  };

  it('escapes little text and keeps hashtags', () => {
    expect(toLittleText('Hi (there) #growth_2026 a*b')).toBe(
      'Hi \\(there\\) {hashtag|\\#|growth\\_2026} a\\*b',
    );
    expect(toLittleText('#first and #second.')).toBe(
      '{hashtag|\\#|first} and {hashtag|\\#|second}.',
    );
    expect(toLittleText('price#1 @you')).toBe('price#1 \\@you');
  });

  it('publishes multi-image and article posts, and adds a first comment', async () => {
    let img = 0;
    const { f, a } = li([
      [
        'POST /rest/images',
        () => {
          img += 1;
          return {
            value: { uploadUrl: `https://up.example/${img}`, image: `urn:li:image:${img}` },
          };
        },
      ],
      ['PUT /1', () => new Response(null, { status: 201 })],
      ['PUT /2', () => new Response(null, { status: 201 })],
      [
        'POST /rest/posts',
        () => new Response(null, { status: 201, headers: { 'x-restli-id': 'urn:li:share:9' } }),
      ],
      [
        'POST /rest/socialActions/urn%3Ali%3Ashare%3A9/comments',
        () => new Response(null, { status: 201 }),
      ],
    ]);
    const out = await a.publish(
      req({ content: { caption: 'Two pics', alt_text: 'alt', first_comment: 'Link: x' } }, 2),
    );
    expect(out.url).toBe('https://www.linkedin.com/feed/update/urn:li:share:9/');
    const post = f.calls.find((c) => c.url.pathname === '/rest/posts')!;
    expect(post.body.content).toEqual({
      multiImage: {
        images: [
          { id: 'urn:li:image:1', altText: 'alt' },
          { id: 'urn:li:image:2', altText: 'alt' },
        ],
      },
    });

    const art = li([
      [
        'POST /rest/posts',
        () => new Response(null, { status: 201, headers: { 'x-linkedin-id': 'urn:li:share:10' } }),
      ],
    ]);
    await art.a.publish(
      req({ content: { caption: 'Read', link: 'https://growistan.com/blog' } }, 0),
    );
    expect(art.f.calls[0]!.body.content).toEqual({
      article: { source: 'https://growistan.com/blog', title: 'growistan.com' },
    });
  });

  it('classifies failures', async () => {
    const cases: Array<[number, string]> = [
      [401, 'auth'],
      [403, 'permission'],
      [429, 'rate_limited'],
      [500, 'retryable'],
      [422, 'invalid'],
    ];
    for (const [status, kind] of cases) {
      const { a } = li([
        ['POST /rest/posts', () => new Response(JSON.stringify({ message: 'nope' }), { status })],
      ]);
      await expect(a.publish(req({}, 0))).rejects.toMatchObject({ kind });
    }
    const noId = li([['POST /rest/posts', () => new Response(null, { status: 201 })]]);
    await expect(noId.a.publish(req({}, 0))).rejects.toMatchObject({ kind: 'invalid' });
    const empty = li([]);
    await expect(empty.a.publish(req({ content: { caption: '' } }, 0))).rejects.toMatchObject({
      kind: 'invalid',
    });
    const badInit = li([['POST /rest/images', () => ({})]]);
    await expect(badInit.a.publish(req())).rejects.toBeInstanceOf(AdapterError);
  });

  it('reconciles honestly, deletes, checks health', async () => {
    const { a } = li([
      ['DELETE /rest/posts/urn%3Ali%3Ashare%3A1', () => new Response(null, { status: 404 })],
      [
        'GET /v2/userinfo',
        () => new Response(JSON.stringify({ message: 'expired' }), { status: 401 }),
      ],
    ]);
    expect(await a.reconcile(req({ checkpoint: { post_urn: 'urn:li:share:1' } }))).toMatchObject({
      state: 'published',
    });
    expect(await a.reconcile(req())).toEqual({ state: 'not_published' });
    expect(await a.reconcile(req({ checkpoint: { publish_call_at: 'x' } }))).toMatchObject({
      state: 'unknown',
    });
    await a.delete({ id: 'a', remoteId: 'p', token: 't', meta: {} }, 'urn:li:share:1');
    expect(await a.checkHealth({ id: 'a', remoteId: 'p', token: 't', meta: {} })).toMatchObject({
      ok: false,
      needsReconnect: true,
    });
  });
});

describe('MockAdapter', () => {
  it('publishes, fails on demand and reconciles', async () => {
    const m = new MockAdapter('http://x');
    expect((await m.publish(req())).url).toMatch(/^http:\/\/x\/mock\//);
    await expect(m.publish(req({ content: { caption: '#fail' } }))).rejects.toMatchObject({
      kind: 'retryable',
    });
    await expect(m.publish(req({ content: { caption: '#fatal' } }))).rejects.toMatchObject({
      kind: 'invalid',
    });
    await expect(m.publish(req({ content: { caption: '#authfail' } }))).rejects.toMatchObject({
      kind: 'auth',
    });
  });
});
