import {
  AdapterError,
  elapsedSince,
  sameText,
  type AdapterCapabilities,
  type MetricsSnapshot,
  type PublishedRef,
  type HealthResult,
  type PlatformAdapter,
  type PublishAccount,
  type PublishRequest,
  type PublishResult,
  type ReconcileResult,
} from '../types.js';
import type { Graph } from './graph.js';
import { normalise, parseInsights } from './insights.js';

/**
 * Instagram professional accounts via the Instagram API with Facebook Login.
 * Flow: create container(s) → (Reels: upload the video to the resumable upload host) → check
 * FINISHED → media_publish → permalink → first comment.
 * Container ids are checkpointed, so a retry or a crash never creates a second post: a
 * container can only be published once, and we look it up before publishing again.
 * Processing is never waited for in a loop: each check that finds IN_PROGRESS throws `defer`,
 * and the worker comes back (the post keeps its place, no attempt is used).
 * Docs: https://developers.facebook.com/docs/instagram-platform/content-publishing/
 *       https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media
 */

/** Give up on a container still IN_PROGRESS after this long (containers expire after 24 h). */
export const IG_PROCESSING_TIMEOUT_MS = 60 * 60_000;
export const IG_RECHECK_IMAGE_MS = 15_000;
export const IG_RECHECK_VIDEO_MS = 30_000;

export class InstagramAdapter implements PlatformAdapter {
  readonly platform = 'instagram';
  readonly capabilities: AdapterCapabilities = {
    delete: { supported: true },
    metrics: { supported: true },
  };

  constructor(private readonly g: Graph) {}

  async publish(req: PublishRequest): Promise<PublishResult> {
    const { account, media } = req;
    if (media.length === 0)
      throw new AdapterError(
        'invalid',
        'Instagram posts need at least one image or video.',
        'Add media_ids.',
      );
    let mediaId = typeof req.checkpoint.media_id === 'string' ? req.checkpoint.media_id : undefined;

    if (!mediaId) {
      let containerId =
        typeof req.checkpoint.container_id === 'string' ? req.checkpoint.container_id : undefined;
      if (containerId && req.checkpoint.container_ready !== false) {
        const status = await this.containerStatus(account, containerId);
        if (status === 'PUBLISHED') {
          const found = await this.findRecent(req);
          if (found) return this.finish(req, found);
          throw new AdapterError(
            'invalid',
            'Instagram says this post was already published, but we cannot find it.',
            'Check the Instagram account; if the post is missing, create the post again.',
          );
        }
        if (status === 'ERROR' || status === 'EXPIRED') {
          containerId = undefined;
          await req.saveCheckpoint({ container_id: null, child_ids: null, container_ready: null });
        }
      }
      if (!containerId) {
        containerId = await this.createContainer(req);
        await req.saveCheckpoint({
          container_id: containerId,
          container_created_at: new Date().toISOString(),
        });
      }
      if (req.checkpoint.container_ready === false) {
        // A resumable Reel container: send the bytes (again from 0 after a crash).
        const v = media[0]!;
        await this.g.rupload(
          `/ig-api-upload/${this.g.version}/${containerId}`,
          account.token,
          await v.load(),
          0,
          v.bytes,
          'Instagram reel upload',
        );
        await req.saveCheckpoint({ container_ready: true });
      }
      await this.checkReady(req, containerId, media[0]!.kind === 'video');
      await this.checkQuota(account);
      await req.saveCheckpoint({ publish_call_at: new Date().toISOString() });
      const r = await this.g.post(
        `/${account.remoteId}/media_publish`,
        account.token,
        { creation_id: containerId },
        'Instagram publish',
      );
      mediaId = String(r.id ?? '');
      if (!mediaId)
        throw new AdapterError(
          'retryable',
          'Instagram returned no media id.',
          'Will check and retry.',
        );
      await req.saveCheckpoint({ media_id: mediaId });
    }
    return this.finish(req, mediaId);
  }

