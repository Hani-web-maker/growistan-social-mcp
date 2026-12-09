/**
 * Video publishing contract tests (#15): chunked/resumable uploads, processing checks that defer
 * instead of blocking, resume from checkpoints, and reconcile without double posting.
 * Fixtures only: no network.
 */
import { describe, expect, it } from 'vitest';
import { LinkedInAdapter } from '../../src/adapters/linkedin.js';
import { FB_CHUNK_BYTES, FacebookAdapter } from '../../src/adapters/meta/facebook.js';
import { Graph, RUPLOAD_PART_BYTES } from '../../src/adapters/meta/graph.js';
import { IG_PROCESSING_TIMEOUT_MS, InstagramAdapter } from '../../src/adapters/meta/instagram.js';
import {
  AdapterError,
  type PublishMediaItem,
  type PublishRequest,
} from '../../src/adapters/types.js';
import { fixture, graphErr } from '../fake-fetch.js';

const SIZE = 20 * 1024 * 1024 + 123; // three FB chunks
const file = Buffer.alloc(SIZE, 7);

function video(over: Partial<PublishMediaItem> = {}): PublishMediaItem {
  return {
    mediaId: 'v1',
    kind: 'video',
    url: 'https://media.test/r/v1.mp4',
    mime: 'video/mp4',
    width: 1080,
    height: 1920,
    bytes: SIZE,
    durationMs: 12_000,
    coverUrl: 'https://media.test/r/v1-cover.jpg',
    load: async () => file,
    readRange: async (a, b) => file.subarray(a, b),
    loadCover: async () => Buffer.from('jpeg'),
    ...over,
  };
}

function req(
  content: PublishRequest['content'],
  media: PublishMediaItem[] = [video()],
  checkpoint: Record<string, unknown> = {},
): PublishRequest & { saved: Record<string, unknown> } {
  const saved: Record<string, unknown> = { ...checkpoint };
  return {
    account: { id: 'acc', remoteId: 'R1', token: 'tok', meta: {} },
    content,
    media,
    attemptStartedAt: new Date(),
    checkpoint: saved,
    saveCheckpoint: async (p) => {
      Object.assign(saved, p);
    },
    saved,
  };
}

async function deferred(p: Promise<unknown>): Promise<AdapterError> {
  const e = await p.catch((x: unknown) => x);
  expect(e).toBeInstanceOf(AdapterError);
  expect((e as AdapterError).kind).toBe('defer');
  expect((e as AdapterError).retryAfterMs).toBeGreaterThan(0);
  return e as AdapterError;
}

