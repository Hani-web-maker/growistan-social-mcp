import {
  AdapterError,
  call,
  elapsedSince,
  httpKind,
  idOf,
  readJson,
  sameText,
  type AdapterCapabilities,
  type FetchFn,
  type HealthResult,
  type MetricsSnapshot,
  type PlatformAdapter,
  type PublishAccount,
  type PublishedRef,
  type PublishMediaItem,
  type PublishRequest,
  type PublishResult,
  type ReconcileResult,
} from './types.js';

/**
 * X API v2: media upload (initialize → append → finalize → status), then POST /2/tweets.
 * Docs: https://docs.x.com/x-api/posts/create-post
 *       https://docs.x.com/x-api/media/quickstart/media-upload-chunked
 *       https://docs.x.com/x-api/posts/delete-post
 *       https://docs.x.com/x-api/posts/post-lookup-by-post-id
 * Off unless X_ENABLED=true (paid API; the owner decides).
 */

const API = 'https://api.x.com/2';
/** Append segments (bounded memory per request). */
export const X_SEGMENT = 4 * 1024 * 1024;
export const X_RECHECK_MS = 10_000;
const PROCESSING_TIMEOUT_MS = 30 * 60_000;

export class XAdapter implements PlatformAdapter {
  readonly platform = 'x';
  readonly capabilities: AdapterCapabilities = {
    delete: { supported: true },
    metrics: { supported: true },
  };

  constructor(private readonly fetchFn: FetchFn) {}

  private fail(res: Response, body: Record<string, unknown>, what: string): AdapterError {
    const status = res.status;
    const errs = (body.errors as Array<{ message?: string; detail?: string }> | undefined) ?? [];
    const detail = String(
      body.detail ?? body.title ?? errs[0]?.message ?? errs[0]?.detail ?? `HTTP ${status}`,
    );
    let kind = httpKind(status);
    let fix = 'Will retry automatically.';
    let retry: number | undefined;
    if (kind === 'auth') fix = 'Reconnect X: get_connect_link with platform="x".';
    if (kind === 'permission') {
      // 403 is also "your API plan does not include this": not a reconnect.
      if (
        /client-not-enrolled|not permitted|plan|access level/i.test(detail + JSON.stringify(body))
      ) {
        kind = 'invalid';
        fix = 'The X developer plan does not allow this; check the plan in the X developer portal.';
      } else
        fix = 'The X app lacks tweet.write/media.write, or the user revoked access. Reconnect.';
    }
    if (/duplicate/i.test(detail)) {
      kind = 'invalid';
      fix = 'X refuses an identical post: change the text.';
    }
    if (kind === 'rate_limited') {
      const reset = Number(res.headers.get('x-rate-limit-reset'));
      retry =
        Number.isFinite(reset) && reset > 0
          ? Math.max(60_000, reset * 1000 - Date.now())
          : 15 * 60_000;
      fix = 'X rate limit; it will retry after the window resets.';
    }
    if (kind === 'invalid' && fix === 'Will retry automatically.')
      fix = 'X rejected the post. Fix what the message says and retry_post.';
    return new AdapterError(kind, `${what}: ${detail.slice(0, 300)}`, fix, retry, `x_${status}`);
  }

  private async json(url: string, token: string, init: RequestInit, what: string) {
    const res = await call(
      this.fetchFn,
      url,
      {
        ...init,
        headers: { Authorization: `Bearer ${token}`, ...(init.headers as Record<string, string>) },
      },
      what,
    );
    const body = await readJson(res);
    if (!res.ok) throw this.fail(res, body, what);
    return body;
  }

