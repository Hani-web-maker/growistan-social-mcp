/**
 * Contract tests for TikTok (Direct Post, FILE_UPLOAD) and Pinterest (pins, media upload).
 * Fixtures only; request shapes follow the docs cited in each adapter.
 */
import { describe, expect, it } from 'vitest';
import {
  PinterestAdapter,
  pinTitle,
  PIN_RECHECK_MS,
  streamingMultipart,
} from '../../src/adapters/pinterest.js';
import { chunkPlan, TikTokAdapter, TT_CHUNK, TT_RECHECK_MS } from '../../src/adapters/tiktok.js';
import { image, json, rejection, request, video } from '../adapter-req.js';
import { fixture, type Call } from '../fake-fetch.js';

const MB = 1024 * 1024;

describe('TikTok adapter', () => {
  const OPTS = ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'FOLLOWER_OF_CREATOR', 'SELF_ONLY'];
  const ok = (data: Record<string, unknown>) => ({ data, error: { code: 'ok', message: '' } });

  function tt(state: {
    status?: string;
    ids?: string[];
    failChunk?: number;
    info?: Record<string, unknown>;
    order?: string[];
  }) {
    let n = 0;
    return fixture([
      [
        'POST /v2/post/publish/creator_info/query/',
        () =>
          ok({
            privacy_level_options: OPTS,
            max_video_post_duration_sec: 180,
            comment_disabled: false,
            duet_disabled: false,
            stitch_disabled: false,
            ...state.info,
          }),
      ],
      [
        'POST /v2/post/publish/video/init/',
        () => {
          state.order?.push('call');
          n += 1;
          return ok({
            publish_id: `pub_${n}`,
            upload_url: `https://open-upload.tiktokapis.com/u/${n}`,
          });
        },
      ],
      [
        `PUT /u/1`,
        (c) => {
          const start = Number(/bytes (\d+)-/.exec(c.headers.get('content-range')!)![1]);
          if (state.failChunk === start) {
            state.failChunk = undefined;
            return new Response('{}', { status: 502 });
          }
          return new Response(null, { status: 206 });
        },
      ],
      ['PUT /u/2', () => new Response(null, { status: 201 })],
      [
        'POST /v2/post/publish/status/fetch/',
        () =>
          ok({
            status: state.status ?? 'PUBLISH_COMPLETE',
            publicaly_available_post_id: state.ids ?? [],
            fail_reason: 'file_format_check_failed',
          }),
      ],
    ]);
  }

  it('plans chunks per the media transfer guide', () => {
    expect(chunkPlan(3 * MB)).toEqual({ chunkSize: 3 * MB, count: 1 });
    expect(chunkPlan(7 * MB)).toEqual({ chunkSize: 7 * MB, count: 1 }); // never a chunk > file
    expect(chunkPlan(TT_CHUNK)).toEqual({ chunkSize: TT_CHUNK, count: 1 });
    expect(chunkPlan(25 * MB)).toEqual({ chunkSize: TT_CHUNK, count: 2 }); // last takes 15 MB
  });

  it('posts with the chosen privacy, interactions off by default, after creator_info and a checkpoint', async () => {
    const state = { ids: ['7311'], order: [] as string[] };
    const { calls, fetchFn } = tt(state);
    const size = 25 * MB;
    const r = request({ caption: 'Day one', privacy: 'followers' }, [video(size)]);
    state.order = r.order;
    const out = await new TikTokAdapter(fetchFn, () => true).publish(r);
    expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      'POST /v2/post/publish/creator_info/query/',
      'POST /v2/post/publish/video/init/',
      'PUT /u/1',
      'PUT /u/1',
      'POST /v2/post/publish/status/fetch/',
    ]);
    expect(calls[1]!.body).toEqual({
      post_info: {
        title: 'Day one',
        privacy_level: 'FOLLOWER_OF_CREATOR',
        disable_comment: true,
        disable_duet: true,
        disable_stitch: true,
        video_cover_timestamp_ms: 1000,
      },
      source_info: {
        source: 'FILE_UPLOAD',
        video_size: size,
        chunk_size: TT_CHUNK,
        total_chunk_count: 2,
      },
    });
    expect(calls[2]!.headers.get('content-range')).toBe(`bytes 0-${TT_CHUNK - 1}/${size}`);
    expect(calls[3]!.headers.get('content-range')).toBe(`bytes ${TT_CHUNK}-${size - 1}/${size}`);
    expect(calls.slice(2, 4).map((c) => c.bytes)).toEqual([TT_CHUNK, size - TT_CHUNK]);
    expect(calls[4]!.body).toEqual({ publish_id: 'pub_1' });
    expect(r.order.slice(0, 3)).toEqual([
      'save:publish_call_at',
      'call',
      'save:publish_id,upload_url,upload_url_at,chunks_done,upload_done,privacy',
    ]);
    expect(out).toEqual({ remoteId: '7311' });
  });

  it('turns on only the interactions asked for, and respects what the creator disabled', async () => {
    const { calls, fetchFn } = tt({ ids: ['1'], info: { duet_disabled: true } });
    await new TikTokAdapter(fetchFn, () => true).publish(
      request({ caption: 'x', privacy: 'public', interactions: { comments: true, duet: true } }, [
        video(MB),
      ]),
    );
    expect(calls[1]!.body.post_info).toMatchObject({
      privacy_level: 'PUBLIC_TO_EVERYONE',
      disable_comment: false,
      disable_duet: true,
      disable_stitch: true,
    });
  });

  it('requires a privacy choice, forces SELF_ONLY while unaudited, and checks allowed levels and duration', async () => {
    const { calls, fetchFn } = tt({ info: { privacy_level_options: ['SELF_ONLY'] } });
    const unaudited = new TikTokAdapter(fetchFn, () => false);
    const none = await rejection(unaudited.publish(request({ caption: 'x' }, [video(MB)])));
    expect(none.kind).toBe('invalid');
    expect(none.fix).toContain('per_platform.tiktok.privacy');
    const r = request({ caption: 'x', privacy: 'public' }, [video(MB)]);
    const out = await unaudited.publish(r);
    expect(calls.find((c) => c.url.pathname.endsWith('/init/'))!.body.post_info).toMatchObject({
      privacy_level: 'SELF_ONLY',
    });
    expect(out.warnings?.[0]).toMatch(/private/);
    const audited = new TikTokAdapter(fetchFn, () => true);
    const notAllowed = await rejection(
      audited.publish(request({ caption: 'x', privacy: 'public' }, [video(MB)])),
    );
    expect(notAllowed.message).toContain('SELF_ONLY');
    const long = await rejection(
      audited.publish(
        request({ caption: 'x', privacy: 'private' }, [video(MB, { durationMs: 200_000 })]),
      ),
    );
    expect(long.message).toContain('180 s');
    expect(
      (await rejection(audited.publish(request({ caption: 'x', privacy: 'public' }, [image()]))))
        .kind,
    ).toBe('invalid');
  });

  it('resumes the upload from the last chunk saved, then defers while processing', async () => {
    const state: { status: string; failChunk?: number; ids?: string[] } = {
      status: 'PROCESSING_UPLOAD',
      failChunk: TT_CHUNK,
    };
    const { calls, fetchFn } = tt(state);
    const a = new TikTokAdapter(fetchFn, () => true);
    const r = request({ caption: 'x', privacy: 'private' }, [video(25 * MB)]);
    expect((await rejection(a.publish(r))).kind).toBe('retryable');
    expect(r.saved).toMatchObject({ chunks_done: 1, upload_done: false, publish_id: 'pub_1' });
    const before = calls.length;
    const d = await rejection(a.publish(r));
    expect(d.kind).toBe('defer');
    expect(d.retryAfterMs).toBe(TT_RECHECK_MS);
    expect(
      calls.slice(before).map((c) => c.headers.get('content-range') ?? c.url.pathname),
    ).toEqual([`bytes ${TT_CHUNK}-${25 * MB - 1}/${25 * MB}`, '/v2/post/publish/status/fetch/']);
    // Next check: only the status is asked; complete without a public id (private post).
    state.status = 'PUBLISH_COMPLETE';
    const n = calls.length;
    const out = await a.publish(r);
    expect(calls.slice(n).map((c) => c.url.pathname)).toEqual(['/v2/post/publish/status/fetch/']);
    expect(out.remoteId).toBe('pub_1');
    expect(out.warnings?.[0]).toMatch(/moderation|private/);
  });

  it('re-inits when the upload URL has gone stale, and gives up after two hours of processing', async () => {
    const { calls, fetchFn } = tt({ status: 'PROCESSING_DOWNLOAD' });
    const a = new TikTokAdapter(fetchFn, () => true);
    const stale = new Date(Date.now() - 61 * 60_000).toISOString();
    const r = request({ caption: 'x', privacy: 'private' }, [video(MB)], {
      publish_id: 'pub_0',
      upload_url: 'https://open-upload.tiktokapis.com/u/0',
      upload_url_at: stale,
      chunks_done: 0,
      upload_done: false,
    });
    await rejection(a.publish(r));
    expect(calls.filter((c) => c.url.pathname.endsWith('/init/'))).toHaveLength(1);
    expect(r.saved.publish_id).toBe('pub_1');
    const late = request({ caption: 'x', privacy: 'private' }, [video(MB)], {
      publish_id: 'pub_1',
      upload_url: 'https://open-upload.tiktokapis.com/u/1',
      upload_url_at: new Date().toISOString(),
      upload_done: true,
      publish_call_at: new Date(Date.now() - 3 * 3_600_000).toISOString(),
    });
    const e = await rejection(a.publish(late));
    expect(e.kind).toBe('invalid');
    expect(e.message).toContain('2 hours');
  });

  it('clears the checkpoint when TikTok reports FAILED', async () => {
    const { fetchFn } = tt({ status: 'FAILED' });
    const r = request({ caption: 'x', privacy: 'private' }, [video(MB)]);
    const e = await rejection(new TikTokAdapter(fetchFn, () => true).publish(r));
    expect(e.message).toContain('file_format_check_failed');
    expect(r.saved).toMatchObject({ publish_id: null, upload_done: false, publish_call_at: null });
  });

  it('reconciles from the publish status, never from an incomplete upload', async () => {
    const state = { status: 'PUBLISH_COMPLETE', ids: ['99'] };
    const { calls, fetchFn } = tt(state);
    const a = new TikTokAdapter(fetchFn, () => true);
    expect(await a.reconcile(request({ caption: 'x' }, [video(MB)]))).toEqual({
      state: 'not_published',
    });
    expect(
      await a.reconcile(
        request({ caption: 'x' }, [video(MB)], { publish_id: 'p', upload_done: false }),
      ),
    ).toEqual({ state: 'not_published' });
    expect(calls).toHaveLength(0);
    const r = request({ caption: 'x' }, [video(MB)], { publish_id: 'p', upload_done: true });
    expect(await a.reconcile(r)).toEqual({ state: 'published', result: { remoteId: '99' } });
    expect(r.saved.post_id).toBe('99');
    state.status = 'PROCESSING_DOWNLOAD';
    expect(
      await a.reconcile(
        request({ caption: 'x' }, [video(MB)], { publish_id: 'p', upload_done: true }),
      ),
    ).toEqual({ state: 'not_published' });
  });

  it('classifies TikTok error codes', async () => {
    const cases: Array<[number, string, string]> = [
      [401, 'access_token_invalid', 'auth'],
      [403, 'scope_not_authorized', 'permission'],
      [429, 'rate_limit_exceeded', 'rate_limited'],
      [403, 'spam_risk_too_many_posts', 'rate_limited'],
      [400, 'unaudited_client_can_only_post_to_private_accounts', 'invalid'],
      [500, 'internal_error', 'retryable'],
      [400, 'invalid_params', 'invalid'],
    ];
    for (const [status, code, kind] of cases) {
      const { fetchFn } = fixture([
        [
          'POST /v2/post/publish/creator_info/query/',
          () => json({ data: {}, error: { code, message: code } }, status),
        ],
      ]);
      const e = await rejection(
        new TikTokAdapter(fetchFn, () => true).publish(
          request({ caption: 'x', privacy: 'public' }, [video(MB)]),
        ),
      );
      expect([code, e.kind]).toEqual([code, kind]);
    }
  });

  it('reads metrics, has no delete, and checks health through creator_info', async () => {
    let videos: unknown[] = [
      { id: '99', view_count: 50, like_count: 5, comment_count: 2, share_count: 1 },
    ];
    const { calls, fetchFn } = fixture([
      ['POST /v2/video/query/', () => ok({ videos })],
      [
        'POST /v2/post/publish/creator_info/query/',
        () => json({ error: { code: 'access_token_expired', message: 'expired' } }, 401),
      ],
    ]);
    const a = new TikTokAdapter(fetchFn, () => true);
    const acc = { id: 'a', remoteId: 'open1', token: 'tok', meta: {} };
    expect(await a.getMetrics(acc, { remoteId: '99', kind: 'video' })).toEqual({
      views: 50,
      reactions: 5,
      comments: 2,
      shares: 1,
      raw: { view_count: 50, like_count: 5, comment_count: 2, share_count: 1 },
    });
    expect(calls[0]!.body).toEqual({ filters: { video_ids: ['99'] } });
    expect(calls[0]!.url.searchParams.get('fields')).toContain('view_count');
    videos = [];
    expect((await rejection(a.getMetrics(acc, { remoteId: '99', kind: 'video' }))).kind).toBe(
      'invalid',
    );
    expect(a.capabilities.delete.supported).toBe(false);
    expect(await a.checkHealth(acc)).toMatchObject({ ok: false, needsReconnect: true });
  });
});

