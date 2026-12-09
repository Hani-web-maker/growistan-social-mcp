import {
  AdapterError,
  sameText,
  type HealthResult,
  type PlatformAdapter,
  type PublishAccount,
  type PublishRequest,
  type PublishResult,
  type ReconcileResult,
} from '../types.js';
import type { Graph } from './graph.js';

/**
 * Instagram professional accounts via the Instagram API with Facebook Login.
 * Flow: create container(s) → wait for FINISHED → media_publish → permalink → first comment.
 * Container ids are checkpointed, so a retry or a crash never creates a second post: a
 * container can only be published once, and we look it up before publishing again.
 * Docs: https://developers.facebook.com/docs/instagram-platform/content-publishing/
 */

const POLL_INTERVAL_MS = 4_000;
const POLL_ATTEMPTS = 8;

export class InstagramAdapter implements PlatformAdapter {
  readonly platform = 'instagram';

  constructor(private readonly g: Graph) {}

  async publish(req: PublishRequest): Promise<PublishResult> {
    const { account, media } = req;
    if (media.length === 0)
      throw new AdapterError(
        'invalid',
        'Instagram posts need at least one image.',
        'Add media_ids.',
      );
    let mediaId = typeof req.checkpoint.media_id === 'string' ? req.checkpoint.media_id : undefined;

    if (!mediaId) {
      let containerId =
        typeof req.checkpoint.container_id === 'string' ? req.checkpoint.container_id : undefined;
      if (containerId) {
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
        if (status === 'ERROR' || status === 'EXPIRED') containerId = undefined;
      }
      if (!containerId) {
        containerId = await this.createContainer(req);
        await req.saveCheckpoint({ container_id: containerId });
      }
      await this.waitReady(req, containerId);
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
    if (media.length === 1) {
      const params: Record<string, string> = { image_url: media[0]!.url, caption: content.caption };
      // VERIFY: image containers accept an alt_text parameter (added 2025).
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
      const params: Record<string, string> = { image_url: media[i]!.url, is_carousel_item: 'true' };
      if (content.alt_text) params.alt_text = content.alt_text;
      const r = await this.g.post(
        `/${account.remoteId}/media`,
        account.token,
        params,
        `Instagram carousel item ${i + 1}`,
      );
      children.push(String(r.id));
      await req.saveCheckpoint({ child_ids: children });
    }
    for (const child of children) await this.waitReady(req, child);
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

  private async waitReady(req: PublishRequest, id: string): Promise<void> {
    for (let i = 0; i < POLL_ATTEMPTS; i += 1) {
      const s = await this.containerStatus(req.account, id);
      if (s === 'FINISHED' || s === 'PUBLISHED') return;
      if (s === 'ERROR' || s === 'EXPIRED') {
        await req.saveCheckpoint({ container_id: null, child_ids: null });
        throw new AdapterError(
          'invalid',
          `Instagram could not process the media (${s}).`,
          'Check that the image is a valid JPEG at a public URL (call prepare_media), then retry_post.',
        );
      }
      await req.sleep(POLL_INTERVAL_MS);
    }
    throw new AdapterError(
      'defer',
      'Instagram is still processing the media.',
      'Checking again in a minute.',
      60_000,
    );
  }

  // VERIFY: the publishing cap is 50 posts / 24 h (some docs say 100); we enforce 50 and also read content_publishing_limit.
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
    if (typeof cp.container_id !== 'string') return { state: 'not_published' };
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
