import { trustedUrl, TRUSTED_HOSTS } from './trusted-url.js';
import {
  AdapterError,
  call,
  elapsedSince,
  type AdapterCapabilities,
  httpKind,
  readJson,
  type FetchFn,
  type HealthResult,
  type PlatformAdapter,
  type PublishAccount,
  type PublishRequest,
  type PublishResult,
  type ReconcileResult,
} from './types.js';

/**
 * LinkedIn personal profile posting (Posts API + Images API + Videos API), "Share on LinkedIn".
 * Company Pages need the Community Management API (Phase 2).
 * Docs: https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api
 *       https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/images-api
 *       https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/videos-api
 */

/** Give up if LinkedIn has not finished processing a video after this long. */
export const LI_PROCESSING_TIMEOUT_MS = 2 * 3_600_000;
export const LI_RECHECK_MS = 30_000;

interface UploadInstruction {
  uploadUrl: string;
  firstByte: number;
  lastByte: number;
}

const API = 'https://api.linkedin.com/rest';
// Verified 2026-12-08: the little-text grammar's Text rule lists the reserved set
// | { } @ [ ] ( ) < > # \ * _ ~ and "all reserved characters need to be escaped with a backslash,
// even if those characters are not used in one of the supported elements" (little-text-format).
// A '#' that is not a hashtag (C#, #1) is therefore escaped too.
const RESERVED = /[\\|{}@[\]()<>#*_~]/g;

/**
 * Posts API "little text": escape reserved characters, keep hashtags clickable.
 * Hashtags are found on the raw text first (so "#growth_2026" stays one tag), then each
 * plain segment is escaped. Docs: https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/little-text-format
 */
export function toLittleText(text: string): string {
  const esc = (t: string) => t.replace(RESERVED, (c) => `\\${c}`);
  const out: string[] = [];
  // A hashtag needs at least one letter: "#1" is a number, not a tag.
  const re = /(^|\s)#((?=[\p{N}_]*\p{L})[\p{L}\p{N}_]+)/gu;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const start = m.index + m[1]!.length;
    out.push(esc(text.slice(last, start)));
    // The template's value is grammar `Text`, so it is escaped like any other text.
    out.push(`{hashtag|\\#|${esc(m[2]!)}}`);
    last = start + 1 + m[2]!.length;
  }
  out.push(esc(text.slice(last)));
  return out.join('');
}

export class LinkedInAdapter implements PlatformAdapter {
  readonly platform: string = 'linkedin';
  readonly capabilities: AdapterCapabilities = {
    delete: { supported: true },
    metrics: {
      supported: false,
      reason:
        'Post analytics for personal profiles need the r_member_postAnalytics permission, which "Share on LinkedIn" apps do not get.',
      docUrl:
        'https://learn.microsoft.com/en-us/linkedin/marketing/community-management/members/post-statistics',
    },
  };

  constructor(
    protected readonly apiVersion: string,
    protected readonly fetchFn: FetchFn,
  ) {}

  /** What to tell Claude when the token is refused. */
  protected reconnectFix =
    'Reconnect LinkedIn (member tokens last ~60 days): get_connect_link with platform="linkedin".';
  protected permissionFix =
    'The LinkedIn app lacks "Share on LinkedIn" (w_member_social), or the member revoked it. Reconnect.';

  protected headers(token: string): Record<string, string> {
    return {
      Authorization: `Bearer ${token}`,
      'LinkedIn-Version': this.apiVersion,
      'X-Restli-Protocol-Version': '2.0.0',
      'Content-Type': 'application/json',
    };
  }

  protected fail(status: number, body: Record<string, unknown>, what: string): AdapterError {
    const detail = String(body.message ?? body.raw ?? `HTTP ${status}`);
    let kind = httpKind(status);
    let fix = 'Will retry automatically.';
    if (kind === 'auth') fix = this.reconnectFix;
    if (kind === 'permission') fix = this.permissionFix;
    if (kind === 'invalid') fix = 'LinkedIn rejected the post content. Fix it and retry_post.';
    if (status === 426 || /version/i.test(detail)) {
      kind = 'invalid';
      fix = `LinkedIn-Version ${this.apiVersion} may be retired: set LINKEDIN_API_VERSION to a current YYYYMM and restart (see RUNBOOK).`;
    }
    return new AdapterError(
      kind,
      `${what}: ${detail}`,
      fix,
      kind === 'rate_limited' ? 30 * 60_000 : undefined,
      `linkedin_${status}`,
    );
  }

