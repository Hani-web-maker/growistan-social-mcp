import { trustedUrl, TRUSTED_HOSTS } from './trusted-url.js';
import { googleError } from './gbp.js';
import {
  AdapterError,
  call,
  readJson,
  type AdapterCapabilities,
  type FetchFn,
  type HealthResult,
  type MetricsSnapshot,
  type PlatformAdapter,
  type PublishAccount,
  type PublishedRef,
  type PublishRequest,
  type PublishResult,
  type ReconcileResult,
} from './types.js';

/**
 * YouTube uploads with the resumable upload protocol (YouTube Data API v3).
 * Docs: https://developers.google.com/youtube/v3/docs/videos/insert
 *       https://developers.google.com/youtube/v3/guides/using_resumable_upload_protocol
 *
 * The session URI is checkpointed: after a crash the upload status is asked for
 * (PUT "Content-Range: bytes * /N") and the upload resumes from the byte YouTube has, so a
 * video is never uploaded twice. A video becomes visible only when its last byte arrives.
 */

const API = 'https://www.googleapis.com/youtube/v3';
const UPLOAD = 'https://www.googleapis.com/upload/youtube/v3/videos';
/** Must be a multiple of 256 KiB (resumable upload guide). */
export const YT_CHUNK = 32 * 256 * 1024; // 8 MiB
/** Upload sessions live about a week; restart well before. */
const SESSION_MAX_MS = 24 * 3_600_000;

/** Title and description may not contain < or > (videos resource). */
export function ytText(s: string, max: number): string {
  return s.replace(/[<>]/g, '').trim().slice(0, max);
}

/** Title: the post's title, else the caption's first line (YouTube requires one, ≤ 100). */
export function ytTitle(title: string | undefined, caption: string): string {
  const t = ytText(title ?? caption.split('\n').find((l) => l.trim()) ?? '', 100);
  return t || 'Video';
}

export class YouTubeAdapter implements PlatformAdapter {
  readonly platform = 'youtube';
  readonly capabilities: AdapterCapabilities = {
    delete: { supported: true },
    metrics: { supported: true },
  };

  constructor(private readonly fetchFn: FetchFn) {}

  private fail(status: number, body: Record<string, unknown>, what: string) {
    return googleError(
      'YouTube',
      status,
      body,
      what,
      'Reconnect the channel: get_connect_link with platform="youtube".',
    );
  }

  private auth(token: string) {
    return { Authorization: `Bearer ${token}` };
  }

  async publish(req: PublishRequest): Promise<PublishResult> {
    const cp = req.checkpoint;
    if (typeof cp.video_id === 'string') return this.result(cp.video_id, req);
    const item = req.media[0];
    if (!item || item.kind !== 'video' || req.media.length !== 1) {
      throw new AdapterError(
        'invalid',
        'A YouTube post is exactly one video.',
        'Attach one video.',
      );
    }
    const fresh =
      typeof cp.upload_url === 'string' &&
      typeof cp.upload_started_at === 'string' &&
      Date.now() - new Date(cp.upload_started_at).getTime() < SESSION_MAX_MS;
    let offset = 0;
    let uploadUrl = fresh ? (cp.upload_url as string) : undefined;
    if (uploadUrl) {
      const s = await this.status(uploadUrl, item.bytes, req.account.token);
      if (s.videoId) return this.done(req, s.videoId);
      if (s.gone) uploadUrl = undefined;
      else offset = s.offset;
    }
    if (!uploadUrl) uploadUrl = await this.start(req);

    while (offset < item.bytes) {
      const end = Math.min(offset + YT_CHUNK, item.bytes);
      const chunk = await item.readRange(offset, end);
      const res = await call(
        this.fetchFn,
        uploadUrl,
        {
          method: 'PUT',
          headers: {
            ...this.auth(req.account.token),
            'Content-Length': String(chunk.length),
            'Content-Range': `bytes ${offset}-${end - 1}/${item.bytes}`,
          },
          body: new Uint8Array(chunk),
        },
        'YouTube upload',
      );
      if (res.status === 308) {
        offset = nextByte(res.headers.get('range'));
        continue;
      }
      const json = await readJson(res);
      if (res.ok && typeof json.id === 'string') return this.done(req, json.id);
      if (res.status === 404) {
        // The session expired: start a new one on the next attempt (nothing is live yet).
        await req.saveCheckpoint({ upload_url: null, upload_started_at: null });
        throw new AdapterError(
          'retryable',
          'The YouTube upload session expired.',
          'Will restart the upload.',
        );
      }
      throw this.fail(res.status, json, 'YouTube upload');
    }
    // All bytes sent without a final answer: ask once more.
    const s = await this.status(uploadUrl, item.bytes, req.account.token);
    if (s.videoId) return this.done(req, s.videoId);
    throw new AdapterError('retryable', 'YouTube did not confirm the upload.', 'Will check again.');
  }

