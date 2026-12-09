import { classifyGraph, type GraphErrorBody } from './meta/graph.js';
import {
  AdapterError,
  call,
  elapsedSince,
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
  type PublishRequest,
  type PublishResult,
  type ReconcileResult,
} from './types.js';

/**
 * Threads API: container → status FINISHED → threads_publish.
 * Docs: https://developers.facebook.com/docs/threads/posts
 *       https://developers.facebook.com/docs/threads/reference/publishing
 *       https://developers.facebook.com/docs/threads/troubleshooting (container status)
 *       https://developers.facebook.com/docs/threads/posts/delete-posts
 *       https://developers.facebook.com/docs/threads/insights
 */

export const THREADS_API = 'https://graph.threads.com/v1.0';
export const TH_RECHECK_MS = 30_000;
/** Containers expire "if not published within 24 hours"; give up processing well before. */
const CONTAINER_TIMEOUT_MS = 2 * 3_600_000;

const FIX: Record<string, string> = {
  auth: 'Reconnect Threads: get_connect_link with platform="threads".',
  permission:
    'The Threads app lacks a permission, or the account is not a tester while the app is unreviewed. Reconnect.',
  rate_limited: 'Threads limits posts to 250 per 24 h per account; it will retry later.',
  retryable: 'Will retry automatically.',
  defer: 'Checking again shortly.',
  invalid: 'Threads rejected the post. Fix what the message says and retry_post.',
};

export class ThreadsAdapter implements PlatformAdapter {
  readonly platform = 'threads';
  readonly capabilities: AdapterCapabilities = {
    delete: { supported: true },
    metrics: { supported: true },
  };

  constructor(private readonly fetchFn: FetchFn) {}

  private fail(status: number, body: Record<string, unknown>, what: string): AdapterError {
    const err = body.error as GraphErrorBody | undefined;
    const kind = classifyGraph(status, err);
    return new AdapterError(
      kind,
      `${what}: ${err?.message ?? `HTTP ${status}`}`,
      FIX[kind]!,
      kind === 'rate_limited' ? 60 * 60_000 : kind === 'defer' ? TH_RECHECK_MS : undefined,
      err?.code ? `threads_${err.code}` : `http_${status}`,
    );
  }

  private async api(
    path: string,
    token: string,
    what: string,
    method = 'GET',
    form?: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    const res = await call(
      this.fetchFn,
      `${THREADS_API}${path}`,
      {
        method,
        headers: { Authorization: `Bearer ${token}` },
        ...(form ? { body: new URLSearchParams(form) } : {}),
      },
      what,
    );
    const json = await readJson(res);
    if (!res.ok) throw this.fail(res.status, json, what);
    return json;
  }

  /** Build the container(s); ids are checkpointed so a retry reuses them. */
  private async container(req: PublishRequest): Promise<string> {
    const cp = req.checkpoint;
    if (typeof cp.container_id === 'string') return cp.container_id;
    const user = req.account.remoteId;
    const token = req.account.token;
    const alt: Record<string, string> = req.content.alt_text
      ? { alt_text: req.content.alt_text.slice(0, 1000) }
      : {};
    const text = req.content.caption;
    let form: Record<string, string>;
    if (req.media.length === 0) {
      form = { media_type: 'TEXT', text };
    } else if (req.media.length === 1) {
      const m = req.media[0]!;
      form =
        m.kind === 'video'
          ? { media_type: 'VIDEO', video_url: m.url, text, ...alt }
          : { media_type: 'IMAGE', image_url: m.url, text, ...alt };
    } else {
      const children = [...((cp.child_ids as string[] | undefined) ?? [])];
      for (let i = children.length; i < req.media.length; i += 1) {
        const m = req.media[i]!;
        const c = await this.api(
          `/${user}/threads`,
          token,
          'Threads carousel item',
          'POST',
          m.kind === 'video'
            ? { media_type: 'VIDEO', video_url: m.url, is_carousel_item: 'true' }
            : { media_type: 'IMAGE', image_url: m.url, is_carousel_item: 'true' },
        );
        children.push(idOf(c.id, 'Threads carousel item'));
        await req.saveCheckpoint({ child_ids: children });
      }
      form = { media_type: 'CAROUSEL', children: children.join(','), text };
    }
    const c = await this.api(`/${user}/threads`, token, 'Threads container', 'POST', form);
    const id = idOf(c.id, 'Threads container');
    await req.saveCheckpoint({ container_id: id, container_at: new Date().toISOString() });
    return id;
  }

