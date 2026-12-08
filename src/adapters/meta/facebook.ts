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
import { graphError, type Graph } from './graph.js';
import { normalise, parseInsights, summaryCount } from './insights.js';

/**
 * Facebook Pages: text, link, single photo and multi-photo posts, Page videos and Reels, plus a
 * first comment. Uses the Page access token. Photos are uploaded as files (no dependency on our
 * public URL); videos are uploaded in chunks (feed) or through the resumable upload host (Reels).
 * Docs: https://developers.facebook.com/docs/pages-api/posts
 *       https://developers.facebook.com/docs/graph-api/reference/page/photos/
 *       https://developers.facebook.com/docs/video-api/guides/publishing
 *       https://developers.facebook.com/docs/video-api/guides/reels-publishing
 */

/** Chunk size for Page video uploads (Meta returns the next range; this caps what we ask for). */
export const FB_CHUNK_BYTES = 8 * 1024 * 1024;
/** How long Meta may take to process a video before we give up and ask a human. */
export const FB_PROCESSING_TIMEOUT_MS = 2 * 3_600_000;
/** Delay between processing checks (each check is one worker visit, never a blocking loop). */
export const FB_PROCESSING_RECHECK_MS = 30_000;

interface VideoState {
  status: string;
  failed: boolean;
  error: string | undefined;
  /** The finish call landed (publishing started or done). */
  finished: boolean;
  /** Processed and visible. */
  live: boolean;
}

export class FacebookAdapter implements PlatformAdapter {
  readonly platform = 'facebook';
  readonly capabilities: AdapterCapabilities = {
    delete: { supported: true },
    metrics: { supported: true },
  };

  constructor(private readonly g: Graph) {}

