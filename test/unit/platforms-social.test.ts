/**
 * Contract tests for Threads (containers → threads_publish), X (v2 chunked media → POST /2/tweets)
 * and LinkedIn Pages (organization author, post listing, share statistics). Fixtures only.
 */
import { describe, expect, it } from 'vitest';
import { LinkedInOrgAdapter } from '../../src/adapters/linkedin-org.js';
import { ThreadsAdapter, TH_RECHECK_MS } from '../../src/adapters/threads.js';
import { idOf } from '../../src/adapters/types.js';
import { XAdapter, X_RECHECK_MS, X_SEGMENT } from '../../src/adapters/x.js';
import { image, json, rejection, request, video } from '../adapter-req.js';
import { fixture, graphErr, type Call } from '../fake-fetch.js';

describe('Threads adapter', () => {
  function th(state: { status: string; order?: string[] }) {
    let n = 0;
    return fixture([
      [
        'POST /U1/threads',
        () => {
          n += 1;
          return { id: `C${n}` };
        },
      ],
      ['GET /C1', () => ({ status: state.status, error_message: 'bad ratio' })],
      ['GET /C3', () => ({ status: state.status })],
      [
        'POST /U1/threads_publish',
        () => {
          state.order?.push('call');
          return { id: 'POST1' };
        },
      ],
      ['GET /POST1', () => ({ permalink: 'https://www.threads.com/@b/post/X' })],
    ]);
  }

  it('posts text through a container, then publishes after the checkpoint', async () => {
    const state: { status: string; order?: string[] } = { status: 'FINISHED' };
    const { calls, fetchFn } = th(state);
    const r = request({ caption: 'Hello Threads' }, [], {}, { remoteId: 'U1' });
    state.order = r.order;
    const out = await new ThreadsAdapter(fetchFn).publish(r);
    expect(calls[0]!.url.href).toBe('https://graph.threads.com/v1.0/U1/threads');
    expect(calls[0]!.body).toEqual({ media_type: 'TEXT', text: 'Hello Threads' });
    expect(calls[0]!.headers.get('authorization')).toBe('Bearer tok');
    expect(calls[2]!.body).toEqual({ creation_id: 'C1' });
    expect(r.order.indexOf('save:publish_call_at')).toBeLessThan(r.order.indexOf('call'));
    expect(r.order.indexOf('save:publish_call_at')).toBeGreaterThanOrEqual(0);
    expect(out).toEqual({ remoteId: 'POST1', url: 'https://www.threads.com/@b/post/X' });
  });

  it('builds image, video and carousel containers, reusing children saved earlier', async () => {
    const { calls, fetchFn } = th({ status: 'FINISHED' });
    const a = new ThreadsAdapter(fetchFn);
    await a.publish(
      request({ caption: 'One', alt_text: 'A cat' }, [image()], {}, { remoteId: 'U1' }),
    );
    expect(calls[0]!.body).toEqual({
      media_type: 'IMAGE',
      image_url: 'https://media.test/r/m0.jpg',
      text: 'One',
      alt_text: 'A cat',
    });
    const v = th({ status: 'FINISHED' });
    await new ThreadsAdapter(v.fetchFn).publish(
      request({ caption: 'Clip' }, [video(10)], {}, { remoteId: 'U1' }),
    );
    expect(v.calls[0]!.body).toMatchObject({
      media_type: 'VIDEO',
      video_url: 'https://media.test/r/v1.mp4',
    });
    // Carousel: child 1 was made before a crash; only child 2 and the parent are created.
    const c = th({ status: 'FINISHED' });
    const r = request(
      { caption: 'Both' },
      [image(0), video(10)],
      { child_ids: ['OLD1'] },
      { remoteId: 'U1' },
    );
    await new ThreadsAdapter(c.fetchFn).publish(r).catch(() => undefined);
    const posts = c.calls.filter((x) => x.method === 'POST' && x.url.pathname.endsWith('/threads'));
    expect(posts.map((x) => x.body)).toEqual([
      { media_type: 'VIDEO', video_url: 'https://media.test/r/v1.mp4', is_carousel_item: 'true' },
      { media_type: 'CAROUSEL', children: 'OLD1,C1', text: 'Both' },
    ]);
  });

  it('defers while the container is processing; rebuilds when it expired; fails on ERROR', async () => {
    const state = { status: 'IN_PROGRESS' };
    const { calls, fetchFn } = th(state);
    const a = new ThreadsAdapter(fetchFn);
    const r = request({ caption: 'x' }, [video(10)], {}, { remoteId: 'U1' });
    const d = await rejection(a.publish(r));
    expect([d.kind, d.retryAfterMs]).toEqual(['defer', TH_RECHECK_MS]);
    expect(r.saved.publish_call_at).toBeUndefined();
    const before = calls.length;
    await rejection(a.publish(r));
    expect(calls.slice(before).map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      'GET /v1.0/C1',
    ]);
    state.status = 'EXPIRED';
    expect((await rejection(a.publish(r))).kind).toBe('retryable');
    expect(r.saved.container_id).toBeNull();
    state.status = 'ERROR';
    const bad = request({ caption: 'x' }, [video(10)], { container_id: 'C1' }, { remoteId: 'U1' });
    const e = await rejection(a.publish(bad));
    expect(e.kind).toBe('invalid');
    expect(e.message).toContain('bad ratio');
    state.status = 'IN_PROGRESS';
    const old = request(
      { caption: 'x' },
      [video(10)],
      { container_id: 'C1', container_at: new Date(Date.now() - 3 * 3_600_000).toISOString() },
      { remoteId: 'U1' },
    );
    expect((await rejection(a.publish(old))).message).toContain('2 hours');
  });

  it('reconciles from recent posts and keeps the post when the permalink lookup fails', async () => {
    const now = new Date().toISOString();
    const { fetchFn } = fixture([
      [
        'GET /U1/threads',
        () => ({ data: [{ id: 'P5', text: 'Hello', timestamp: now, permalink: 'https://t/p5' }] }),
      ],
      ['GET /P6', () => graphErr(1, 500)],
    ]);
    const a = new ThreadsAdapter(fetchFn);
    expect(await a.reconcile(request({ caption: 'Hello' }, [], {}, { remoteId: 'U1' }))).toEqual({
      state: 'not_published',
    });
    const r = request({ caption: 'Hello' }, [], { publish_call_at: now }, { remoteId: 'U1' });
    expect(await a.reconcile(r)).toEqual({
      state: 'published',
      result: { remoteId: 'P5', url: 'https://t/p5' },
    });
    expect(
      await a.reconcile(
        request({ caption: 'Bye' }, [], { publish_call_at: now }, { remoteId: 'U1' }),
      ),
    ).toEqual({ state: 'not_published' });
    expect(
      await a.publish(request({ caption: 'x' }, [], { post_id: 'P6' }, { remoteId: 'U1' })),
    ).toEqual({
      remoteId: 'P6',
    });
  });

  it('classifies Graph errors for Threads', async () => {
    for (const [code, status, kind] of [
      [190, 400, 'auth'],
      [10, 403, 'permission'],
      [4, 400, 'rate_limited'],
      [100, 400, 'invalid'],
      [2, 503, 'retryable'],
    ] as const) {
      const { fetchFn } = fixture([['POST /U1/threads', () => graphErr(code, status)]]);
      const e = await rejection(
        new ThreadsAdapter(fetchFn).publish(request({ caption: 'x' }, [], {}, { remoteId: 'U1' })),
      );
      expect(e.kind).toBe(kind);
      expect(e.code).toBe(`threads_${code}`);
    }
  });

  it('deletes, reads insights and checks the profile', async () => {
    const { calls, fetchFn } = fixture([
      ['DELETE /P1', () => new Response(null, { status: 404 })],
      [
        'GET /P1/insights',
        () => ({
          data: [
            { name: 'views', values: [{ value: 40 }] },
            { name: 'likes', total_value: { value: 6 } },
            { name: 'replies', values: [{ value: 2 }] },
            { name: 'reposts', values: [{ value: 1 }] },
            { name: 'quotes', values: [{ value: 1 }] },
          ],
        }),
      ],
      ['GET /me', () => ({ id: 'U1' })],
    ]);
    const a = new ThreadsAdapter(fetchFn);
    const acc = { id: 'a', remoteId: 'U1', token: 'tok', meta: {} };
    await a.delete(acc, 'P1');
    expect(await a.getMetrics(acc, { remoteId: 'P1', kind: 'text' })).toEqual({
      views: 40,
      reactions: 6,
      comments: 2,
      shares: 2,
      raw: { views: 40, likes: 6, replies: 2, reposts: 1, quotes: 1 },
    });
    expect(calls[1]!.url.searchParams.get('metric')).toBe(
      'views,likes,replies,reposts,quotes,shares',
    );
    expect(await a.checkHealth(acc)).toEqual({ ok: true });
    expect(await a.checkHealth({ ...acc, remoteId: 'U2' })).toMatchObject({ ok: false });
  });
});