  private async uploadImage(req: PublishRequest, index: number): Promise<string> {
    const { account, media } = req;
    const r1 = await call(
      this.fetchFn,
      `${API}/images?action=initializeUpload`,
      {
        method: 'POST',
        headers: this.headers(account.token),
        body: JSON.stringify({ initializeUploadRequest: { owner: account.remoteId } }),
      },
      'LinkedIn image init',
    );
    const b1 = await readJson(r1);
    const value = b1.value as { uploadUrl?: string; image?: string } | undefined;
    if (!r1.ok || !value?.uploadUrl || !value.image)
      throw this.fail(r1.status, b1, 'LinkedIn image upload (init)');
    const bytes = await media[index]!.load();
    const r2 = await call(
      this.fetchFn,
      trustedUrl(value.uploadUrl, TRUSTED_HOSTS.linkedin, 'LinkedIn image upload'),
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${account.token}`, 'Content-Type': media[index]!.mime },
        body: new Uint8Array(bytes),
      },
      'LinkedIn image upload',
    );
    if (!r2.ok) throw this.fail(r2.status, await readJson(r2), 'LinkedIn image upload');
    return value.image;
  }

  /**
   * Videos API, multipart: initializeUpload (instructions = byte ranges + URLs) → PUT each part,
   * keeping its ETag (checkpointed per part, so a retry resumes at the next part) →
   * finalizeUpload with the ETags in order → status checks via defer until AVAILABLE.
   */
  // Verified 2026-12-08 (videos-api): initializeUpload returns uploadInstructions {uploadUrl,
  // firstByte, lastByte}, uploadToken and thumbnailUploadUrl; parts are 4 MB; finalizeUpload takes
  // uploadedPartIds (ETags) in upload-instruction order; status WAITING_UPLOAD | PROCESSING |
  // AVAILABLE | PROCESSING_FAILED (+ processingFailureReason).
  private async uploadVideo(req: PublishRequest): Promise<string> {
    const { account } = req;
    const v = req.media[0]!;
    const cp = req.checkpoint;
    let urn = typeof cp.video_urn === 'string' ? cp.video_urn : undefined;
    if (!urn || !Array.isArray(cp.video_parts)) {
      const hasCover = Boolean(v.loadCover);
      const r1 = await call(
        this.fetchFn,
        `${API}/videos?action=initializeUpload`,
        {
          method: 'POST',
          headers: this.headers(account.token),
          body: JSON.stringify({
            initializeUploadRequest: {
              owner: account.remoteId,
              fileSizeBytes: v.bytes,
              uploadCaptions: false,
              uploadThumbnail: hasCover,
            },
          }),
        },
        'LinkedIn video init',
      );
      const b1 = await readJson(r1);
      const value = b1.value as
        | {
            video?: string;
            uploadToken?: string;
            uploadInstructions?: UploadInstruction[];
            thumbnailUploadUrl?: string;
          }
        | undefined;
      if (!r1.ok || !value?.video || !value.uploadInstructions?.length)
        throw this.fail(r1.status, b1, 'LinkedIn video upload (init)');
      urn = value.video;
      await req.saveCheckpoint({
        video_urn: urn,
        video_upload_token: value.uploadToken ?? '',
        video_parts: value.uploadInstructions,
        video_etags: [],
        video_thumbnail_url: value.thumbnailUploadUrl ?? null,
      });
    }
    if (!req.checkpoint.video_finalized) {
      const parts = req.checkpoint.video_parts as UploadInstruction[];
      const etags = [...((req.checkpoint.video_etags as string[] | undefined) ?? [])];
      for (let i = etags.length; i < parts.length; i += 1) {
        const p = parts[i]!;
        const res = await call(
          this.fetchFn,
          trustedUrl(p.uploadUrl, TRUSTED_HOSTS.linkedin, 'LinkedIn video upload'),
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: new Uint8Array(await v.readRange(p.firstByte, p.lastByte + 1)),
            signal: AbortSignal.timeout(10 * 60_000),
          },
          `LinkedIn video part ${i + 1}/${parts.length}`,
        );
        if (!res.ok)
          throw this.fail(res.status, await readJson(res), `LinkedIn video part ${i + 1}`);
        const etag = res.headers.get('etag');
        if (!etag)
          throw new AdapterError(
            'retryable',
            'LinkedIn returned no ETag for an uploaded part.',
            'Will retry.',
          );
        etags.push(etag);
        await req.saveCheckpoint({ video_etags: etags });
      }
      const thumb = req.checkpoint.video_thumbnail_url;
      if (
        typeof thumb === 'string' &&
        thumb &&
        v.loadCover &&
        !req.checkpoint.video_thumbnail_done
      ) {
        const res = await call(
          this.fetchFn,
          trustedUrl(thumb, TRUSTED_HOSTS.linkedin, 'LinkedIn video thumbnail'),
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: new Uint8Array(await v.loadCover()),
          },
          'LinkedIn video thumbnail',
        );
        if (!res.ok) throw this.fail(res.status, await readJson(res), 'LinkedIn video thumbnail');
        await req.saveCheckpoint({ video_thumbnail_done: true });
      }
      const res = await call(
        this.fetchFn,
        `${API}/videos?action=finalizeUpload`,
        {
          method: 'POST',
          headers: this.headers(account.token),
          body: JSON.stringify({
            finalizeUploadRequest: {
              video: urn,
              uploadToken: req.checkpoint.video_upload_token ?? '',
              uploadedPartIds: etags,
            },
          }),
        },
        'LinkedIn video finalize',
      );
      if (!res.ok) {
        const err = this.fail(res.status, await readJson(res), 'LinkedIn video finalize');
        // A broken multipart upload cannot be resumed: start a new upload next attempt.
        if (err.kind === 'invalid') {
          await req.saveCheckpoint({ video_urn: null, video_parts: null, video_etags: null });
          throw new AdapterError(
            'retryable',
            `${err.message} The upload starts again.`,
            'Will retry with a new upload.',
            undefined,
            err.code,
          );
        }
        throw err;
      }
      await req.saveCheckpoint({ video_finalized: new Date().toISOString() });
    }
    const st = await call(
      this.fetchFn,
      `${API}/videos/${encodeURIComponent(urn)}`,
      { headers: this.headers(account.token) },
      'LinkedIn video status',
    );
    const sb = await readJson(st);
    if (!st.ok) throw this.fail(st.status, sb, 'LinkedIn video status');
    const status = String(sb.status ?? 'UNKNOWN');
    if (status === 'AVAILABLE') return urn;
    if (status === 'PROCESSING_FAILED') {
      await req.saveCheckpoint({
        video_urn: null,
        video_parts: null,
        video_etags: null,
        video_finalized: null,
      });
      throw new AdapterError(
        'invalid',
        'LinkedIn could not process the video.',
        'Re-export the video (MP4, H.264/AAC) and post again.',
        undefined,
        'video_processing_failed',
      );
    }
    if (elapsedSince(req.checkpoint.video_finalized) > LI_PROCESSING_TIMEOUT_MS)
      throw new AdapterError(
        'invalid',
        'LinkedIn has been processing the video for over 2 hours.',
        'retry_post to upload it again.',
        undefined,
        'processing_timeout',
      );
    throw new AdapterError(
      'defer',
      `LinkedIn is processing the video (${status}).`,
      'Checking again shortly.',
      LI_RECHECK_MS,
      'media_processing',
    );
  }

  async publish(req: PublishRequest): Promise<PublishResult> {
    const { account, content, media } = req;
    let urn = typeof req.checkpoint.post_urn === 'string' ? req.checkpoint.post_urn : undefined;
    if (!urn) {
      const videoUrn = media[0]?.kind === 'video' ? await this.uploadVideo(req) : undefined;
      if (!content.caption && media.length === 0 && !content.link) {
        throw new AdapterError(
          'invalid',
          'LinkedIn post needs text, a link or an image.',
          'Add a caption or media.',
        );
      }
      const images = Array.isArray(req.checkpoint.image_urns)
        ? [...(req.checkpoint.image_urns as string[])]
        : [];
      for (let i = images.length; !videoUrn && i < media.length; i += 1) {
        images.push(await this.uploadImage(req, i));
        await req.saveCheckpoint({ image_urns: images });
      }
      const body: Record<string, unknown> = {
        author: account.remoteId,
        commentary: toLittleText(content.caption),
        visibility: 'PUBLIC',
        distribution: {
          feedDistribution: 'MAIN_FEED',
          targetEntities: [],
          thirdPartyDistributionChannels: [],
        },
        lifecycleState: 'PUBLISHED',
        isReshareDisabledByAuthor: false,
      };
      const alt = content.alt_text?.slice(0, 4086);
      if (videoUrn)
        body.content = {
          media: { id: videoUrn, ...(content.title ? { title: content.title.slice(0, 200) } : {}) },
        };
      else if (images.length === 1)
        body.content = { media: { id: images[0], ...(alt ? { altText: alt } : {}) } };
      else if (images.length > 1)
        body.content = {
          multiImage: { images: images.map((id) => ({ id, ...(alt ? { altText: alt } : {}) })) },
        };
      else if (content.link)
        body.content = {
          article: { source: content.link, title: content.title ?? new URL(content.link).hostname },
        };

      await req.saveCheckpoint({ publish_call_at: new Date().toISOString() });
      const res = await call(
        this.fetchFn,
        `${API}/posts`,
        { method: 'POST', headers: this.headers(account.token), body: JSON.stringify(body) },
        'LinkedIn publish',
      );
      if (!res.ok) throw this.fail(res.status, await readJson(res), 'LinkedIn publish');
      urn = res.headers.get('x-restli-id') ?? res.headers.get('x-linkedin-id') ?? undefined;
      if (!urn)
        throw new AdapterError(
          'invalid',
          'LinkedIn accepted the post but returned no id.',
          'Check the LinkedIn profile; the post is probably live. Do not retry blindly.',
        );
      await req.saveCheckpoint({ post_urn: urn });
    }
    return this.finish(req, urn);
  }

  protected async finish(req: PublishRequest, urn: string): Promise<PublishResult> {
    const warnings: string[] = [];
    if (req.content.first_comment && !req.checkpoint.first_comment_done) {
      try {
        const res = await call(
          this.fetchFn,
          `${API}/socialActions/${encodeURIComponent(urn)}/comments`,
          {
            method: 'POST',
            headers: this.headers(req.account.token),
            body: JSON.stringify({
              actor: req.account.remoteId,
              object: urn,
              message: { text: req.content.first_comment },
            }),
          },
          'LinkedIn first comment',
        );
        if (!res.ok) throw this.fail(res.status, await readJson(res), 'LinkedIn first comment');
        await req.saveCheckpoint({ first_comment_done: true });
      } catch (err) {
        warnings.push(`Published, but the first comment failed: ${(err as Error).message}`);
      }
    }
    return {
      remoteId: urn,
      url: `https://www.linkedin.com/feed/update/${urn}/`,
      ...(warnings.length ? { warnings } : {}),
    };
  }