  /** Upload one item; checkpoint per item and per segment so retries resume. */
  private async upload(req: PublishRequest, i: number, m: PublishMediaItem): Promise<string> {
    const key = `media_${i}`;
    const st =
      (req.checkpoint[key] as
        { id?: string; sent?: number; finalized?: boolean; at?: string } | undefined) ?? {};
    const token = req.account.token;
    if (!st.id) {
      const init = await this.json(
        `${API}/media/upload/initialize`,
        token,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            media_type: m.mime,
            total_bytes: m.bytes,
            media_category: m.kind === 'video' ? 'tweet_video' : 'tweet_image',
          }),
        },
        'X media initialize',
      );
      st.id = idOf(
        (init.data as { id?: string } | undefined)?.id ?? init.media_id_string ?? init.id,
        'X media initialize',
      );
      st.sent = 0;
      await req.saveCheckpoint({ [key]: { ...st } });
    }
    if (!st.finalized) {
      for (let seg = st.sent ?? 0; seg * X_SEGMENT < m.bytes; seg += 1) {
        const part = await m.readRange(seg * X_SEGMENT, Math.min((seg + 1) * X_SEGMENT, m.bytes));
        const form = new FormData();
        form.set('segment_index', String(seg));
        form.set('media', new Blob([new Uint8Array(part)]), 'media');
        await this.json(
          `${API}/media/upload/${st.id}/append`,
          token,
          { method: 'POST', body: form },
          'X media append',
        );
        st.sent = seg + 1;
        await req.saveCheckpoint({ [key]: { ...st } });
      }
      const fin = await this.json(
        `${API}/media/upload/${st.id}/finalize`,
        token,
        { method: 'POST' },
        'X media finalize',
      );
      st.finalized = true;
      st.at = new Date().toISOString();
      await req.saveCheckpoint({ [key]: { ...st } });
      this.processing(fin, st.at);
    } else {
      const s = await this.json(
        `${API}/media/upload?command=STATUS&media_id=${st.id}`,
        token,
        {},
        'X media status',
      );
      this.processing(s, st.at);
    }
    return st.id;
  }

  /** Throw `defer` while X is still processing a video; `invalid` if it failed. */
  private processing(body: Record<string, unknown>, at?: string): void {
    const info = ((body.data as Record<string, unknown> | undefined)?.processing_info ??
      body.processing_info) as
      { state?: string; check_after_secs?: number; error?: { message?: string } } | undefined;
    if (!info?.state || info.state === 'succeeded') return;
    if (info.state === 'failed')
      throw new AdapterError(
        'invalid',
        `X could not process the media (${info.error?.message ?? 'failed'}).`,
        'Check the video (MP4, H.264/AAC, ≤ 512 MB) and retry_post.',
      );
    if (elapsedSince(at) > PROCESSING_TIMEOUT_MS)
      throw new AdapterError(
        'invalid',
        'X did not finish processing the video within 30 minutes.',
        'retry_post later.',
      );
    throw new AdapterError(
      'defer',
      `X is processing the media (${info.state}).`,
      'Checking again shortly.',
      Math.max(X_RECHECK_MS, (info.check_after_secs ?? 0) * 1000),
    );
  }

  async publish(req: PublishRequest): Promise<PublishResult> {
    if (typeof req.checkpoint.tweet_id === 'string') return this.result(req.checkpoint.tweet_id);
    const ids: string[] = [];
    for (const [i, m] of req.media.entries()) ids.push(await this.upload(req, i, m));
    await req.saveCheckpoint({ publish_call_at: new Date().toISOString() });
    const body = await this.json(
      `${API}/tweets`,
      req.account.token,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: req.content.caption,
          ...(ids.length ? { media: { media_ids: ids } } : {}),
        }),
      },
      'X post',
    );
    const id = idOf((body.data as { id?: string } | undefined)?.id, 'X post');
    await req.saveCheckpoint({ tweet_id: id });
    return this.result(id);
  }

  private result(id: string): PublishResult {
    return { remoteId: id, url: `https://x.com/i/web/status/${id}` };
  }

  /** The user's recent posts settle a crash in the create call. */
  async reconcile(req: PublishRequest): Promise<ReconcileResult> {
    if (typeof req.checkpoint.tweet_id === 'string')
      return { state: 'published', result: this.result(req.checkpoint.tweet_id) };
    if (!req.checkpoint.publish_call_at) return { state: 'not_published' };
    const body = await this.json(
      `${API}/users/${encodeURIComponent(req.account.remoteId)}/tweets?max_results=10&tweet.fields=created_at`,
      req.account.token,
      {},
      'X recent posts',
    );
    const since = req.attemptStartedAt.getTime() - 60_000;
    const hit = (
      (body.data ?? []) as Array<{ id: string; text: string; created_at?: string }>
    ).find(
      // X shortens links to t.co: compare without URLs.
      (t) =>
        sameText(
          t.text.replace(/https?:\/\/\S+/g, ''),
          req.content.caption.replace(/https?:\/\/\S+/g, ''),
        ) &&
        (!t.created_at || new Date(t.created_at).getTime() >= since),
    );
    if (!hit) return { state: 'not_published' };
    await req.saveCheckpoint({ tweet_id: hit.id });
    return { state: 'published', result: this.result(hit.id) };
  }

  async delete(account: PublishAccount, remoteId: string): Promise<void> {
    const res = await call(
      this.fetchFn,
      `${API}/tweets/${encodeURIComponent(remoteId)}`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${account.token}` } },
      'X delete',
    );
    if (!res.ok && res.status !== 404) throw this.fail(res, await readJson(res), 'X delete');
  }

  async getMetrics(account: PublishAccount, ref: PublishedRef): Promise<MetricsSnapshot> {
    const body = await this.json(
      `${API}/tweets/${encodeURIComponent(ref.remoteId)}?tweet.fields=public_metrics`,
      account.token,
      {},
      'X metrics',
    );
    const pm =
      (body.data as { public_metrics?: Record<string, number> } | undefined)?.public_metrics ?? {};
    const raw: Record<string, number> = {};
    for (const [k, v] of Object.entries(pm)) if (typeof v === 'number') raw[k] = v;
    const reposts = raw.retweet_count ?? raw.repost_count;
    return {
      ...(raw.impression_count !== undefined ? { views: raw.impression_count } : {}),
      ...(raw.like_count !== undefined ? { reactions: raw.like_count } : {}),
      ...(raw.reply_count !== undefined ? { comments: raw.reply_count } : {}),
      ...(reposts !== undefined || raw.quote_count !== undefined
        ? { shares: (reposts ?? 0) + (raw.quote_count ?? 0) }
        : {}),
      ...(raw.bookmark_count !== undefined ? { saves: raw.bookmark_count } : {}),
      raw,
    };
  }

  async checkHealth(account: PublishAccount): Promise<HealthResult> {
    try {
      const me = await this.json(`${API}/users/me`, account.token, {}, 'X health');
      return (me.data as { id?: string } | undefined)?.id === account.remoteId
        ? { ok: true }
        : {
            ok: false,
            needsReconnect: true,
            message: 'The token belongs to a different X account.',
          };
    } catch (err) {
      const e = err as AdapterError;
      return { ok: false, needsReconnect: e.needsReconnect, message: e.message };
    }
  }
}