describe('X adapter', () => {
  function x(state: { processing?: string[]; order?: string[] } = {}) {
    const appends: Call[] = [];
    let n = 0;
    const f = fixture([
      [
        'POST /2/media/upload/initialize',
        () => {
          n += 1;
          return { data: { id: `M${n}` } };
        },
      ],
      [
        'POST /2/media/upload/M1/append',
        (c) => {
          appends.push(c);
          return new Response(null, { status: 204 });
        },
      ],
      ['POST /2/media/upload/M2/append', () => new Response(null, { status: 204 })],
      [
        'POST /2/media/upload/M1/finalize',
        () => ({
          data: {
            id: 'M1',
            ...(state.processing?.length
              ? { processing_info: { state: state.processing[0], check_after_secs: 30 } }
              : {}),
          },
        }),
      ],
      ['POST /2/media/upload/M2/finalize', () => ({ data: { id: 'M2' } })],
      [
        'GET /2/media/upload',
        () => {
          state.processing?.shift();
          return {
            data: state.processing?.length
              ? { processing_info: { state: state.processing[0] } }
              : { processing_info: { state: 'succeeded' } },
          };
        },
      ],
      [
        'POST /2/tweets',
        () => {
          state.order?.push('call');
          return json({ data: { id: 'T1', text: 'x' } }, 201);
        },
      ],
    ]);
    return { ...f, appends };
  }

  it('posts text only after the checkpoint', async () => {
    const r = request({ caption: 'Hello X' }, [], {}, { remoteId: 'U1' });
    const { calls, fetchFn } = x({ order: r.order });
    const out = await new XAdapter(fetchFn).publish(r);
    expect(calls[0]!.body).toEqual({ text: 'Hello X' });
    expect(r.order).toEqual(['save:publish_call_at', 'call', 'save:tweet_id']);
    expect(out).toEqual({ remoteId: 'T1', url: 'https://x.com/i/web/status/T1' });
  });

  it('uploads images and a video in segments with the right categories', async () => {
    const size = X_SEGMENT * 2 + 10;
    const { calls, fetchFn, appends } = x();
    const r = request({ caption: 'Clip' }, [video(size), image()], {}, { remoteId: 'U1' });
    await new XAdapter(fetchFn).publish(r);
    const inits = calls.filter((c) => c.url.pathname.endsWith('/initialize'));
    expect(inits.map((c) => c.body)).toEqual([
      { media_type: 'video/mp4', total_bytes: size, media_category: 'tweet_video' },
      { media_type: 'image/jpeg', total_bytes: 4, media_category: 'tweet_image' },
    ]);
    expect(appends.map((c) => c.body)).toEqual([
      { segment_index: '0', media: `<file:${X_SEGMENT}>` },
      { segment_index: '1', media: `<file:${X_SEGMENT}>` },
      { segment_index: '2', media: '<file:10>' },
    ]);
    expect(calls.at(-1)!.body).toEqual({ text: 'Clip', media: { media_ids: ['M1', 'M2'] } });
  });

  it('defers while X processes a video, then posts without re-uploading', async () => {
    const state = { processing: ['pending', 'in_progress', 'succeeded'] };
    const { calls, fetchFn } = x(state);
    const a = new XAdapter(fetchFn);
    const r = request({ caption: 'v' }, [video(10)], {}, { remoteId: 'U1' });
    const d = await rejection(a.publish(r));
    expect([d.kind, d.retryAfterMs]).toEqual(['defer', 30_000]);
    expect(r.saved.media_0).toMatchObject({ id: 'M1', sent: 1, finalized: true });
    const d2 = await rejection(a.publish(r));
    expect([d2.kind, d2.retryAfterMs]).toEqual(['defer', X_RECHECK_MS]);
    await a.publish(r);
    expect(calls.filter((c) => c.url.pathname.endsWith('/append'))).toHaveLength(1);
    expect(calls.filter((c) => c.url.pathname.endsWith('/initialize'))).toHaveLength(1);
    const status = calls.find((c) => c.method === 'GET')!;
    expect(status.url.searchParams.get('command')).toBe('STATUS');
    expect(status.url.searchParams.get('media_id')).toBe('M1');
  });

  it('fails a failed or overlong processing, and resumes appends from the saved segment', async () => {
    const { fetchFn } = x({ processing: ['failed'] });
    expect(
      (await rejection(new XAdapter(fetchFn).publish(request({ caption: 'v' }, [video(10)])))).kind,
    ).toBe('invalid');
    const slow = x({ processing: ['in_progress', 'in_progress'] });
    const late = request({ caption: 'v' }, [video(10)], {
      media_0: {
        id: 'M1',
        sent: 1,
        finalized: true,
        at: new Date(Date.now() - 3_600_000).toISOString(),
      },
    });
    expect((await rejection(new XAdapter(slow.fetchFn).publish(late))).message).toContain(
      '30 minutes',
    );
    const resume = x();
    const size = X_SEGMENT * 3;
    await new XAdapter(resume.fetchFn).publish(
      request({ caption: 'v' }, [video(size)], { media_0: { id: 'M1', sent: 2 } }),
    );
    expect(resume.appends.map((c) => c.body.segment_index)).toEqual(['2']);
  });

  it('classifies X errors: plan, duplicate, rate limit with reset, auth', async () => {
    const reset = Math.floor(Date.now() / 1000) + 600;
    const cases: Array<[Response, string, RegExp]> = [
      [json({ title: 'Client Forbidden', reason: 'client-not-enrolled' }, 403), 'invalid', /plan/],
      [
        json({ detail: 'You are not allowed to create a Tweet with duplicate content.' }, 403),
        'invalid',
        /identical/,
      ],
      [json({ title: 'Forbidden', detail: 'Forbidden' }, 403), 'permission', /Reconnect/],
      [
        json({ title: 'Too Many Requests' }, 429, { 'x-rate-limit-reset': String(reset) }),
        'rate_limited',
        /resets/,
      ],
      [json({ title: 'Unauthorized' }, 401), 'auth', /Reconnect X/],
      [json({ errors: [{ message: 'text too long' }] }, 400), 'invalid', /rejected/],
    ];
    for (const [res, kind, fix] of cases) {
      const { fetchFn } = fixture([['POST /2/tweets', () => res]]);
      const e = await rejection(new XAdapter(fetchFn).publish(request({ caption: 'x' })));
      expect([e.kind, fix.test(e.fix)]).toEqual([kind, true]);
      if (kind === 'rate_limited') {
        expect(e.retryAfterMs).toBeGreaterThan(500_000);
        expect(e.retryAfterMs).toBeLessThanOrEqual(600_000);
      }
    }
  });

  it('treats a 2xx with no id as unclear (retryable), leaving the checkpoint for reconcile', async () => {
    const { fetchFn } = fixture([['POST /2/tweets', () => json({ data: {} }, 201)]]);
    const r = request({ caption: 'x' });
    expect((await rejection(new XAdapter(fetchFn).publish(r))).kind).toBe('retryable');
    expect(r.saved.publish_call_at).toBeTruthy();
    expect(r.saved.tweet_id).toBeUndefined();
    expect(idOf(42, 'n')).toBe('42');
  });

  it('reconciles ignoring t.co links, deletes, reads metrics and checks the account', async () => {
    const now = new Date().toISOString();
    const { calls, fetchFn } = fixture([
      [
        'GET /2/users/U1/tweets',
        () => ({ data: [{ id: 'T7', text: 'Read this https://t.co/abc', created_at: now }] }),
      ],
      ['DELETE /2/tweets/T7', () => json({ data: { deleted: true } })],
      [
        'GET /2/tweets/T7',
        () => ({
          data: {
            public_metrics: {
              impression_count: 90,
              like_count: 9,
              reply_count: 3,
              retweet_count: 2,
              quote_count: 1,
              bookmark_count: 4,
            },
          },
        }),
      ],
      ['GET /2/users/me', () => ({ data: { id: 'U1' } })],
    ]);
    const a = new XAdapter(fetchFn);
    const r = request(
      { caption: 'Read this https://example.com/long' },
      [],
      { publish_call_at: now },
      { remoteId: 'U1' },
    );
    expect(await a.reconcile(r)).toMatchObject({ state: 'published', result: { remoteId: 'T7' } });
    expect(await a.reconcile(request({ caption: 'x' }, [], {}, { remoteId: 'U1' }))).toEqual({
      state: 'not_published',
    });
    const acc = { id: 'a', remoteId: 'U1', token: 'tok', meta: {} };
    await a.delete(acc, 'T7');
    expect(await a.getMetrics(acc, { remoteId: 'T7', kind: 'text' })).toMatchObject({
      views: 90,
      reactions: 9,
      comments: 3,
      shares: 3,
      saves: 4,
    });
    expect(calls.at(-1)!.url.searchParams.get('tweet.fields')).toBe('public_metrics');
    expect(await a.checkHealth(acc)).toEqual({ ok: true });
    expect(await a.checkHealth({ ...acc, remoteId: 'U9' })).toMatchObject({
      ok: false,
      needsReconnect: true,
    });
  });
});