  async publish(req: PublishRequest): Promise<PublishResult> {
    const { account, content, media } = req;
    const cp = req.checkpoint;
    let postId = typeof cp.post_id === 'string' ? cp.post_id : undefined;

    if (!postId && media[0]?.kind === 'video') {
      return content.format === 'reel' ? this.publishReel(req) : this.publishVideo(req);
    }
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

  /**
   * Page video, chunked: start → transfer (one chunk per call, offsets checkpointed so a retry
   * resumes where it stopped) → finish (the irreversible call) → processing checks via defer.
   */
  // VERIFY: Page video chunked upload is upload_phase start/transfer/finish on graph-video.facebook.com with upload_session_id, start_offset/end_offset and video_file_chunk (developers.facebook.com/docs/video-api/guides/publishing).
  private async publishVideo(req: PublishRequest): Promise<PublishResult> {
    const { account, content } = req;
    const v = req.media[0]!;
    const cp = req.checkpoint;
    if (!cp.finished_at) {
      let session = typeof cp.upload_session_id === 'string' ? cp.upload_session_id : undefined;
      let start = typeof cp.next_offset === 'number' ? cp.next_offset : 0;
      let end = typeof cp.end_offset === 'number' ? cp.end_offset : 0;
      if (!session) {
        const r = await this.g.postVideo(
          `/${account.remoteId}/videos`,
          account.token,
          { upload_phase: 'start', file_size: String(v.bytes) },
          'Facebook video upload (start)',
        );
        session = String(r.upload_session_id ?? '');
        start = Number(r.start_offset ?? 0);
        end = Number(r.end_offset ?? 0);
        if (!session)
          throw new AdapterError('retryable', 'Facebook gave no upload session.', 'Will retry.');
        await req.saveCheckpoint({
          upload_session_id: session,
          video_id: String(r.video_id ?? ''),
          next_offset: start,
          end_offset: end,
        });
      }
      while (start < end) {
        const stop = Math.min(end, start + FB_CHUNK_BYTES, v.bytes);
        const form = new FormData();
        form.set('upload_phase', 'transfer');
        form.set('upload_session_id', session);
        form.set('start_offset', String(start));
        form.set(
          'video_file_chunk',
          new Blob([new Uint8Array(await v.readRange(start, stop))], {
            type: 'application/octet-stream',
          }),
          'chunk',
        );
        let r: Record<string, unknown>;
        try {
          r = await this.g.postVideo(
            `/${account.remoteId}/videos`,
            account.token,
            form,
            'Facebook video upload (transfer)',
          );
        } catch (err) {
          // An expired or unknown session cannot resume: start a new one on the next attempt.
          if (err instanceof AdapterError && err.kind === 'invalid')
            await req.saveCheckpoint({ upload_session_id: null, next_offset: 0, end_offset: 0 });
          throw err;
        }
        start = Number(r.start_offset ?? end);
        end = Number(r.end_offset ?? end);
        await req.saveCheckpoint({ next_offset: start, end_offset: end });
      }
      await req.saveCheckpoint({ publish_call_at: new Date().toISOString() });
      const params: Record<string, string> = {
        upload_phase: 'finish',
        upload_session_id: session,
        description: content.caption,
        published: 'true',
      };
      if (content.title) params.title = content.title;
      await this.finishOnce(req, String(req.checkpoint.video_id ?? ''), () =>
        this.g.postVideo(
          `/${account.remoteId}/videos`,
          account.token,
          params,
          'Facebook video upload (finish)',
        ),
      );
    }
    const videoId = String(req.checkpoint.video_id ?? '');
    await this.checkProcessed(req, videoId);
    await req.saveCheckpoint({ post_id: videoId });
    return this.finish(req, videoId);
  }

  /**
   * Reel: start (gets a video id) → one upload to rupload (resent from 0 on retry, same video
   * id) → finish with video_state=PUBLISHED (irreversible) → processing checks via defer.
   */
  // VERIFY: Reels publishing is /{page}/video_reels upload_phase start → rupload.facebook.com/video-upload/{ver}/{video_id} (offset, file_size headers) → finish with video_state=PUBLISHED; 30 API-published reels per Page per 24 h (developers.facebook.com/docs/video-api/guides/reels-publishing).
  private async publishReel(req: PublishRequest): Promise<PublishResult> {
    const { account, content } = req;
    const v = req.media[0]!;
    if (!req.checkpoint.finished_at) {
      let videoId = typeof req.checkpoint.video_id === 'string' ? req.checkpoint.video_id : '';
      if (!videoId) {
        const r = await this.g.post(
          `/${account.remoteId}/video_reels`,
          account.token,
          { upload_phase: 'start' },
          'Facebook reel (start)',
        );
        videoId = String(r.video_id ?? '');
        if (!videoId)
          throw new AdapterError('retryable', 'Facebook gave no reel video id.', 'Will retry.');
        await req.saveCheckpoint({ video_id: videoId });
      }
      if (!req.checkpoint.uploaded) {
        await this.g.rupload(
          `/video-upload/${this.g.version}/${videoId}`,
          account.token,
          await v.load(),
          0,
          v.bytes,
          'Facebook reel upload',
        );
        await req.saveCheckpoint({ uploaded: true });
      }
      await req.saveCheckpoint({ publish_call_at: new Date().toISOString() });
      const params: Record<string, string> = {
        upload_phase: 'finish',
        video_id: videoId,
        video_state: 'PUBLISHED',
        description: content.caption,
      };
      if (content.title) params.title = content.title;
      await this.finishOnce(req, videoId, () =>
        this.g.post(
          `/${account.remoteId}/video_reels`,
          account.token,
          params,
          'Facebook reel (finish)',
        ),
      );
    }
    const videoId = String(req.checkpoint.video_id);
    await this.checkProcessed(req, videoId);
    await req.saveCheckpoint({ post_id: videoId });
    return {
      ...(await this.finish(req, videoId)),
      url: `https://www.facebook.com/reel/${videoId}`,
    };
  }

  /**
   * Send the finish call. If it fails as "invalid" but the video already shows as published
   * (a retry after a lost response), that is success, not an error.
   */
  private async finishOnce(
    req: PublishRequest,
    videoId: string,
    send: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await send();
    } catch (err) {
      if (!(err instanceof AdapterError && err.kind === 'invalid' && videoId)) throw err;
      if (!(await this.videoState(req, videoId)).finished) throw err;
    }
    await req.saveCheckpoint({ finished_at: new Date().toISOString() });
  }

  private async videoState(req: PublishRequest, videoId: string): Promise<VideoState> {
    const r = await this.g.get(
      `/${videoId}`,
      req.account.token,
      { fields: 'status' },
      'Facebook video status',
    );
    const st = (r.status ?? {}) as {
      video_status?: string;
      processing_phase?: { status?: string; errors?: Array<{ message?: string }> };
      publishing_phase?: { status?: string; publish_status?: string };
    };
    const pub = st.publishing_phase;
    return {
      status: st.video_status ?? 'unknown',
      failed: st.video_status === 'error' || st.processing_phase?.status === 'error',
      error: st.processing_phase?.errors?.[0]?.message,
      finished:
        pub?.status === 'complete' ||
        pub?.status === 'in_progress' ||
        pub?.publish_status === 'published',
      live: st.video_status === 'ready' && (pub?.status === undefined || pub.status === 'complete'),
    };
  }