describe('Pinterest adapter', () => {
  const SANDBOX = 'https://api-sandbox.pinterest.com/v5';
  const PROD = 'https://api.pinterest.com/v5';

  it('creates an image pin with title, description, link and alt text', async () => {
    let order: string[] = [];
    const { calls, fetchFn } = fixture([
      [
        'POST /v5/pins',
        () => {
          order.push('call');
          return { id: 'PIN1' };
        },
      ],
    ]);
    const r = request(
      {
        caption: 'Summer menu\nFresh salads every day',
        link: 'https://cafe.test/menu',
        alt_text: 'A bowl of salad',
      },
      [image()],
      {},
      { remoteId: 'BOARD1' },
    );
    order = r.order;
    const out = await new PinterestAdapter(fetchFn, () => PROD).publish(r);
    expect(calls[0]!.url.origin).toBe('https://api.pinterest.com');
    expect(calls[0]!.body).toEqual({
      board_id: 'BOARD1',
      title: 'Summer menu',
      description: 'Summer menu\nFresh salads every day',
      link: 'https://cafe.test/menu',
      alt_text: 'A bowl of salad',
      media_source: { source_type: 'image_url', url: 'https://media.test/r/m0.jpg' },
    });
    expect(order).toEqual(['save:publish_call_at', 'call', 'save:pin_id']);
    expect(out).toEqual({ remoteId: 'PIN1', url: 'https://www.pinterest.com/pin/PIN1/' });
  });

  it('uses multiple_image_urls for 2–5 images, and the sandbox until Standard access', async () => {
    const { calls, fetchFn } = fixture([['POST /v5/pins', () => ({ id: 'PIN2' })]]);
    const a = new PinterestAdapter(fetchFn, () => SANDBOX);
    const out = await a.publish(
      request({ caption: 'x'.repeat(900) }, [image(0), image(1)], {}, { remoteId: 'B' }),
    );
    expect(calls[0]!.url.origin).toBe('https://api-sandbox.pinterest.com');
    expect(calls[0]!.body.media_source).toEqual({
      source_type: 'multiple_image_urls',
      items: [{ url: 'https://media.test/r/m0.jpg' }, { url: 'https://media.test/r/m1.jpg' }],
    });
    expect(String(calls[0]!.body.description)).toHaveLength(800);
    expect(String(calls[0]!.body.title)).toHaveLength(100);
    expect(out.url).toBeUndefined();
    expect(out.warnings?.[0]).toMatch(/sandbox/);
    expect(a.capabilities.metrics.supported).toBe(false);
    expect(new PinterestAdapter(fetchFn, () => PROD).capabilities.metrics.supported).toBe(true);
    expect(
      (await rejection(a.publish(request({ caption: 'x' }, [], {}, { remoteId: 'B' })))).kind,
    ).toBe('invalid');
  });

  it('registers and uploads a video once, defers while processing, then pins it', async () => {
    const state = { status: 'processing' };
    const uploads: Call[] = [];
    const { calls, fetchFn } = fixture([
      [
        'POST /v5/media',
        () => ({
          media_id: 'MED1',
          upload_url: 'https://pinterest-media-upload.s3-accelerate.amazonaws.com/',
          upload_parameters: { key: 'k1', policy: 'p1' },
        }),
      ],
      [
        'POST /',
        (c) => {
          uploads.push(c);
          return new Response(null, { status: 204 });
        },
      ],
      ['GET /v5/media/MED1', () => ({ media_id: 'MED1', status: state.status })],
      ['POST /v5/pins', () => ({ id: 'PIN3' })],
    ]);
    const a = new PinterestAdapter(fetchFn, () => PROD);
    const r = request(
      { caption: 'Tour', alt_text: 'ignored for video' },
      [video(2048)],
      {},
      {
        remoteId: 'B',
      },
    );
    const d = await rejection(a.publish(r));
    expect(d.kind).toBe('defer');
    expect(d.retryAfterMs).toBe(PIN_RECHECK_MS);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.headers.get('content-type')).toMatch(/^multipart\/form-data; boundary=/);
    expect(calls[0]!.body).toEqual({ media_type: 'video' });
    expect(r.saved.media_id).toBe('MED1');
    state.status = 'succeeded';
    const out = await a.publish(r);
    expect(uploads).toHaveLength(1);
    const pin = calls.find((c) => c.url.pathname === '/v5/pins')!;
    expect(pin.body.media_source).toEqual({
      source_type: 'video_id',
      media_id: 'MED1',
      cover_image_url: 'https://media.test/r/v1-cover.jpg',
    });
    expect(pin.body.alt_text).toBeUndefined();
    expect(out.remoteId).toBe('PIN3');
  });

  it('starts over after a failed video and times out after two hours', async () => {
    let status = 'failed';
    const { fetchFn } = fixture([['GET /v5/media/M', () => ({ status })]]);
    const a = new PinterestAdapter(fetchFn, () => PROD);
    const r = request(
      { caption: 'x' },
      [video(10, { coverUrl: undefined })],
      { media_id: 'M' },
      {
        remoteId: 'B',
      },
    );
    expect((await rejection(a.publish(r))).kind).toBe('invalid');
    expect(r.saved.media_id).toBeNull();
    status = 'processing';
    const old = request(
      { caption: 'x' },
      [video(10)],
      { media_id: 'M', media_uploaded_at: new Date(Date.now() - 3 * 3_600_000).toISOString() },
      { remoteId: 'B' },
    );
    expect((await rejection(a.publish(old))).message).toContain('2 hours');
  });

  it('streams the multipart body: fields, then the file, then the closing boundary', async () => {
    const item = video(20 * MB);
    const mp = streamingMultipart({ key: 'k', policy: 'p' }, item);
    const parts: Uint8Array[] = [];
    const reader = mp.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
    }
    const all = Buffer.concat(parts);
    expect(all.length).toBe(mp.length);
    expect(parts.length).toBeGreaterThan(3); // read in pieces, never whole
    const text = all.subarray(0, 400).toString();
    const boundary = mp.contentType.split('boundary=')[1]!;
    expect(text).toContain(
      `--${boundary}\r\nContent-Disposition: form-data; name="key"\r\n\r\nk\r\n`,
    );
    expect(text.indexOf('name="policy"')).toBeLessThan(text.indexOf('name="file"'));
    expect(all.subarray(all.length - boundary.length - 8).toString()).toBe(
      `\r\n--${boundary}--\r\n`,
    );
  });

  it('reconciles from the board, deletes, reads analytics and checks the board', async () => {
    const now = new Date().toISOString().replace('Z', '');
    let health = 200;
    const { calls, fetchFn } = fixture([
      [
        'GET /v5/boards/B/pins',
        () => ({ items: [{ id: 'P9', description: 'Tour', created_at: now }] }),
      ],
      ['DELETE /v5/pins/P9', () => new Response(null, { status: 204 })],
      [
        'GET /v5/pins/P9/analytics',
        () => ({
          all: { summary_metrics: { IMPRESSION: 100, SAVE: 4, OUTBOUND_CLICK: 3, PIN_CLICK: 7 } },
        }),
      ],
      ['GET /v5/boards/B', () => new Response('{}', { status: health })],
    ]);
    const a = new PinterestAdapter(fetchFn, () => PROD);
    expect(await a.reconcile(request({ caption: 'Tour' }, [], {}, { remoteId: 'B' }))).toEqual({
      state: 'not_published',
    });
    const r = request({ caption: 'Tour' }, [], { publish_call_at: now }, { remoteId: 'B' });
    expect(await a.reconcile(r)).toMatchObject({ state: 'published', result: { remoteId: 'P9' } });
    expect(
      await a.reconcile(
        request({ caption: 'Other' }, [], { publish_call_at: now }, { remoteId: 'B' }),
      ),
    ).toEqual({ state: 'not_published' });
    const acc = { id: 'a', remoteId: 'B', token: 'tok', meta: {} };
    await a.delete(acc, 'P9');
    const m = await a.getMetrics(acc, { remoteId: 'P9', kind: 'video' });
    expect(m).toMatchObject({ views: 100, saves: 4, clicks: 3 });
    const q = calls.find((c) => c.url.pathname.endsWith('/analytics'))!.url.searchParams;
    expect(q.get('metric_types')).toContain('VIDEO_MRC_VIEW');
    expect(q.get('start_date')).toMatch(/^\d{4}-\d\d-\d\d$/);
    expect(await a.checkHealth(acc)).toEqual({ ok: true });
    health = 404;
    expect(await a.checkHealth(acc)).toMatchObject({ ok: false, needsReconnect: true });
    health = 401;
    expect(await a.checkHealth(acc)).toMatchObject({ ok: false, needsReconnect: true });
  });

  it('classifies errors and builds titles', async () => {
    const { fetchFn } = fixture([
      ['POST /v5/pins', () => json({ code: 8, message: 'Too many' }, 429)],
    ]);
    const e = await rejection(
      new PinterestAdapter(fetchFn, () => PROD).publish(
        request({ caption: 'x' }, [image()], {}, { remoteId: 'B' }),
      ),
    );
    expect(e.kind).toBe('rate_limited');
    expect(e.code).toBe('pinterest_8');
    expect(pinTitle('Given', 'caption')).toBe('Given');
    expect(pinTitle(undefined, '\n\n  Line two\nthree')).toBe('Line two');
  });
});