  private async createContainer(req: PublishRequest): Promise<string> {
    const { account, content, media } = req;
    if (media.length === 1 && media[0]!.kind === 'video') {
      // Verified 2026-12-08 (ig-user/media): media_type=REELS, upload_type=resumable, share_to_feed,
      // cover_url, thumb_offset; the response uri is rupload.facebook.com/ig-api-upload/{ver}/{id},
      // which takes the bytes with Authorization: OAuth, offset and file_size headers.
      const params: Record<string, string> = {
        media_type: 'REELS',
        upload_type: 'resumable',
        caption: content.caption,
        share_to_feed: 'true',
      };
      if (media[0]!.coverUrl) params.cover_url = media[0]!.coverUrl;
      const r = await this.g.post(
        `/${account.remoteId}/media`,
        account.token,
        params,
        'Instagram reel container',
      );
      await req.saveCheckpoint({ container_ready: false });
      return String(r.id);
    }
    if (media.length === 1) {
      const params: Record<string, string> = { image_url: media[0]!.url, caption: content.caption };
      // Verified 2026-12-08: alt_text on image containers since 2025-03-24; not for reels/stories (ig-user/media).
      if (content.alt_text) params.alt_text = content.alt_text;
      const r = await this.g.post(
        `/${account.remoteId}/media`,
        account.token,
        params,
        'Instagram container',
      );
      return String(r.id);
    }
    const children = Array.isArray(req.checkpoint.child_ids)
      ? [...(req.checkpoint.child_ids as string[])]
      : [];
    for (let i = children.length; i < media.length; i += 1) {
      const m = media[i]!;
      const params: Record<string, string> =
        m.kind === 'video'
          ? { media_type: 'VIDEO', video_url: m.url, is_carousel_item: 'true' }
          : { image_url: m.url, is_carousel_item: 'true' };
      if (content.alt_text && m.kind === 'image') params.alt_text = content.alt_text;
      const r = await this.g.post(
        `/${account.remoteId}/media`,
        account.token,
        params,
        `Instagram carousel item ${i + 1}`,
      );
      children.push(String(r.id));
      await req.saveCheckpoint({
        child_ids: children,
        container_created_at: req.checkpoint.container_created_at ?? new Date().toISOString(),
      });
    }
    const anyVideo = media.some((m) => m.kind === 'video');
    for (const child of children) await this.checkReady(req, child, anyVideo);
    const r = await this.g.post(
      `/${account.remoteId}/media`,
      account.token,
      { media_type: 'CAROUSEL', children: children.join(','), caption: content.caption },
      'Instagram carousel container',
    );
    return String(r.id);
  }

  private async containerStatus(account: PublishAccount, id: string): Promise<string> {
    const r = await this.g.get(
      `/${id}`,
      account.token,
      { fields: 'status_code,status' },
      'Instagram container status',
    );
    return String(r.status_code ?? 'UNKNOWN');
  }

  /** One status check. FINISHED returns; IN_PROGRESS defers (no blocking wait); errors fail. */
  private async checkReady(req: PublishRequest, id: string, video: boolean): Promise<void> {
    const s = await this.containerStatus(req.account, id);
    if (s === 'FINISHED' || s === 'PUBLISHED') return;
    if (s === 'ERROR' || s === 'EXPIRED') {
      await req.saveCheckpoint({ container_id: null, child_ids: null, container_ready: null });
      throw new AdapterError(
        'invalid',
        `Instagram could not process the media (${s}).`,
        video
          ? 'Check the video meets the Reels rules (call prepare_media), then retry_post.'
          : 'Check that the image is a valid JPEG at a public URL (call prepare_media), then retry_post.',
        undefined,
        'media_processing_failed',
      );
    }
    if (elapsedSince(req.checkpoint.container_created_at) > IG_PROCESSING_TIMEOUT_MS) {
      await req.saveCheckpoint({ container_id: null, child_ids: null, container_ready: null });
      throw new AdapterError(
        'invalid',
        'Instagram has been processing the media for over an hour.',
        'retry_post to start again with a fresh upload.',
        undefined,
        'processing_timeout',
      );
    }
    throw new AdapterError(
      'defer',
      `Instagram is still processing the ${video ? 'video' : 'media'}.`,
      'Checking again shortly.',
      video ? IG_RECHECK_VIDEO_MS : IG_RECHECK_IMAGE_MS,
      'media_processing',
    );
  }

  // Resolved 2026-12-08: the content_publishing_limit reference says quota_total is "currently 50";
  // the publishing guide says both 100 and 50. We enforce 50 and read quota_total live.
  private async checkQuota(account: PublishAccount): Promise<void> {
    try {
      const r = await this.g.get(
        `/${account.remoteId}/content_publishing_limit`,
        account.token,
        { fields: 'quota_usage,config' },
        'Instagram quota',
      );
      const row = (
        (r.data ?? []) as Array<{ quota_usage?: number; config?: { quota_total?: number } }>
      )[0];
      if (
        row?.config?.quota_total !== undefined &&
        (row.quota_usage ?? 0) >= row.config.quota_total
      ) {
        throw new AdapterError(
          'rate_limited',
          `Instagram publishing limit reached (${row.quota_usage}/${row.config.quota_total} in 24 h).`,
          'The post will retry automatically when quota frees up.',
          60 * 60_000,
        );
      }
    } catch (err) {
      if (err instanceof AdapterError && err.kind === 'rate_limited') throw err;
      // Quota lookup is advisory; publishing will report a real limit if there is one.
    }
  }