  /** One processing check: returns when live, throws defer while processing, invalid on error. */
  // VERIFY: a video's status field has video_status (ready/processing/error), processing_phase and publishing_phase.status (not_started/in_progress/complete) (developers.facebook.com/docs/graph-api/reference/video/).
  private async checkProcessed(req: PublishRequest, videoId: string): Promise<void> {
    const st = await this.videoState(req, videoId);
    if (st.failed) {
      const why = st.error ?? 'processing failed';
      throw new AdapterError(
        'invalid',
        `Facebook could not process the video: ${why}.`,
        'Re-export the video (MP4, H.264/AAC) and post it again.',
        undefined,
        'video_processing_failed',
      );
    }
    if (st.live) return;
    if (elapsedSince(req.checkpoint.finished_at) > FB_PROCESSING_TIMEOUT_MS) {
      throw new AdapterError(
        'invalid',
        'Facebook has been processing the video for over 2 hours.',
        'Check the Page: if the video is not there, retry_post with confirm_not_published: true.',
        undefined,
        'processing_timeout',
      );
    }
    throw new AdapterError(
      'defer',
      `Facebook is processing the video (${st.status}).`,
      'Checking again shortly.',
      FB_PROCESSING_RECHECK_MS,
      'media_processing',
    );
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
    if (typeof cp.video_id === 'string' && cp.video_id) {
      // A video is one object: finishing it again cannot make a second post, so publish()
      // can safely resume. Record whether the finish call already landed.
      if ((await this.videoState(req, cp.video_id)).finished)
        await req.saveCheckpoint({ finished_at: cp.finished_at ?? new Date().toISOString() });
      return { state: 'not_published' };
    }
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

  /** Idempotent: a post that is already gone counts as deleted. */
  // VERIFY: DELETE /{post-id} (and /{video-id}) with the Page token removes the post; a missing object answers code 100 subcode 33 (developers.facebook.com/docs/pages-api/posts).
  async delete(account: PublishAccount, remoteId: string): Promise<void> {
    try {
      await this.g.delete(`/${remoteId}`, account.token, 'Facebook delete');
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

  /**
   * Post insights. Since the 2025 metric deprecations, views/reach are post_media_view and
   * post_total_media_view_unique (post_impressions* are deprecated). Videos use video_insights;
   * Reels report blue_reels_play_count.
   */
  // VERIFY: Page post metrics post_media_view / post_total_media_view_unique / post_clicks replace post_impressions*; video_insights total_video_views and Reels blue_reels_play_count / post_impressions_unique (developers.facebook.com/docs/graph-api/reference/insights).
  async getMetrics(account: PublishAccount, ref: PublishedRef): Promise<MetricsSnapshot> {
    if (ref.kind === 'video') {
      const metric =
        ref.format === 'reel'
          ? 'blue_reels_play_count,post_impressions_unique,post_video_likes_by_reaction_type,post_video_social_actions'
          : 'total_video_views,total_video_impressions_unique,total_video_reactions_by_type_total';
      const r = await this.g.get(
        `/${ref.remoteId}/video_insights`,
        account.token,
        { metric },
        'Facebook video insights',
      );
      return normalise(parseInsights(r), {
        views: ['blue_reels_play_count', 'total_video_views'],
        reach: ['post_impressions_unique', 'total_video_impressions_unique'],
        reactions: ['post_video_likes_by_reaction_type', 'total_video_reactions_by_type_total'],
        shares: ['post_video_social_actions'],
      });
    }
    const [ins, fields] = await Promise.all([
      this.g.get(
        `/${ref.remoteId}/insights`,
        account.token,
        { metric: 'post_media_view,post_total_media_view_unique,post_clicks' },
        'Facebook post insights',
      ),
      this.g.get(
        `/${ref.remoteId}`,
        account.token,
        {
          fields:
            'shares,reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0)',
        },
        'Facebook post counts',
      ),
    ]);
    const raw = parseInsights(ins);
    const reactions = summaryCount(fields, 'reactions');
    const comments = summaryCount(fields, 'comments');
    const shares = summaryCount(fields, 'shares');
    if (reactions !== undefined) raw.reactions = reactions;
    if (comments !== undefined) raw.comments = comments;
    if (shares !== undefined) raw.shares = shares;
    return normalise(raw, {
      views: ['post_media_view'],
      reach: ['post_total_media_view_unique'],
      clicks: ['post_clicks'],
      reactions: ['reactions'],
      comments: ['comments'],
      shares: ['shares'],
    });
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