describe('Facebook Page video (chunked)', () => {
  function routes(state: { status: string; failAt?: number }) {
    return fixture([
      [
        'POST /R1/videos',
        (c) => {
          const phase = c.body.upload_phase;
          if (phase === 'start') {
            expect(c.url.host).toBe('graph-video.facebook.com');
            expect(c.body.file_size).toBe(String(SIZE));
            return {
              upload_session_id: 'S1',
              video_id: 'VID',
              start_offset: '0',
              end_offset: String(FB_CHUNK_BYTES),
            };
          }
          if (phase === 'transfer') {
            const start = Number(c.body.start_offset);
            if (state.failAt === start) {
              state.failAt = undefined;
              return new Response('{}', { status: 503 });
            }
            const next = Math.min(SIZE, start + FB_CHUNK_BYTES);
            expect(c.body.video_file_chunk).toBe(`<file:${next - start}>`);
            const end = Math.min(SIZE, next + FB_CHUNK_BYTES);
            return { start_offset: String(next), end_offset: String(end) };
          }
          expect(phase).toBe('finish');
          expect(c.body.description).toBe('Site walk');
          expect(c.body.title).toBe('Week 1');
          return { success: true };
        },
      ],
      [
        'GET /VID',
        (c) =>
          c.url.searchParams.get('fields') === 'status'
            ? {
                status: {
                  video_status: state.status,
                  publishing_phase: {
                    status: state.status === 'ready' ? 'complete' : 'in_progress',
                  },
                },
              }
            : { permalink_url: 'https://www.facebook.com/R1/videos/VID' },
      ],
    ]);
  }

  it('uploads in chunks, resumes after a failed chunk, defers while processing, then finishes', async () => {
    const state: { status: string; failAt?: number } = {
      status: 'processing',
      failAt: FB_CHUNK_BYTES,
    };
    const f = routes(state);
    const fb = new FacebookAdapter(new Graph('v26.0', f.fetchFn));
    const r = req({ caption: 'Site walk', title: 'Week 1', format: 'feed' });

    // Attempt 1: the second transfer fails with a 503 → retryable, offsets saved.
    const e1 = await fb.publish(r).catch((x: unknown) => x);
    expect(e1).toMatchObject({ kind: 'retryable' });
    expect(r.saved).toMatchObject({
      upload_session_id: 'S1',
      video_id: 'VID',
      next_offset: FB_CHUNK_BYTES,
    });
    expect(r.saved.publish_call_at).toBeUndefined();

    // Attempt 2: resumes at the saved offset (no new session), finishes, finds it processing.
    await deferred(fb.publish(r));
    const starts = f.calls.filter((c) => c.body.upload_phase === 'start');
    expect(starts).toHaveLength(1);
    const offsets = f.calls
      .filter((c) => c.body.upload_phase === 'transfer')
      .map((c) => Number(c.body.start_offset));
    expect(offsets).toEqual([0, FB_CHUNK_BYTES, FB_CHUNK_BYTES, 2 * FB_CHUNK_BYTES]);
    expect(r.saved.finished_at).toBeTruthy();

    // Attempt 3: processed → published, no second finish.
    state.status = 'ready';
    const out = await fb.publish(r);
    expect(out).toMatchObject({ remoteId: 'VID', url: 'https://www.facebook.com/R1/videos/VID' });
    const fin = f.calls.filter((c) => c.body.upload_phase === 'finish');
    expect(fin).toHaveLength(1);
    // The cover frame rides on the finish call as `thumb` (page/videos reference).
    expect(fin[0]!.body.thumb).toBe('<file:4>');
  });

  it('fails clearly when Facebook cannot process the video, and times out stuck processing', async () => {
    const f = fixture([
      [
        'GET /VID',
        () => ({
          status: {
            video_status: 'error',
            processing_phase: { status: 'error', errors: [{ message: 'bad codec' }] },
          },
        }),
      ],
    ]);
    const fb = new FacebookAdapter(new Graph('v26.0', f.fetchFn));
    const r = req({ caption: 'x', format: 'feed' }, [video()], {
      finished_at: new Date().toISOString(),
      video_id: 'VID',
    });
    await expect(fb.publish(r)).rejects.toMatchObject({
      kind: 'invalid',
      code: 'video_processing_failed',
    });

    const slow = fixture([['GET /VID', () => ({ status: { video_status: 'processing' } })]]);
    const fb2 = new FacebookAdapter(new Graph('v26.0', slow.fetchFn));
    const old = new Date(Date.now() - 3 * 3_600_000).toISOString();
    const r2 = req({ caption: 'x', format: 'feed' }, [video()], {
      finished_at: old,
      video_id: 'VID',
    });
    await expect(fb2.publish(r2)).rejects.toMatchObject({
      kind: 'invalid',
      code: 'processing_timeout',
    });
  });

  it('reconcile after a crash around finish never posts twice', async () => {
    const f = fixture([
      [
        'GET /VID',
        () => ({
          status: { video_status: 'processing', publishing_phase: { status: 'in_progress' } },
        }),
      ],
    ]);
    const fb = new FacebookAdapter(new Graph('v26.0', f.fetchFn));
    const r = req({ caption: 'x', format: 'feed' }, [video()], {
      upload_session_id: 'S1',
      video_id: 'VID',
      publish_call_at: new Date().toISOString(),
    });
    expect(await fb.reconcile(r)).toEqual({ state: 'not_published' });
    // The finish landed: it is recorded, so the next publish only checks processing.
    expect(r.saved.finished_at).toBeTruthy();
    await deferred(fb.publish(r));
    expect(f.calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('treats an "already finished" error on a retried finish as success', async () => {
    let finishes = 0;
    const f = fixture([
      [
        'POST /R1/videos',
        () => {
          finishes += 1;
          return graphErr(100, 400, 'Upload session already finished');
        },
      ],
      [
        'GET /VID',
        () => ({
          status: { video_status: 'processing', publishing_phase: { status: 'in_progress' } },
        }),
      ],
    ]);
    const fb = new FacebookAdapter(new Graph('v26.0', f.fetchFn));
    const r = req({ caption: 'x', format: 'feed' }, [video()], {
      upload_session_id: 'S1',
      video_id: 'VID',
      next_offset: SIZE,
      end_offset: SIZE,
    });
    await deferred(fb.publish(r));
    expect(finishes).toBe(1);
    expect(r.saved.finished_at).toBeTruthy();
  });

  it('starts a new upload session when the old one is rejected', async () => {
    const f = fixture([['POST /R1/videos', () => graphErr(100, 400, 'Invalid upload session')]]);
    const fb = new FacebookAdapter(new Graph('v26.0', f.fetchFn));
    const r = req({ caption: 'x', format: 'feed' }, [video()], {
      upload_session_id: 'OLD',
      video_id: 'VID',
      next_offset: 0,
      end_offset: FB_CHUNK_BYTES,
    });
    // Retryable, so the next attempt really happens and starts a new session.
    await expect(fb.publish(r)).rejects.toMatchObject({ kind: 'retryable', code: 'meta_100' });
    expect(r.saved.upload_session_id).toBeNull();
  });
});

describe('rupload in parts', () => {
  it('sends a large file in 32 MiB parts with their offsets, never whole', async () => {
    const big = 70 * 1024 * 1024;
    const seen: Array<{ offset: string | null; size: string | null; bytes: number }> = [];
    const g = new Graph('v26.0', async (input, init) => {
      const h = new Headers(init?.headers);
      expect(String(input)).toBe('https://rupload.facebook.com/video-upload/v26.0/X');
      seen.push({
        offset: h.get('offset'),
        size: h.get('file_size'),
        bytes: (init?.body as Uint8Array).length,
      });
      return new Response(JSON.stringify({ success: true }));
    });
    const reads: Array<[number, number]> = [];
    await g.ruploadFile(
      '/video-upload/v26.0/X',
      'tok',
      {
        bytes: big,
        readRange: async (a, b) => {
          reads.push([a, b]);
          return Buffer.alloc(b - a);
        },
      },
      'reel',
    );
    const P = RUPLOAD_PART_BYTES;
    expect(reads).toEqual([
      [0, P],
      [P, 2 * P],
      [2 * P, big],
    ]);
    expect(seen.map((s) => s.offset)).toEqual(['0', String(P), String(2 * P)]);
    expect(new Set(seen.map((s) => s.size))).toEqual(new Set([String(big)]));
    expect(seen.map((s) => s.bytes)).toEqual([P, P, big - 2 * P]);
  });
});

describe('Facebook Reels', () => {
  it('start → rupload → finish(PUBLISHED) → defer while processing → published', async () => {
    let status = 'processing';
    const f = fixture([
      [
        'POST /R1/video_reels',
        (c) =>
          c.body.upload_phase === 'start'
            ? {
                video_id: 'REEL1',
                upload_url: 'https://rupload.facebook.com/video-upload/v26.0/REEL1',
              }
            : (expect(c.body).toMatchObject({
                upload_phase: 'finish',
                video_id: 'REEL1',
                video_state: 'PUBLISHED',
                description: 'Pour day',
              }),
              { success: true }),
      ],
      [
        'POST /video-upload/v26.0/REEL1',
        (c) => {
          expect(c.url.host).toBe('rupload.facebook.com');
          expect(c.headers.get('authorization')).toBe('OAuth tok');
          expect(c.headers.get('offset')).toBe('0');
          expect(c.headers.get('file_size')).toBe(String(SIZE));
          expect(c.bytes).toBe(SIZE);
          return { success: true };
        },
      ],
      [
        'GET /REEL1',
        (c) =>
          c.url.searchParams.get('fields') === 'status'
            ? {
                status: {
                  video_status: status,
                  publishing_phase: { status: status === 'ready' ? 'complete' : 'in_progress' },
                },
              }
            : { permalink_url: 'https://www.facebook.com/reel/REEL1' },
      ],
    ]);
    const fb = new FacebookAdapter(new Graph('v26.0', f.fetchFn));
    const r = req({ caption: 'Pour day', format: 'reel' });
    await deferred(fb.publish(r));
    expect(r.saved).toMatchObject({ video_id: 'REEL1', uploaded: true });
    status = 'ready';
    const out = await fb.publish(r);
    expect(out).toMatchObject({ remoteId: 'REEL1', url: 'https://www.facebook.com/reel/REEL1' });
    expect(f.calls.filter((c) => c.url.host === 'rupload.facebook.com')).toHaveLength(1);
  });

  it('a non-retriable upload rejection is a content error; a retriable one retries', async () => {
    const mk = (retriable: boolean) =>
      fixture([
        ['POST /R1/video_reels', () => ({ video_id: 'REEL2' })],
        [
          'POST /video-upload/v26.0/REEL2',
          () =>
            new Response(
              JSON.stringify({
                debug_info: { retriable, type: 'ProcessingFailedError', message: 'nope' },
              }),
              { status: 400 },
            ),
        ],
      ]);
    for (const [retriable, kind] of [
      [false, 'invalid'],
      [true, 'retryable'],
    ] as const) {
      const fb = new FacebookAdapter(new Graph('v26.0', mk(retriable).fetchFn));
      await expect(fb.publish(req({ caption: 'x', format: 'reel' }))).rejects.toMatchObject({
        kind,
      });
    }
  });
});

describe('Instagram Reels', () => {
  it('resumable container → rupload → defer while IN_PROGRESS → publish', async () => {
    let status = 'IN_PROGRESS';
    const f = fixture([
      [
        'POST /R1/media',
        (c) => {
          expect(c.body).toMatchObject({
            media_type: 'REELS',
            upload_type: 'resumable',
            caption: 'Slab pour',
            share_to_feed: 'true',
            cover_url: 'https://media.test/r/v1-cover.jpg',
          });
          return { id: 'CONT', uri: 'https://rupload.facebook.com/ig-api-upload/v26.0/CONT' };
        },
      ],
      [
        'POST /ig-api-upload/v26.0/CONT',
        (c) => {
          expect(c.headers.get('offset')).toBe('0');
          expect(c.headers.get('file_size')).toBe(String(SIZE));
          expect(c.bytes).toBe(SIZE);
          return { success: true };
        },
      ],
      ['GET /CONT', () => ({ status_code: status })],
      [
        'GET /R1/content_publishing_limit',
        () => ({ data: [{ quota_usage: 1, config: { quota_total: 50 } }] }),
      ],
      ['POST /R1/media_publish', () => ({ id: 'IGR' })],
      ['GET /IGR', () => ({ permalink: 'https://instagram.com/reel/x' })],
    ]);
    const ig = new InstagramAdapter(new Graph('v26.0', f.fetchFn));
    const r = req({ caption: 'Slab pour', format: 'reel' });
    await deferred(ig.publish(r));
    expect(r.saved).toMatchObject({ container_id: 'CONT', container_ready: true });
    status = 'FINISHED';
    expect(await ig.publish(r)).toEqual({ remoteId: 'IGR', url: 'https://instagram.com/reel/x' });
    expect(f.calls.filter((c) => c.url.host === 'rupload.facebook.com')).toHaveLength(1);
  });

  it('re-sends the bytes after a crash mid-upload (same container), and reconcile says not published', async () => {
    const f = fixture([
      ['POST /ig-api-upload/v26.0/CONT', () => ({ success: true })],
      ['GET /CONT', () => ({ status_code: 'IN_PROGRESS' })],
    ]);
    const ig = new InstagramAdapter(new Graph('v26.0', f.fetchFn));
    const cp = {
      container_id: 'CONT',
      container_ready: false,
      container_created_at: new Date().toISOString(),
    };
    expect(await ig.reconcile(req({ caption: 'x', format: 'reel' }, [video()], cp))).toEqual({
      state: 'not_published',
    });
    const r = req({ caption: 'x', format: 'reel' }, [video()], cp);
    await deferred(ig.publish(r));
    expect(f.calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      'POST /ig-api-upload/v26.0/CONT',
      'GET /v26.0/CONT',
    ]);
  });

  it('gives up on a container stuck in processing and on an ERROR container', async () => {
    const f = fixture([['GET /CONT', () => ({ status_code: 'IN_PROGRESS' })]]);
    const ig = new InstagramAdapter(new Graph('v26.0', f.fetchFn));
    const old = new Date(Date.now() - IG_PROCESSING_TIMEOUT_MS - 60_000).toISOString();
    const r = req({ caption: 'x', format: 'reel' }, [video()], {
      container_id: 'CONT',
      container_ready: true,
      container_created_at: old,
    });
    await expect(ig.publish(r)).rejects.toMatchObject({
      kind: 'invalid',
      code: 'processing_timeout',
    });
    expect(r.saved.container_id).toBeNull();

    const bad = fixture([
      ['GET /CONT', () => ({ status_code: 'ERROR' })],
      ['POST /R1/media', () => ({ id: 'CONT' })],
    ]);
    const ig2 = new InstagramAdapter(new Graph('v26.0', bad.fetchFn));
    await expect(
      ig2.publish(
        req({ caption: 'x', format: 'reel' }, [video({ coverUrl: undefined })], {
          container_id: 'OLD',
        }),
      ),
    ).rejects.toThrow();
  });

  it('carousel with a video item: VIDEO child by URL, waits (defer) for every child', async () => {
    let videoReady = false;
    const f = fixture([
      [
        'POST /R1/media',
        (c) => {
          if (c.body.media_type === 'CAROUSEL') return { id: 'PARENT' };
          if (c.body.media_type === 'VIDEO') {
            expect(c.body).toMatchObject({
              video_url: 'https://media.test/r/v1.mp4',
              is_carousel_item: 'true',
            });
            return { id: 'CHV' };
          }
          return { id: 'CHI' };
        },
      ],
      ['GET /CHI', () => ({ status_code: 'FINISHED' })],
      ['GET /CHV', () => ({ status_code: videoReady ? 'FINISHED' : 'IN_PROGRESS' })],
      ['GET /PARENT', () => ({ status_code: 'FINISHED' })],
      ['GET /R1/content_publishing_limit', () => ({ data: [] })],
      ['POST /R1/media_publish', () => ({ id: 'IGC' })],
      ['GET /IGC', () => ({ permalink: 'https://instagram.com/p/c' })],
    ]);
    const ig = new InstagramAdapter(new Graph('v26.0', f.fetchFn));
    const image: PublishMediaItem = {
      ...video(),
      mediaId: 'i1',
      kind: 'image',
      url: 'https://media.test/i1.jpg',
      mime: 'image/jpeg',
    };
    const r = req({ caption: 'mix', format: 'carousel_item' }, [image, video()]);
    await deferred(ig.publish(r));
    expect(r.saved.child_ids).toEqual(['CHI', 'CHV']);
    videoReady = true;
    expect(await ig.publish(r)).toMatchObject({ remoteId: 'IGC' });
    // Children were created once; the second visit reused them.
    expect(f.calls.filter((c) => c.method === 'POST' && c.body.is_carousel_item)).toHaveLength(2);
  });
});

describe('LinkedIn video (multipart)', () => {
  const PART = 4 * 1024 * 1024;
  const parts = [0, 1, 2, 3, 4, 5].map((i) => ({
    uploadUrl: `https://www.linkedin.com/dms-uploads/part${i}`,
    firstByte: i * PART,
    lastByte: Math.min(SIZE, (i + 1) * PART) - 1,
  }));

  function routes(state: { status: string; failPart?: number; failFinalize?: boolean }) {
    return fixture([
      [
        'POST /rest/videos',
        (c) => {
          if (c.url.searchParams.get('action') === 'initializeUpload') {
            expect(c.body).toEqual({
              initializeUploadRequest: {
                owner: 'R1',
                fileSizeBytes: SIZE,
                uploadCaptions: false,
                uploadThumbnail: true,
              },
            });
            return {
              value: {
                video: 'urn:li:video:V1',
                uploadToken: 'UT',
                uploadInstructions: parts,
                thumbnailUploadUrl: 'https://www.linkedin.com/dms-uploads/thumb',
              },
            };
          }
          if (state.failFinalize)
            return new Response(JSON.stringify({ message: 'Upload incomplete', status: 400 }), {
              status: 400,
            });
          expect(c.body).toEqual({
            finalizeUploadRequest: {
              video: 'urn:li:video:V1',
              uploadToken: 'UT',
              uploadedPartIds: parts.map((_, i) => `etag-${i}`),
            },
          });
          return new Response(null, { status: 200 });
        },
      ],
      ...parts.map(
        (p, i) =>
          [
            `PUT /dms-uploads/part${i}`,
            (c: { bytes?: number }) => {
              if (state.failPart === i) {
                state.failPart = undefined;
                return new Response('{}', { status: 500 });
              }
              expect(c.bytes).toBe(p.lastByte - p.firstByte + 1);
              return new Response(null, { status: 200, headers: { ETag: `etag-${i}` } });
            },
          ] as [string, (c: { bytes?: number }) => unknown],
      ),
      ['PUT /dms-uploads/thumb', () => new Response(null, { status: 201 })],
      ['GET /rest/videos/urn%3Ali%3Avideo%3AV1', () => ({ status: state.status })],
      [
        'POST /rest/posts',
        (c) => {
          expect(c.body.content).toEqual({ media: { id: 'urn:li:video:V1', title: 'Week 1' } });
          return new Response(null, { status: 201, headers: { 'x-restli-id': 'urn:li:share:9' } });
        },
      ],
    ]);
  }

  it('uploads parts with ETags, resumes after a failed part, defers while PROCESSING, then posts', async () => {
    const state = { status: 'PROCESSING', failPart: 3 };
    const f = routes(state);
    const li = new LinkedInAdapter('202611', f.fetchFn);
    const r = req({ caption: 'Week 1 on site', title: 'Week 1', format: 'feed' });
    await expect(li.publish(r)).rejects.toMatchObject({ kind: 'retryable' });
    expect(r.saved.video_etags).toEqual(['etag-0', 'etag-1', 'etag-2']);
    await deferred(li.publish(r));
    const puts = f.calls.filter((c) => c.method === 'PUT').map((c) => c.url.pathname);
    expect(puts).toEqual([
      '/dms-uploads/part0',
      '/dms-uploads/part1',
      '/dms-uploads/part2',
      '/dms-uploads/part3',
      '/dms-uploads/part3',
      '/dms-uploads/part4',
      '/dms-uploads/part5',
      '/dms-uploads/thumb',
    ]);
    state.status = 'AVAILABLE';
    const out = await li.publish(r);
    expect(out).toMatchObject({ remoteId: 'urn:li:share:9' });
    expect(
      f.calls.filter((c) => c.url.searchParams.get('action') === 'initializeUpload'),
    ).toHaveLength(1);
    expect(
      f.calls.filter((c) => c.url.searchParams.get('action') === 'finalizeUpload'),
    ).toHaveLength(1);
  });

  it('a rejected finalize clears the upload and is retried with a new one', async () => {
    const li = new LinkedInAdapter(
      '202611',
      routes({ status: 'AVAILABLE', failFinalize: true }).fetchFn,
    );
    const r = req({ caption: 'x', format: 'feed', title: 'Week 1' }, [video()], {
      video_urn: 'urn:li:video:V1',
      video_parts: parts,
      video_etags: parts.map((_, i) => `etag-${i}`),
      video_upload_token: 'UT',
    });
    await expect(li.publish(r)).rejects.toMatchObject({ kind: 'retryable' });
    expect(r.saved).toMatchObject({ video_urn: null, video_parts: null, video_etags: null });
  });

  it('PROCESSING_FAILED clears the upload so a retry starts fresh', async () => {
    const f = routes({ status: 'PROCESSING_FAILED' });
    const li = new LinkedInAdapter('202611', f.fetchFn);
    const r = req({ caption: 'x', format: 'feed' }, [video()], {
      video_urn: 'urn:li:video:V1',
      video_parts: parts,
      video_etags: parts.map((_, i) => `etag-${i}`),
      video_finalized: new Date().toISOString(),
    });
    await expect(li.publish(r)).rejects.toMatchObject({
      kind: 'invalid',
      code: 'video_processing_failed',
    });
    expect(r.saved.video_urn).toBeNull();
    expect(r.saved.video_finalized).toBeNull();
  });

  it('reports analytics as not supported, with the reason and a doc link', () => {
    const li = new LinkedInAdapter('202611', fixture([]).fetchFn);
    expect(li.capabilities.metrics).toMatchObject({ supported: false });
    expect(li.capabilities.metrics.supported ? '' : li.capabilities.metrics.docUrl).toMatch(
      /^https:\/\/learn\.microsoft\.com/,
    );
  });
});