  private async findRecent(req: PublishRequest): Promise<string | undefined> {
    const r = await this.g.get(
      `/${req.account.remoteId}/media`,
      req.account.token,
      { fields: 'id,caption,timestamp', limit: '10' },
      'Instagram recent media',
    );
    const items = (r.data ?? []) as Array<{ id: string; caption?: string; timestamp?: string }>;
    const since =
      new Date(
        String(req.checkpoint.publish_call_at ?? req.attemptStartedAt.toISOString()),
      ).getTime() -
      5 * 60_000;
    const hit = items.find(
      (m) =>
        sameText(m.caption ?? '', req.content.caption) &&
        (!m.timestamp || new Date(m.timestamp).getTime() >= since),
    );
    if (hit) await req.saveCheckpoint({ media_id: hit.id });
    return hit?.id;
  }

  private async finish(req: PublishRequest, mediaId: string): Promise<PublishResult> {
    const warnings: string[] = [];
    let url: string | undefined;
    try {
      const r = await this.g.get(
        `/${mediaId}`,
        req.account.token,
        { fields: 'permalink' },
        'Instagram permalink',
      );
      if (typeof r.permalink === 'string') url = r.permalink;
    } catch {
      warnings.push('Published, but the permalink could not be read yet.');
    }
    if (req.content.first_comment && !req.checkpoint.first_comment_id) {
      try {
        const c = await this.g.post(
          `/${mediaId}/comments`,
          req.account.token,
          { message: req.content.first_comment },
          'Instagram first comment',
        );
        await req.saveCheckpoint({ first_comment_id: String(c.id) });
      } catch (err) {
        warnings.push(`Published, but the first comment failed: ${(err as Error).message}`);
      }
    }
    return { remoteId: mediaId, ...(url ? { url } : {}), ...(warnings.length ? { warnings } : {}) };
  }

  async reconcile(req: PublishRequest): Promise<ReconcileResult> {
    const cp = req.checkpoint;
    if (typeof cp.media_id === 'string')
      return { state: 'published', result: await this.finish(req, cp.media_id) };
    if (typeof cp.container_id !== 'string' || cp.container_ready === false)
      return { state: 'not_published' };
    const status = await this.containerStatus(req.account, cp.container_id);
    if (status !== 'PUBLISHED') return { state: 'not_published' };
    const found = await this.findRecent(req);
    if (found) return { state: 'published', result: await this.finish(req, found) };
    return {
      state: 'unknown',
      reason:
        'Instagram marks the container as published, but the post was not found in recent media.',
    };
  }

  /** Idempotent: media that is already gone counts as deleted. */
  // Verified 2026-12-08 (ig-media reference, Deleting): DELETE /{ig-media-id} → {success, deleted_id}
  // with instagram_basic + instagram_manage_contents, Facebook Login only; non-ad posts, stories,
  // reels and whole carousels (not single carousel children).
  async delete(account: PublishAccount, remoteId: string): Promise<void> {
    try {
      await this.g.delete(`/${remoteId}`, account.token, 'Instagram delete');
    } catch (err) {
      if (
        err instanceof AdapterError &&
        err.code === 'meta_100' &&
        /does not exist|33/.test(err.message)
      )
        return;
      throw err;
    }
  }

  /** Media insights: `views` replaced impressions/plays in 2025. */
  // Verified 2026-12-08 (instagram-platform/reference/instagram-media/insights): views, reach,
  // likes, comments, saved, shares and total_interactions are valid for FEED and REELS;
  // impressions is deprecated for media created after 2024-07-02.
  async getMetrics(account: PublishAccount, ref: PublishedRef): Promise<MetricsSnapshot> {
    const r = await this.g.get(
      `/${ref.remoteId}/insights`,
      account.token,
      { metric: 'views,reach,likes,comments,shares,saved,total_interactions' },
      'Instagram insights',
    );
    return normalise(parseInsights(r), {
      views: ['views'],
      reach: ['reach'],
      reactions: ['likes'],
      comments: ['comments'],
      shares: ['shares'],
      saves: ['saved'],
    });
  }

  async checkHealth(account: PublishAccount): Promise<HealthResult> {
    try {
      await this.g.get(
        `/${account.remoteId}`,
        account.token,
        { fields: 'id,username' },
        'Instagram health',
      );
      return { ok: true };
    } catch (err) {
      if (err instanceof AdapterError)
        return { ok: false, needsReconnect: err.needsReconnect, message: err.message };
      throw err;
    }
  }
}