  async publish(req: PublishRequest): Promise<PublishResult> {
    if (typeof req.checkpoint.post_id === 'string') return this.finish(req, req.checkpoint.post_id);
    const id = await this.container(req);
    const s = await this.api(
      `/${id}?fields=status,error_message`,
      req.account.token,
      'Threads container status',
    );
    const status = String(s.status ?? '');
    if (status === 'ERROR' || status === 'EXPIRED') {
      await req.saveCheckpoint({ container_id: null, child_ids: null });
      throw new AdapterError(
        status === 'EXPIRED' ? 'retryable' : 'invalid',
        `Threads could not prepare the post (${status}${s.error_message ? `: ${String(s.error_message)}` : ''}).`,
        status === 'EXPIRED'
          ? 'Will rebuild the post.'
          : 'Check the media (format, length, ratio) and retry_post.',
      );
    }
    if (status !== 'FINISHED') {
      if (elapsedSince(req.checkpoint.container_at) > CONTAINER_TIMEOUT_MS)
        throw new AdapterError(
          'invalid',
          'Threads did not finish processing within 2 hours.',
          'retry_post later or use shorter media.',
        );
      throw new AdapterError(
        'defer',
        `Threads is processing the media (${status || 'IN_PROGRESS'}).`,
        FIX.defer!,
        TH_RECHECK_MS,
      );
    }
    await req.saveCheckpoint({ publish_call_at: new Date().toISOString() });
    const p = await this.api(
      `/${req.account.remoteId}/threads_publish`,
      req.account.token,
      'Threads publish',
      'POST',
      { creation_id: id },
    );
    const postId = idOf(p.id, 'Threads publish');
    await req.saveCheckpoint({ post_id: postId });
    return this.finish(req, postId);
  }

  private async finish(req: PublishRequest, id: string): Promise<PublishResult> {
    let url = typeof req.checkpoint.permalink === 'string' ? req.checkpoint.permalink : undefined;
    if (!url) {
      try {
        const p = await this.api(`/${id}?fields=permalink`, req.account.token, 'Threads permalink');
        if (typeof p.permalink === 'string') {
          url = p.permalink;
          await req.saveCheckpoint({ permalink: url });
        }
      } catch {
        // The post is live; the link is a nicety.
      }
    }
    return { remoteId: id, ...(url ? { url } : {}) };
  }

  /** The account's recent posts settle a crash mid-publish exactly. */
  async reconcile(req: PublishRequest): Promise<ReconcileResult> {
    if (typeof req.checkpoint.post_id === 'string')
      return { state: 'published', result: await this.finish(req, req.checkpoint.post_id) };
    if (!req.checkpoint.publish_call_at) return { state: 'not_published' };
    const recent = await this.api(
      `/${req.account.remoteId}/threads?fields=id,text,timestamp,permalink&limit=10`,
      req.account.token,
      'Threads recent posts',
    );
    const since = req.attemptStartedAt.getTime() - 60_000;
    const hit = (
      (recent.data ?? []) as Array<{
        id: string;
        text?: string;
        timestamp?: string;
        permalink?: string;
      }>
    ).find(
      (p) =>
        sameText(p.text ?? '', req.content.caption) &&
        (!p.timestamp || new Date(p.timestamp).getTime() >= since),
    );
    if (hit) {
      await req.saveCheckpoint({
        post_id: hit.id,
        ...(hit.permalink ? { permalink: hit.permalink } : {}),
      });
      return { state: 'published', result: await this.finish(req, hit.id) };
    }
    return { state: 'not_published' };
  }

  async delete(account: PublishAccount, remoteId: string): Promise<void> {
    const res = await call(
      this.fetchFn,
      `${THREADS_API}/${encodeURIComponent(remoteId)}`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${account.token}` } },
      'Threads delete',
    );
    if (!res.ok && res.status !== 404)
      throw this.fail(res.status, await readJson(res), 'Threads delete');
  }

  async getMetrics(account: PublishAccount, ref: PublishedRef): Promise<MetricsSnapshot> {
    const json = await this.api(
      `/${encodeURIComponent(ref.remoteId)}/insights?metric=views,likes,replies,reposts,quotes,shares`,
      account.token,
      'Threads insights',
    );
    const raw: Record<string, number> = {};
    for (const m of (json.data ?? []) as Array<{
      name: string;
      values?: Array<{ value: number }>;
      total_value?: { value: number };
    }>) {
      const v = m.total_value?.value ?? m.values?.[0]?.value;
      if (typeof v === 'number') raw[m.name] = v;
    }
    return {
      ...(raw.views !== undefined ? { views: raw.views } : {}),
      ...(raw.likes !== undefined ? { reactions: raw.likes } : {}),
      ...(raw.replies !== undefined ? { comments: raw.replies } : {}),
      ...(raw.reposts !== undefined || raw.quotes !== undefined || raw.shares !== undefined
        ? { shares: (raw.reposts ?? 0) + (raw.quotes ?? 0) + (raw.shares ?? 0) }
        : {}),
      raw,
    };
  }

  async checkHealth(account: PublishAccount): Promise<HealthResult> {
    try {
      const me = await this.api('/me?fields=id', account.token, 'Threads health');
      return String(me.id) === account.remoteId
        ? { ok: true }
        : {
            ok: false,
            needsReconnect: true,
            message: 'The token belongs to a different Threads account.',
          };
    } catch (err) {
      const e = err as AdapterError;
      return { ok: false, needsReconnect: e.needsReconnect, message: e.message };
    }
  }
}