  /**
   * Self-serve apps cannot list a member's posts (r_member_social is restricted), so after a
   * crash in the publish call we cannot prove either way: a human checks (needs_review).
   */
  // Verified 2026-12-08 (shared/authentication/getting-access): the open self-serve permissions
  // are profile, email and w_member_social (write-only), so a member's posts cannot be read back
  // and reconcile after a crash returns unknown.
  async reconcile(req: PublishRequest): Promise<ReconcileResult> {
    if (typeof req.checkpoint.post_urn === 'string')
      return { state: 'published', result: await this.finish(req, req.checkpoint.post_urn) };
    if (!req.checkpoint.publish_call_at) return { state: 'not_published' };
    return {
      state: 'unknown',
      reason:
        'LinkedIn does not let this app list the member’s posts; check the profile and then retry_post with confirm_not_published, or mark it done.',
    };
  }

  async delete(account: PublishAccount, remoteId: string): Promise<void> {
    const res = await call(
      this.fetchFn,
      `${API}/posts/${encodeURIComponent(remoteId)}`,
      { method: 'DELETE', headers: this.headers(account.token) },
      'LinkedIn delete',
    );
    if (!res.ok && res.status !== 404)
      throw this.fail(res.status, await readJson(res), 'LinkedIn delete');
  }

  async checkHealth(account: PublishAccount): Promise<HealthResult> {
    const res = await call(
      this.fetchFn,
      'https://api.linkedin.com/v2/userinfo',
      { headers: { Authorization: `Bearer ${account.token}` } },
      'LinkedIn health',
    );
    if (res.ok) return { ok: true };
    const err = this.fail(res.status, await readJson(res), 'LinkedIn health');
    return { ok: false, needsReconnect: err.needsReconnect, message: err.message };
  }
}