  /** Open a resumable session with the video's metadata (videos.insert, part=snippet,status). */
  private async start(req: PublishRequest): Promise<string> {
    const item = req.media[0]!;
    const privacy = req.content.privacy;
    const meta = {
      snippet: {
        title: ytTitle(req.content.title, req.content.caption),
        description: ytText(req.content.caption, 5000),
        categoryId: '22', // People & Blogs; brands can re-categorise in YouTube Studio.
      },
      status: {
        privacyStatus: privacy === 'private' || privacy === 'unlisted' ? privacy : 'public',
        selfDeclaredMadeForKids: false,
      },
    };
    const res = await call(
      this.fetchFn,
      `${UPLOAD}?uploadType=resumable&part=snippet,status`,
      {
        method: 'POST',
        headers: {
          ...this.auth(req.account.token),
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Length': String(item.bytes),
          'X-Upload-Content-Type': item.mime,
        },
        body: JSON.stringify(meta),
      },
      'YouTube upload start',
    );
    const location = res.headers.get('location');
    if (!res.ok || !location)
      throw this.fail(res.status, await readJson(res), 'YouTube upload start');
    trustedUrl(location, TRUSTED_HOSTS.youtube, 'YouTube upload start');
    // From here, the last byte publishes: a crash after this is settled by asking the session.
    await req.saveCheckpoint({
      upload_url: location,
      upload_started_at: new Date().toISOString(),
      publish_call_at: new Date().toISOString(),
    });
    return location;
  }

  /** Empty PUT with "bytes * /N": 308 + Range = bytes received; 200/201 = done; 404 = expired. */
  private async status(
    uploadUrl: string,
    total: number,
    token: string,
  ): Promise<{ offset: number; videoId?: string; gone?: boolean }> {
    const res = await call(
      this.fetchFn,
      trustedUrl(uploadUrl, TRUSTED_HOSTS.youtube, 'YouTube upload status'),
      {
        method: 'PUT',
        headers: {
          ...this.auth(token),
          'Content-Length': '0',
          'Content-Range': `bytes */${total}`,
        },
      },
      'YouTube upload status',
    );
    if (res.status === 308) return { offset: nextByte(res.headers.get('range')) };
    if (res.status === 404 || res.status === 410) return { offset: 0, gone: true };
    const json = await readJson(res);
    if (res.ok && typeof json.id === 'string') return { offset: total, videoId: json.id };
    throw this.fail(res.status, json, 'YouTube upload status');
  }

  private async done(req: PublishRequest, id: string): Promise<PublishResult> {
    await req.saveCheckpoint({ video_id: id });
    return this.result(id, req);
  }

  private result(id: string, req: PublishRequest): PublishResult {
    const item = req.media[0];
    const vertical = item ? item.height > item.width : false;
    return {
      remoteId: id,
      url: vertical
        ? `https://www.youtube.com/shorts/${id}`
        : `https://www.youtube.com/watch?v=${id}`,
      warnings: [
        'YouTube processes new uploads for a few minutes before they play in full quality.',
      ],
    };
  }

  async reconcile(req: PublishRequest): Promise<ReconcileResult> {
    const cp = req.checkpoint;
    if (typeof cp.video_id === 'string')
      return { state: 'published', result: this.result(cp.video_id, req) };
    if (typeof cp.upload_url !== 'string' || !req.media[0]) return { state: 'not_published' };
    const s = await this.status(cp.upload_url, req.media[0].bytes, req.account.token);
    if (s.videoId) {
      await req.saveCheckpoint({ video_id: s.videoId });
      return { state: 'published', result: this.result(s.videoId, req) };
    }
    // Incomplete or expired: nothing is live. publish() resumes or restarts from the checkpoint.
    return { state: 'not_published' };
  }

  async delete(account: PublishAccount, remoteId: string): Promise<void> {
    const res = await call(
      this.fetchFn,
      `${API}/videos?id=${encodeURIComponent(remoteId)}`,
      { method: 'DELETE', headers: this.auth(account.token) },
      'YouTube delete',
    );
    if (!res.ok && res.status !== 404)
      throw this.fail(res.status, await readJson(res), 'YouTube delete');
  }

  async getMetrics(account: PublishAccount, ref: PublishedRef): Promise<MetricsSnapshot> {
    const res = await call(
      this.fetchFn,
      `${API}/videos?part=statistics&id=${encodeURIComponent(ref.remoteId)}`,
      { headers: this.auth(account.token) },
      'YouTube statistics',
    );
    const json = await readJson(res);
    if (!res.ok) throw this.fail(res.status, json, 'YouTube statistics');
    const s = ((json.items ?? []) as Array<{ statistics?: Record<string, string> }>)[0]?.statistics;
    if (!s)
      throw new AdapterError(
        'invalid',
        'The video is gone from YouTube.',
        'It was deleted on YouTube.',
      );
    const raw: Record<string, number> = {};
    for (const [k, v] of Object.entries(s)) if (Number.isFinite(Number(v))) raw[k] = Number(v);
    return {
      ...(raw.viewCount !== undefined ? { views: raw.viewCount } : {}),
      ...(raw.likeCount !== undefined ? { reactions: raw.likeCount } : {}),
      ...(raw.commentCount !== undefined ? { comments: raw.commentCount } : {}),
      raw,
    };
  }

  async checkHealth(account: PublishAccount): Promise<HealthResult> {
    const res = await call(
      this.fetchFn,
      `${API}/channels?part=id&mine=true`,
      { headers: this.auth(account.token) },
      'YouTube health',
    );
    const json = await readJson(res);
    if (res.ok) {
      const ids = ((json.items ?? []) as Array<{ id: string }>).map((i) => i.id);
      return ids.includes(account.remoteId)
        ? { ok: true }
        : {
            ok: false,
            needsReconnect: true,
            message: 'This Google login no longer owns the channel.',
          };
    }
    const err = this.fail(res.status, json, 'YouTube health');
    return { ok: false, needsReconnect: err.needsReconnect, message: err.message };
  }
}

/** "bytes=0-524287" → 524288; no header → 0 (nothing received yet). */
export function nextByte(range: string | null): number {
  const m = /bytes=\d+-(\d+)/.exec(range ?? '');
  return m ? Number(m[1]) + 1 : 0;
}
