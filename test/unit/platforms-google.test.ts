/**
 * Contract tests for the Google adapters (Business Profile localPosts, YouTube resumable upload).
 * Request shapes follow the official references cited in each adapter; fixtures only.
 */
import { describe, expect, it } from 'vitest';
import { GbpAdapter, googleError } from '../../src/adapters/gbp.js';
import { nextByte, YT_CHUNK, YouTubeAdapter, ytTitle } from '../../src/adapters/youtube.js';
import { image, json, rejection, request, video } from '../adapter-req.js';
import { fixture } from '../fake-fetch.js';

const LOC = 'accounts/1/locations/2';
const POSTS = `POST /v4/${LOC}/localPosts`;
const LIST = `GET /v4/${LOC}/localPosts`;

describe('Google Business Profile adapter', () => {
  const gbpReq = (content = {}, media = [image()], cp = {}) =>
    request({ caption: 'Fresh bread at 7', ...content }, media, cp, {
      remoteId: LOC,
      meta: { language: 'en-GB' },
    });

  it('posts a STANDARD update with a photo and a LEARN_MORE button, after the checkpoint', async () => {
    const r = gbpReq({ link: 'https://shop.test/bread' });
    const { calls, fetchFn } = fixture([
      [
        POSTS,
        () => {
          r.order.push('call');
          return {
            name: `${LOC}/localPosts/P1`,
            searchUrl: 'https://local.google.com/p1',
            state: 'LIVE',
          };
        },
      ],
    ]);
    const out = await new GbpAdapter(fetchFn).publish(r);
    expect(calls[0]!.body).toEqual({
      languageCode: 'en-GB',
      summary: 'Fresh bread at 7',
      topicType: 'STANDARD',
      callToAction: { actionType: 'LEARN_MORE', url: 'https://shop.test/bread' },
      media: [{ mediaFormat: 'PHOTO', sourceUrl: 'https://media.test/r/m0.jpg' }],
    });
    expect(calls[0]!.headers.get('authorization')).toBe('Bearer tok');
    expect(r.order).toEqual(['save:publish_call_at', 'call', 'save:post_name,search_url,state']);
    expect(out).toEqual({ remoteId: `${LOC}/localPosts/P1`, url: 'https://local.google.com/p1' });
    // A retry after success makes no call.
    expect(await new GbpAdapter(fetchFn).publish(r)).toEqual(out);
    expect(calls).toHaveLength(1);
  });

  it('uses the chosen button; CALL needs no link; other buttons do', async () => {
    const { calls, fetchFn } = fixture([[POSTS, () => ({ name: `${LOC}/localPosts/P2` })]]);
    const a = new GbpAdapter(fetchFn);
    await a.publish(gbpReq({ call_to_action: 'CALL' }, []));
    expect(calls[0]!.body.callToAction).toEqual({ actionType: 'CALL' });
    expect(calls[0]!.body.media).toBeUndefined();
    expect(calls[0]!.body.languageCode).toBe('en-GB');
    const e = await rejection(a.publish(gbpReq({ call_to_action: 'BOOK' })));
    expect(e.kind).toBe('invalid');
    expect(e.fix).toContain('CALL');
    expect(calls).toHaveLength(1);
    const noLang = request({ caption: 'x' }, [], {}, { remoteId: LOC });
    await a.publish(noLang);
    expect(calls[1]!.body).toEqual({ languageCode: 'en', summary: 'x', topicType: 'STANDARD' });
  });

  it('reports PROCESSING as a warning and REJECTED or a missing name as errors', async () => {
    let reply: Record<string, unknown> = { name: `${LOC}/localPosts/P3`, state: 'PROCESSING' };
    const { fetchFn } = fixture([[POSTS, () => reply]]);
    const a = new GbpAdapter(fetchFn);
    expect((await a.publish(gbpReq())).warnings?.[0]).toMatch(/reviewing/);
    reply = { name: `${LOC}/localPosts/P4`, state: 'REJECTED' };
    expect((await rejection(a.publish(gbpReq()))).kind).toBe('invalid');
    reply = { state: 'LIVE' };
    const r = gbpReq();
    expect((await rejection(a.publish(r))).kind).toBe('retryable');
    expect(r.saved.post_name).toBeUndefined();
    expect(r.saved.publish_call_at).toBeTruthy();
  });

  it('reconciles exactly from the location post list', async () => {
    const now = new Date().toISOString();
    const old = new Date(Date.now() - 3_600_000).toISOString();
    const { calls, fetchFn } = fixture([
      [
        LIST,
        () => ({
          localPosts: [
            { name: `${LOC}/localPosts/OLD`, summary: 'Fresh bread at 7', createTime: old },
            { name: `${LOC}/localPosts/NEW`, summary: 'Fresh  bread at 7 ', createTime: now },
          ],
        }),
      ],
    ]);
    const a = new GbpAdapter(fetchFn);
    expect(await a.reconcile(gbpReq())).toEqual({ state: 'not_published' });
    expect(calls).toHaveLength(0);
    const r = gbpReq({}, [], { publish_call_at: now });
    const out = await a.reconcile(r);
    expect(out).toMatchObject({
      state: 'published',
      result: { remoteId: `${LOC}/localPosts/NEW` },
    });
    expect(calls[0]!.url.searchParams.get('pageSize')).toBe('20');
    expect(r.saved.post_name).toBe(`${LOC}/localPosts/NEW`);
    const miss = gbpReq({ caption: 'Something else' }, [], { publish_call_at: now });
    expect(await a.reconcile(miss)).toEqual({ state: 'not_published' });
  });

  it('deletes only posts of the same location; 404 is done', async () => {
    let status = 200;
    const { calls, fetchFn } = fixture([
      [`DELETE /v4/${LOC}/localPosts/P1`, () => new Response('{}', { status })],
    ]);
    const a = new GbpAdapter(fetchFn);
    const acc = { id: 'a', remoteId: LOC, token: 'tok', meta: {} };
    await a.delete(acc, `${LOC}/localPosts/P1`);
    status = 404;
    await a.delete(acc, `${LOC}/localPosts/P1`);
    status = 500;
    expect((await rejection(a.delete(acc, `${LOC}/localPosts/P1`))).kind).toBe('retryable');
    expect((await rejection(a.delete(acc, 'accounts/9/locations/9/localPosts/P1'))).kind).toBe(
      'invalid',
    );
    expect(calls).toHaveLength(3);
    expect(a.capabilities.metrics.supported).toBe(false);
  });

  it('classifies Google errors with fixes', () => {
    const quota = googleError(
      'YouTube',
      403,
      { error: { message: 'quota', details: [{ reason: 'quotaExceeded' }] } },
      'YouTube upload',
      'reconnect',
    );
    expect(quota.kind).toBe('rate_limited');
    expect(quota.retryAfterMs).toBe(3 * 3_600_000);
    const off = googleError(
      'Google Business Profile',
      403,
      { error: { message: 'API has not been used in project 1 before or it is disabled' } },
      'x',
      'reconnect',
    );
    expect(off.kind).toBe('invalid');
    expect(off.fix).toContain('ACTIONS-FOR-HANZALA');
    const auth = googleError('YouTube', 401, { error: { message: 'bad' } }, 'x', 'reconnect now');
    expect(auth.needsReconnect).toBe(true);
    expect(auth.fix).toBe('reconnect now');
    expect(googleError('YouTube', 400, {}, 'x', 'r').fix).toMatch(/rejected/);
    expect(googleError('YouTube', 503, { raw: 'down' }, 'x', 'r').message).toBe('x: down');
  });

  it('checks health by listing one post', async () => {
    let status = 200;
    const { fetchFn } = fixture([[LIST, () => new Response('{}', { status })]]);
    const a = new GbpAdapter(fetchFn);
    const acc = { id: 'a', remoteId: LOC, token: 'tok', meta: {} };
    expect(await a.checkHealth(acc)).toEqual({ ok: true });
    status = 401;
    expect(await a.checkHealth(acc)).toMatchObject({ ok: false, needsReconnect: true });
  });
});