describe('LinkedIn Pages adapter', () => {
  const ORG = 'urn:li:organization:5';

  it('posts with the organization as author and settles a crash from the page post list', async () => {
    const now = Date.now();
    const { calls, fetchFn } = fixture([
      [
        'POST /rest/posts',
        () => new Response(null, { status: 201, headers: { 'x-restli-id': 'urn:li:share:9' } }),
      ],
      [
        'GET /rest/posts',
        () => ({
          elements: [
            {
              id: 'urn:li:share:8',
              commentary: 'Hiring \\(2 roles\\)',
              createdAt: now - 3_600_000,
            },
            { id: 'urn:li:share:9', commentary: 'Hiring \\(2 roles\\)', createdAt: now },
          ],
        }),
      ],
    ]);
    const a = new LinkedInOrgAdapter('202609', fetchFn);
    const out = await a.publish(
      request({ caption: 'Hiring (2 roles)' }, [], {}, { remoteId: ORG }),
    );
    expect(calls[0]!.body).toMatchObject({ author: ORG, commentary: 'Hiring \\(2 roles\\)' });
    expect(calls[0]!.headers.get('linkedin-version')).toBe('202609');
    expect(out.remoteId).toBe('urn:li:share:9');
    expect(a.platform).toBe('linkedin_org');

    const r = request(
      { caption: 'Hiring (2 roles)' },
      [],
      { publish_call_at: new Date().toISOString() },
      { remoteId: ORG },
    );
    expect(await a.reconcile(r)).toMatchObject({
      state: 'published',
      result: { remoteId: 'urn:li:share:9' },
    });
    const list = calls.find((c) => c.method === 'GET')!;
    expect(list.url.searchParams.get('author')).toBe(ORG);
    expect(list.url.searchParams.get('q')).toBe('author');
    expect(list.headers.get('x-restli-method')).toBe('FINDER');
    expect(
      await a.reconcile(
        request(
          { caption: 'Other' },
          [],
          { publish_call_at: new Date().toISOString() },
          { remoteId: ORG },
        ),
      ),
    ).toEqual({ state: 'not_published' });
    expect(await a.reconcile(request({ caption: 'x' }, [], {}, { remoteId: ORG }))).toEqual({
      state: 'not_published',
    });
  });

  it('reads share statistics with a Rest.li list and maps them', async () => {
    let elements: unknown[] = [
      {
        totalShareStatistics: {
          impressionCount: 300,
          uniqueImpressionsCount: 200,
          likeCount: 12,
          commentCount: 3,
          shareCount: 2,
          clickCount: 15,
          engagement: 0.1,
        },
      },
    ];
    const { calls, fetchFn } = fixture([
      ['GET /rest/organizationalEntityShareStatistics', () => ({ elements })],
    ]);
    const a = new LinkedInOrgAdapter('202609', fetchFn);
    const acc = { id: 'a', remoteId: ORG, token: 'tok', meta: {} };
    expect(await a.getMetrics(acc, { remoteId: 'urn:li:share:9', kind: 'text' })).toMatchObject({
      views: 300,
      reach: 200,
      reactions: 12,
      comments: 3,
      shares: 2,
      clicks: 15,
    });
    expect(calls[0]!.url.search).toContain('shares=List(urn%3Ali%3Ashare%3A9)');
    await a.getMetrics(acc, { remoteId: 'urn:li:ugcPost:7', kind: 'text' });
    expect(calls[1]!.url.search).toContain('ugcPosts=List(urn%3Ali%3AugcPost%3A7)');
    elements = [];
    expect(
      (await rejection(a.getMetrics(acc, { remoteId: 'urn:li:share:9', kind: 'text' }))).kind,
    ).toBe('invalid');
  });

  it('is healthy while the person still holds an admin or content-admin role', async () => {
    let admin: unknown[] = [];
    let content: unknown[] = [{ organization: ORG }];
    let status = 200;
    const { fetchFn } = fixture([
      [
        'GET /rest/organizationAcls',
        (c) =>
          status !== 200
            ? json({ message: 'no' }, status)
            : { elements: c.url.searchParams.get('role') === 'ADMINISTRATOR' ? admin : content },
      ],
    ]);
    const a = new LinkedInOrgAdapter('202609', fetchFn);
    const acc = { id: 'a', remoteId: ORG, token: 'tok', meta: {} };
    expect(await a.checkHealth(acc)).toEqual({ ok: true });
    admin = [{ organizationTarget: ORG }];
    content = [];
    expect(await a.checkHealth(acc)).toEqual({ ok: true });
    admin = [];
    expect(await a.checkHealth(acc)).toMatchObject({ ok: false, needsReconnect: true });
    status = 401;
    expect(await a.checkHealth(acc)).toMatchObject({ ok: false, needsReconnect: true });
  });
});
