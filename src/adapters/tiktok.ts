import { trustedUrl, TRUSTED_HOSTS } from './trusted-url.js';
import {
  AdapterError,
  call,
  idOf,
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
 * TikTok Content Posting API, Direct Post with FILE_UPLOAD.
 * Docs: https://developers.tiktok.com/doc/content-posting-api-reference-direct-post
 *       https://developers.tiktok.com/doc/content-posting-api-media-transfer-guide
 *       https://developers.tiktok.com/doc/content-posting-api-reference-get-video-status
 *       https://developers.tiktok.com/doc/content-sharing-guidelines
 *
 * TikTok rules we follow: the privacy level is chosen by the person (no default:
 * per_platform.tiktok.privacy), interactions are off unless turned on, nothing is added to the
 * brand's video on the way (no watermark or branding of ours), and the creator's allowed
 * privacy levels and maximum duration come from creator_info before every post.
 */

const API = 'https://open.tiktokapis.com/v2';
/** 5 MB ≤ chunk ≤ 64 MB; files under 5 MB go whole; the last chunk absorbs the remainder. */
export const TT_CHUNK = 10 * 1024 * 1024;
/** upload_url "is valid for one hour after issuance". */
const UPLOAD_URL_MS = 55 * 60_000;
export const TT_RECHECK_MS = 30_000;
const PROCESSING_TIMEOUT_MS = 2 * 3_600_000;

export const TT_PRIVACY: Record<string, string> = {
  public: 'PUBLIC_TO_EVERYONE',
  followers: 'FOLLOWER_OF_CREATOR',
  friends: 'MUTUAL_FOLLOW_FRIENDS',
  private: 'SELF_ONLY',
};

/**
 * Chunk plan for a file (media transfer guide): files smaller than one chunk (this covers the
 * "under 5 MB must go whole" rule, and stays far below the 64 MB single-chunk maximum) go
 * whole; otherwise floor(size / chunk) chunks, the last one taking the remainder (< 2 chunks).
 */
export function chunkPlan(size: number): { chunkSize: number; count: number } {
  if (size <= TT_CHUNK) return { chunkSize: size, count: 1 };
  return { chunkSize: TT_CHUNK, count: Math.floor(size / TT_CHUNK) };
}

interface TikTokBody {
  data?: Record<string, unknown>;
  error?: { code?: string; message?: string; log_id?: string };
}

export class TikTokAdapter implements PlatformAdapter {
  readonly platform = 'tiktok';
  readonly capabilities: AdapterCapabilities = {
    delete: {
      supported: false,
      reason:
        'The Content Posting API cannot delete a posted video (only cancel one still uploading).',
      docUrl: 'https://developers.tiktok.com/doc/content-posting-api-reference-direct-post',
    },
    metrics: { supported: true },
  };

  /** @param audited false until TikTok's audit: every post is SELF_ONLY (private). */
  constructor(
    private readonly fetchFn: FetchFn,
    private readonly audited: () => boolean,
  ) {}

  private headers(token: string) {
    return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=UTF-8' };
  }

  private fail(status: number, body: TikTokBody, what: string): AdapterError {
    const code = body.error?.code ?? `http_${status}`;
    const msg = `${what}: ${body.error?.message || code}`;
    if (status === 401 || code === 'access_token_invalid' || code === 'access_token_expired')
      return new AdapterError(
        'auth',
        msg,
        'Reconnect TikTok: get_connect_link with platform="tiktok".',
        undefined,
        code,
      );
    if (code === 'scope_not_authorized' || code === 'scope_permission_missed')
      return new AdapterError(
        'permission',
        msg,
        'Reconnect TikTok and allow posting.',
        undefined,
        code,
      );
    if (
      status === 429 ||
      code === 'rate_limit_exceeded' ||
      code === 'spam_risk_too_many_posts' ||
      code === 'spam_risk_too_many_pending_share'
    )
      return new AdapterError(
        'rate_limited',
        msg,
        'TikTok limits how often an account posts; it will retry later.',
        60 * 60_000,
        code,
      );
    if (
      code === 'unaudited_client_can_only_post_to_private_accounts' ||
      code === 'privacy_level_option_mismatch'
    )
      return new AdapterError(
        'invalid',
        msg,
        'Choose one of the privacy levels the creator allows (see the message) in per_platform.tiktok.privacy.',
        undefined,
        code,
      );
    if (status >= 500)
      return new AdapterError('retryable', msg, 'Will retry automatically.', undefined, code);
    return new AdapterError(
      'invalid',
      msg,
      'TikTok rejected the video. Fix what the message says and retry_post.',
      undefined,
      code,
    );
  }

  private async post(
    path: string,
    token: string,
    body: unknown,
    what: string,
  ): Promise<Record<string, unknown>> {
    const res = await call(
      this.fetchFn,
      `${API}${path}`,
      { method: 'POST', headers: this.headers(token), body: JSON.stringify(body) },
      what,
    );
    const json = (await readJson(res)) as TikTokBody;
    if (!res.ok || (json.error?.code && json.error.code !== 'ok'))
      throw this.fail(res.status, json, what);
    return json.data ?? {};
  }

  private privacy(req: PublishRequest, options: string[]): string {
    if (!req.content.privacy || !Object.hasOwn(TT_PRIVACY, req.content.privacy)) {
      throw new AdapterError(
        'invalid',
        'TikTok needs the privacy level chosen for each post; it may not be defaulted.',
        'Set per_platform.tiktok.privacy to public, followers, friends or private (ask the brand).',
      );
    }
    const wanted = this.audited() ? TT_PRIVACY[req.content.privacy]! : 'SELF_ONLY';
    if (!options.includes(wanted)) {
      throw new AdapterError(
        'invalid',
        `This TikTok account does not allow "${req.content.privacy}" (allowed: ${options.join(', ')}).`,
        'Pick an allowed privacy level in per_platform.tiktok.privacy.',
      );
    }
    return wanted;
  }

  async publish(req: PublishRequest): Promise<PublishResult> {
    const cp = req.checkpoint;
    if (typeof cp.post_id === 'string') return this.result(cp);
    const item = req.media[0];
    if (!item || item.kind !== 'video' || req.media.length !== 1)
      throw new AdapterError('invalid', 'A TikTok post is exactly one video.', 'Attach one video.');
    const token = req.account.token;

    const stale =
      typeof cp.upload_url_at === 'string' &&
      Date.now() - new Date(cp.upload_url_at).getTime() > UPLOAD_URL_MS;
    if (typeof cp.publish_id !== 'string' || (!cp.upload_done && stale)) {
      const info = await this.post(
        '/post/publish/creator_info/query/',
        token,
        {},
        'TikTok creator info',
      );
      const maxS = Number(info.max_video_post_duration_sec ?? 0);
      if (maxS && item.durationMs && item.durationMs / 1000 > maxS) {
        throw new AdapterError(
          'invalid',
          `The video is ${Math.round(item.durationMs / 1000)} s; this account may post at most ${maxS} s.`,
          'Trim the video or make a shorter one.',
        );
      }
      const privacy = this.privacy(req, (info.privacy_level_options as string[] | undefined) ?? []);
      const i = req.content.interactions ?? {};
      const plan = chunkPlan(item.bytes);
      // Direct post publishes when the upload completes: from here a crash is settled by status.
      await req.saveCheckpoint({ publish_call_at: new Date().toISOString() });
      const data = await this.post(
        '/post/publish/video/init/',
        token,
        {
          post_info: {
            title: req.content.caption.slice(0, 2200),
            privacy_level: privacy,
            disable_comment: !(i.comments ?? false) || Boolean(info.comment_disabled),
            disable_duet: !(i.duet ?? false) || Boolean(info.duet_disabled),
            disable_stitch: !(i.stitch ?? false) || Boolean(info.stitch_disabled),
            video_cover_timestamp_ms: 1000,
          },
          source_info: {
            source: 'FILE_UPLOAD',
            video_size: item.bytes,
            chunk_size: plan.chunkSize,
            total_chunk_count: plan.count,
          },
        },
        'TikTok post start',
      );
      await req.saveCheckpoint({
        publish_id: idOf(data.publish_id, 'TikTok post start'),
        upload_url: String(data.upload_url),
        upload_url_at: new Date().toISOString(),
        chunks_done: 0,
        upload_done: false,
        privacy,
      });
    }

    if (!req.checkpoint.upload_done) await this.upload(req);
    return this.poll(req);
  }

  /** PUT the chunks in order; the checkpoint records each, so a retry continues where it stopped. */
  private async upload(req: PublishRequest): Promise<void> {
    const item = req.media[0]!;
    const plan = chunkPlan(item.bytes);
    const url = trustedUrl(req.checkpoint.upload_url, TRUSTED_HOSTS.tiktok, 'TikTok upload');
    for (let n = Number(req.checkpoint.chunks_done ?? 0); n < plan.count; n += 1) {
      const start = n * plan.chunkSize;
      const end = n === plan.count - 1 ? item.bytes : start + plan.chunkSize;
      const bytes = await item.readRange(start, end);
      const res = await call(
        this.fetchFn,
        url,
        {
          method: 'PUT',
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Length': String(bytes.length),
            'Content-Range': `bytes ${start}-${end - 1}/${item.bytes}`,
          },
          body: new Uint8Array(bytes),
        },
        'TikTok upload',
      );
      if (res.status !== 201 && res.status !== 206 && !res.ok)
        throw this.fail(res.status, (await readJson(res)) as TikTokBody, 'TikTok upload');
      await req.saveCheckpoint({
        chunks_done: n + 1,
        ...(n + 1 === plan.count ? { upload_done: true } : {}),
      });
    }
  }

  private async status(req: PublishRequest): Promise<Record<string, unknown>> {
    return this.post(
      '/post/publish/status/fetch/',
      req.account.token,
      { publish_id: req.checkpoint.publish_id },
      'TikTok status',
    );
  }

  private async poll(req: PublishRequest): Promise<PublishResult> {
    const s = await this.status(req);
    const status = String(s.status ?? '');
    if (status === 'PUBLISH_COMPLETE') return this.complete(req, s);
    if (status === 'FAILED') {
      // The post did not happen: the next attempt starts a new upload.
      await req.saveCheckpoint({
        publish_id: null,
        upload_url: null,
        upload_done: false,
        chunks_done: 0,
        publish_call_at: null,
      });
      throw new AdapterError(
        'invalid',
        `TikTok could not post the video (${String(s.fail_reason ?? 'unknown reason')}).`,
        'Fix the video (format, length, size) and retry_post.',
      );
    }
    if (
      typeof req.checkpoint.publish_call_at === 'string' &&
      Date.now() - new Date(req.checkpoint.publish_call_at).getTime() > PROCESSING_TIMEOUT_MS
    ) {
      throw new AdapterError(
        'invalid',
        `TikTok is still processing after 2 hours (${status}).`,
        'Check the TikTok app; if the video is not there, retry_post.',
      );
    }
    throw new AdapterError(
      'defer',
      `TikTok is processing the video (${status || 'pending'}).`,
      'Checking again shortly.',
      TT_RECHECK_MS,
    );
  }

  private async complete(req: PublishRequest, s: Record<string, unknown>): Promise<PublishResult> {
    const ids = (s.publicaly_available_post_id ?? []) as Array<string | number>;
    const cp = {
      post_id: ids.length ? String(ids[0]) : String(req.checkpoint.publish_id),
      public: ids.length > 0,
      privacy: req.checkpoint.privacy ?? null,
    };
    await req.saveCheckpoint(cp);
    return this.result({ ...req.checkpoint, ...cp });
  }

  private result(cp: Record<string, unknown>): PublishResult {
    const warnings: string[] = [];
    if (!cp.public)
      warnings.push(
        cp.privacy === 'SELF_ONLY'
          ? 'Posted as private (only the account owner can see it): the TikTok app is not audited yet, or private was chosen.'
          : 'Posted; TikTok gives the public post id after its moderation, so the link and metrics may come later.',
      );
    return { remoteId: String(cp.post_id), ...(warnings.length ? { warnings } : {}) };
  }

  /** The publish_id's status settles a crash exactly. */
  async reconcile(req: PublishRequest): Promise<ReconcileResult> {
    if (typeof req.checkpoint.post_id === 'string')
      return { state: 'published', result: this.result(req.checkpoint) };
    if (typeof req.checkpoint.publish_id !== 'string') return { state: 'not_published' };
    if (!req.checkpoint.upload_done) return { state: 'not_published' }; // incomplete uploads never post
    const s = await this.status(req);
    if (s.status === 'PUBLISH_COMPLETE')
      return { state: 'published', result: await this.complete(req, s) };
    // FAILED: nothing posted. Still processing: publish() polls from the checkpoint (no re-upload).
    return { state: 'not_published' };
  }

  async getMetrics(account: PublishAccount, ref: PublishedRef): Promise<MetricsSnapshot> {
    const fields = 'id,like_count,comment_count,share_count,view_count';
    const res = await call(
      this.fetchFn,
      `${API}/video/query/?fields=${fields}`,
      {
        method: 'POST',
        headers: this.headers(account.token),
        body: JSON.stringify({ filters: { video_ids: [ref.remoteId] } }),
      },
      'TikTok metrics',
    );
    const json = (await readJson(res)) as TikTokBody;
    if (!res.ok || (json.error?.code && json.error.code !== 'ok'))
      throw this.fail(res.status, json, 'TikTok metrics');
    const v = ((json.data?.videos ?? []) as Array<Record<string, number>>)[0];
    if (!v) {
      throw new AdapterError(
        'invalid',
        'TikTok returned no public video for this post (private posts have no metrics).',
        'Metrics exist for public posts only.',
      );
    }
    const raw: Record<string, number> = {};
    for (const [k, val] of Object.entries(v)) if (typeof val === 'number') raw[k] = val;
    return {
      ...(raw.view_count !== undefined ? { views: raw.view_count } : {}),
      ...(raw.like_count !== undefined ? { reactions: raw.like_count } : {}),
      ...(raw.comment_count !== undefined ? { comments: raw.comment_count } : {}),
      ...(raw.share_count !== undefined ? { shares: raw.share_count } : {}),
      raw,
    };
  }

  async checkHealth(account: PublishAccount): Promise<HealthResult> {
    try {
      await this.post('/post/publish/creator_info/query/', account.token, {}, 'TikTok health');
      return { ok: true };
    } catch (err) {
      const e = err as AdapterError;
      return { ok: false, needsReconnect: e.needsReconnect, message: e.message };
    }
  }
}