describe('YouTube adapter', () => {
  const SIZE = 2 * YT_CHUNK + 1000;
  const SESSION = 'https://www.googleapis.com/session/abc';

  function yt(state: { have: number; failAt?: number; done?: string }) {
    return fixture([
      [
        'POST /upload/youtube/v3/videos',
        () => new Response('{}', { status: 200, headers: { location: SESSION } }),
      ],
      [
        'PUT /session/abc',
        (c) => {
          const range = c.headers.get('content-range')!;
          if (range.startsWith('bytes */')) {
            if (state.done) return json({ id: state.done });
            return new Response('', {
              status: 308,
              headers: state.have ? { range: `bytes=0-${state.have - 1}` } : {},
            });
          }
          const [, a, b] = /bytes (\d+)-(\d+)\//.exec(range)!;
          expect(Number(a)).toBe(state.have);
          if (state.failAt === Number(a)) {
            state.failAt = undefined;
            return new Response('{}', { status: 503 });
          }
          state.have = Number(b) + 1;
          if (state.have === SIZE) return json({ id: 'VID1' }, 201);
          return new Response('', { status: 308, headers: { range: `bytes=0-${b}` } });
        },
      ],
    ]);
  }

  it('starts a resumable session with title, description and privacy, then uploads in chunks', async () => {
    const state = { have: 0 };
    const { calls, fetchFn } = yt(state);
    const r = request({ caption: 'Kitchen <tour>\nSecond line', privacy: 'unlisted' }, [
      video(SIZE),
    ]);
    const out = await new YouTubeAdapter(fetchFn).publish(r);
    const start = calls[0]!;
    expect(start.url.searchParams.get('uploadType')).toBe('resumable');
    expect(start.url.searchParams.get('part')).toBe('snippet,status');
    expect(start.headers.get('x-upload-content-length')).toBe(String(SIZE));
    expect(start.headers.get('x-upload-content-type')).toBe('video/mp4');
    expect(start.body).toMatchObject({
      snippet: { title: 'Kitchen tour', description: 'Kitchen tour\nSecond line' },
      status: { privacyStatus: 'unlisted', selfDeclaredMadeForKids: false },
    });
    expect(calls.slice(1).map((c) => c.bytes)).toEqual([YT_CHUNK, YT_CHUNK, 1000]);
    expect(out.remoteId).toBe('VID1');
    expect(out.url).toBe('https://www.youtube.com/shorts/VID1'); // vertical
    expect(r.saved).toMatchObject({ upload_url: SESSION, video_id: 'VID1' });
    expect(r.saved.publish_call_at).toBeTruthy();
  });

  it('defaults to public, resumes from the byte YouTube has after a failed chunk, and never re-sends', async () => {
    const state: { have: number; failAt?: number } = { have: 0, failAt: YT_CHUNK };
    const { calls, fetchFn } = yt(state);
    const r = request({ caption: 'Walkthrough' }, [video(SIZE, { width: 1920, height: 1080 })]);
    const a = new YouTubeAdapter(fetchFn);
    expect((await rejection(a.publish(r))).kind).toBe('retryable');
    expect(calls[0]!.body).toMatchObject({ status: { privacyStatus: 'public' } });
    const before = calls.length;
    const out = await a.publish(r);
    // Status probe, then only the remaining two chunks; no second session.
    const resumed = calls.slice(before);
    expect(resumed[0]!.headers.get('content-range')).toBe(`bytes */${SIZE}`);
    expect(resumed.slice(1).map((c) => c.headers.get('content-range'))).toEqual([
      `bytes ${YT_CHUNK}-${2 * YT_CHUNK - 1}/${SIZE}`,
      `bytes ${2 * YT_CHUNK}-${SIZE - 1}/${SIZE}`,
    ]);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    expect(out.url).toBe('https://www.youtube.com/watch?v=VID1');
  });

  it('restarts an expired or day-old session and reconciles by asking the session', async () => {
    const state: { have: number; done?: string } = { have: 0 };
    const { calls, fetchFn } = yt(state);
    const a = new YouTubeAdapter(fetchFn);
    const old = new Date(Date.now() - 25 * 3_600_000).toISOString();
    const r = request({ caption: 'x' }, [video(SIZE)], {
      upload_url: SESSION,
      upload_started_at: old,
    });
    await a.publish(r);
    expect(calls[0]!.method).toBe('POST'); // no probe of the stale session
    // Reconcile: finished session → published; incomplete → not published.
    state.done = 'VID9';
    const rec = request({ caption: 'x' }, [video(SIZE)], { upload_url: SESSION });
    expect(await a.reconcile(rec)).toMatchObject({
      state: 'published',
      result: { remoteId: 'VID9' },
    });
    expect(rec.saved.video_id).toBe('VID9');
    state.done = undefined;
    expect(
      await a.reconcile(request({ caption: 'x' }, [video(SIZE)], { upload_url: SESSION })),
    ).toEqual({ state: 'not_published' });
    expect(await a.reconcile(request({ caption: 'x' }, [video(SIZE)]))).toEqual({
      state: 'not_published',
    });
  });

  it('treats a 404 chunk as an expired session and a 404 probe as gone', async () => {
    let probe = 404;
    const { calls, fetchFn } = fixture([
      [
        'POST /upload/youtube/v3/videos',
        () => new Response('{}', { status: 200, headers: { location: SESSION } }),
      ],
      [
        'PUT /session/abc',
        (c) =>
          c.headers.get('content-range')!.startsWith('bytes */')
            ? new Response('', { status: probe })
            : new Response('{}', { status: 404 }),
      ],
    ]);
    const a = new YouTubeAdapter(fetchFn);
    const r = request({ caption: 'x' }, [video(1000)], {
      upload_url: SESSION,
      upload_started_at: new Date().toISOString(),
    });
    const e = await rejection(a.publish(r));
    expect(e.kind).toBe('retryable');
    expect(calls.map((c) => c.method)).toEqual(['PUT', 'POST', 'PUT']); // probe 404 → new session
    expect(r.saved.upload_url).toBeNull();
    probe = 500;
    expect(
      (
        await rejection(
          a.reconcile(request({ caption: 'x' }, [video(10)], { upload_url: SESSION })),
        )
      ).kind,
    ).toBe('retryable');
  });

  it('refuses anything but one video, and surfaces start errors', async () => {
    const { fetchFn } = fixture([
      [
        'POST /upload/youtube/v3/videos',
        () =>
          json({ error: { message: 'quota', details: [{ reason: 'uploadLimitExceeded' }] } }, 403),
      ],
    ]);
    const a = new YouTubeAdapter(fetchFn);
    expect((await rejection(a.publish(request({ caption: 'x' }, [image()])))).kind).toBe('invalid');
    expect((await rejection(a.publish(request({ caption: 'x' }, [])))).kind).toBe('invalid');
    expect(
      (await rejection(a.publish(request({ caption: 'x' }, [video(10), video(10)])))).kind,
    ).toBe('invalid');
    const e = await rejection(a.publish(request({ caption: 'x' }, [video(10)])));
    expect(e.kind).toBe('rate_limited');
  });

  it('builds titles and parses ranges', () => {
    expect(ytTitle(undefined, '\n  \nFirst <b>line</b>\nmore')).toBe('First bline/b');
    expect(ytTitle('T'.repeat(150), 'x')).toHaveLength(100);
    expect(ytTitle(undefined, '<>')).toBe('Video');
    expect(nextByte('bytes=0-524287')).toBe(524288);
    expect(nextByte(null)).toBe(0);
  });

  it('deletes, reads statistics and checks the channel', async () => {
    let items: unknown[] = [
      { statistics: { viewCount: '10', likeCount: '2', commentCount: '1', favoriteCount: '0' } },
    ];
    let del = 204;
    const { calls, fetchFn } = fixture([
      ['DELETE /youtube/v3/videos', () => new Response(null, { status: del })],
      ['GET /youtube/v3/videos', () => ({ items })],
      ['GET /youtube/v3/channels', () => ({ items: [{ id: 'UC1' }] })],
    ]);
    const a = new YouTubeAdapter(fetchFn);
    const acc = { id: 'a', remoteId: 'UC1', token: 'tok', meta: {} };
    await a.delete(acc, 'VID1');
    expect(calls[0]!.url.searchParams.get('id')).toBe('VID1');
    del = 404;
    await a.delete(acc, 'VID1');
    expect(await a.getMetrics(acc, { remoteId: 'VID1', kind: 'video' })).toEqual({
      views: 10,
      reactions: 2,
      comments: 1,
      raw: { viewCount: 10, likeCount: 2, commentCount: 1, favoriteCount: 0 },
    });
    items = [];
    expect((await rejection(a.getMetrics(acc, { remoteId: 'VID1', kind: 'video' }))).kind).toBe(
      'invalid',
    );
    expect(await a.checkHealth(acc)).toEqual({ ok: true });
    expect(await a.checkHealth({ ...acc, remoteId: 'UC2' })).toMatchObject({
      ok: false,
      needsReconnect: true,
    });
  });
});
