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
import { graphError, type Graph } from './graph.js';

/**
 * Facebook Pages: text, link, single photo and multi-photo posts, plus a first comment.
 * Uses the Page access token. Photos are uploaded as files (no dependency on our public URL).
 * Docs: https://developers.facebook.com/docs/pages-api/posts
 *       https://developers.facebook.com/docs/graph-api/reference/page/photos/
 */
export class FacebookAdapter implements PlatformAdapter {
  readonly platform = 'facebook';

  constructor(private readonly g: Graph) {}

  async publish(req: PublishRequest): Promise<PublishResult> {
    const { account, content, media } = req;
    const cp = req.checkpoint;
    let postId = typeof cp.post_id === 'string' ? cp.post_id : undefined;

    if (!postId) {
      if (media.length === 0) {
        if (!content.caption && !content.link)
          throw new AdapterError(
            'invalid',
            'Facebook post needs text, a link or a photo.',
            'Add a caption or media.',
          );
        const params: Record<string, string> = { message: content.caption };
        if (content.link) params.link = content.link;
        await req.saveCheckpoint({ publish_call_at: new Date().toISOString() });
        const r = await this.g.post(
          `/${account.remoteId}/feed`,
          account.token,
          params,
          'Facebook post',
        );
        postId = String(r.id ?? '');
      } else if (media.length === 1) {
        const form = await photoForm(media[0]!, content.caption, true);
        await req.saveCheckpoint({ publish_call_at: new Date().toISOString() });
        const r = await this.g.post(
          `/${account.remoteId}/photos`,
          account.token,
          form,
          'Facebook photo',
        );
        postId = String(r.post_id ?? r.id ?? '');
      } else {
        // Upload each photo unpublished (resumable via checkpoint), then one feed post.
        const uploaded = Array.isArray(cp.photo_ids) ? [...(cp.photo_ids as string[])] : [];
        for (let i = uploaded.length; i < media.length; i += 1) {
          const form = await photoForm(media[i]!, '', false);
          const r = await this.g.post(
            `/${account.remoteId}/photos`,
            account.token,
            form,
            `Facebook photo ${i + 1}`,
          );
          uploaded.push(String(r.id));
          await req.saveCheckpoint({ photo_ids: uploaded });
        }
        const params: Record<string, string> = { message: content.caption };
        uploaded.forEach((id, i) => {
          params[`attached_media[${i}]`] = JSON.stringify({ media_fbid: id });
        });
        await req.saveCheckpoint({ publish_call_at: new Date().toISOString() });
        const r = await this.g.post(
          `/${account.remoteId}/feed`,
          account.token,
          params,
          'Facebook multi-photo post',
        );
        postId = String(r.id ?? '');
      }
      if (!postId)
        throw new AdapterError(
          'retryable',
          'Facebook returned no post id.',
          'Will check and retry.',
        );
      await req.saveCheckpoint({ post_id: postId });
    }
    return this.finish(req, postId);
  }

  private async finish(req: PublishRequest, postId: string): Promise<PublishResult> {
    const warnings: string[] = [];
    let url = `https://www.facebook.com/${postId}`;
    try {
      const r = await this.g.get(
        `/${postId}`,
        req.account.token,
        { fields: 'permalink_url' },
        'Facebook permalink',
      );
      if (typeof r.permalink_url === 'string') url = r.permalink_url;
    } catch {
      // The post is live; a missing permalink is not a failure.
    }
    if (req.content.first_comment && !req.checkpoint.first_comment_id) {
      try {
        const c = await this.g.post(
          `/${postId}/comments`,
          req.account.token,
          { message: req.content.first_comment },
          'Facebook first comment',
        );
        await req.saveCheckpoint({ first_comment_id: String(c.id) });
      } catch (err) {
        warnings.push(`Published, but the first comment failed: ${(err as Error).message}`);
      }
    }
    return { remoteId: postId, url, ...(warnings.length ? { warnings } : {}) };
  }

  async reconcile(req: PublishRequest): Promise<ReconcileResult> {
    const cp = req.checkpoint;
    if (typeof cp.post_id === 'string')
      return { state: 'published', result: await this.finish(req, cp.post_id) };
    if (!cp.publish_call_at) return { state: 'not_published' };
    // The publish call was sent but we never saw the answer: look for the post.
    const since = Math.floor(new Date(String(cp.publish_call_at)).getTime() / 1000) - 120;
    const r = await this.g.get(
      `/${req.account.remoteId}/feed`,
      req.account.token,
      {
        fields: 'id,message,created_time',
        since: String(since),
        limit: '25',
      },
      'Facebook reconcile',
    );
    const posts = (r.data ?? []) as Array<{ id: string; message?: string }>;
    const hit = posts.find((p) => sameText(p.message, req.content.caption));
    if (hit) {
      await req.saveCheckpoint({ post_id: hit.id });
      return { state: 'published', result: await this.finish(req, hit.id) };
    }
    if (!req.content.caption)
      return {
        state: 'unknown',
        reason: 'Captionless Facebook post: cannot match it in the feed.',
      };
    return { state: 'not_published' };
  }

  async delete(account: PublishAccount, remoteId: string): Promise<void> {
    await this.g.delete(`/${remoteId}`, account.token, 'Facebook delete');
  }

  async checkHealth(account: PublishAccount): Promise<HealthResult> {
    try {
      await this.g.get(
        `/${account.remoteId}`,
        account.token,
        { fields: 'id,name' },
        'Facebook health',
      );
      return { ok: true };
    } catch (err) {
      if (err instanceof AdapterError)
        return { ok: false, needsReconnect: err.needsReconnect, message: err.message };
      throw err;
    }
  }
}

// VERIFY: the Pages photo endpoint has no documented alt-text field, so alt_text is not sent to Facebook.
async function photoForm(
  m: PublishRequest['media'][number],
  caption: string,
  published: boolean,
): Promise<FormData> {
  const form = new FormData();
  const bytes = await m.load();
  form.set('source', new Blob([new Uint8Array(bytes)], { type: m.mime }), 'photo.jpg');
  if (caption) form.set('caption', caption);
  form.set('published', published ? 'true' : 'false');
  return form;
}

export { graphError };
