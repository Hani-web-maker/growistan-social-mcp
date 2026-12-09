import {
  AdapterError,
  call,
  httpKind,
  idOf,
  readJson,
  sameText,
  type AdapterCapabilities,
  type FetchFn,
  type HealthResult,
  type PlatformAdapter,
  type PublishAccount,
  type PublishRequest,
  type PublishResult,
  type ReconcileResult,
} from './types.js';

/**
 * Google Business Profile "What's new" posts (My Business API v4 localPosts).
 * Docs: https://developers.google.com/my-business/content/posts-data
 *       https://developers.google.com/my-business/reference/rest/v4/accounts.locations.localPosts
 * Account remoteId: "accounts/{a}/locations/{l}" (connect/providers.ts GbpProvider).
 */

const V4 = 'https://mybusiness.googleapis.com/v4';
export const GBP_CTA = ['BOOK', 'ORDER', 'SHOP', 'LEARN_MORE', 'SIGN_UP', 'CALL'] as const;

interface GoogleErrorBody {
  error?: { code?: number; message?: string; status?: string; details?: unknown[] };
}

/** Google JSON error → AdapterError with a fix Claude can act on. */
export function googleError(
  platform: string,
  status: number,
  body: Record<string, unknown>,
  what: string,
  reconnect: string,
): AdapterError {
  const e = (body as GoogleErrorBody).error;
  const msg = e?.message ?? String(body.raw ?? `HTTP ${status}`);
  const reasons = JSON.stringify(e?.details ?? []) + msg;
  let kind = httpKind(status);
  let fix = 'Will retry automatically.';
  let retry: number | undefined;
  if (/quotaExceeded|uploadLimitExceeded|RESOURCE_EXHAUSTED|rateLimitExceeded/i.test(reasons)) {
    kind = 'rate_limited';
    // Daily quotas reset at midnight Pacific time; try again in a few hours.
    retry = 3 * 3_600_000;
    fix = `${platform} daily API quota is used up; publishing resumes when it resets.`;
  } else if (/has not been used|is disabled|SERVICE_DISABLED|accessNotConfigured/i.test(reasons)) {
    kind = 'invalid';
    fix = `The ${platform} API is not enabled or not approved for the Google Cloud project: see docs/ACTIONS-FOR-HANZALA.md.`;
  } else if (kind === 'auth' || kind === 'permission') {
    fix = reconnect;
  } else if (kind === 'invalid') {
    fix = `${platform} rejected the post. Fix what the message says and retry_post.`;
  }
  return new AdapterError(
    kind,
    `${what}: ${msg.slice(0, 400)}`,
    fix,
    retry,
    `${platform.toLowerCase().replace(/\W+/g, '_')}_${status}`,
  );
}

export class GbpAdapter implements PlatformAdapter {
  readonly platform = 'gbp';
  readonly capabilities: AdapterCapabilities = {
    delete: { supported: true },
    metrics: {
      supported: false,
      reason:
        'The Business Profile APIs have no per-post metrics (localPosts has create, delete, get, list and patch only); the Performance API reports per location.',
      docUrl:
        'https://developers.google.com/my-business/reference/rest/v4/accounts.locations.localPosts',
    },
  };

  constructor(private readonly fetchFn: FetchFn) {}

  private headers(token: string) {
    return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  }

  private fail(status: number, body: Record<string, unknown>, what: string) {
    return googleError(
      'Google Business Profile',
      status,
      body,
      what,
      'Reconnect the location: get_connect_link with platform="gbp" (the person must still own or manage the profile).',
    );
  }

  /** The LocalPost body. Docs: localPosts resource (fields), posts-data guide (PHOTO media). */
  body(req: PublishRequest): Record<string, unknown> {
    const c = req.content;
    const action = c.call_to_action ?? (c.link ? 'LEARN_MORE' : undefined);
    if (action && action !== 'CALL' && !c.link) {
      throw new AdapterError(
        'invalid',
        `The ${action} button needs a link.`,
        'Add `link`, or use call_to_action "CALL".',
      );
    }
    return {
      languageCode:
        typeof req.account.meta.language === 'string' ? req.account.meta.language : 'en',
      summary: c.caption,
      topicType: 'STANDARD',
      ...(action
        ? { callToAction: { actionType: action, ...(action !== 'CALL' ? { url: c.link } : {}) } }
        : {}),
      ...(req.media[0] ? { media: [{ mediaFormat: 'PHOTO', sourceUrl: req.media[0].url }] } : {}),
    };
  }

  async publish(req: PublishRequest): Promise<PublishResult> {
    if (typeof req.checkpoint.post_name === 'string') return this.result(req.checkpoint);
    const body = this.body(req);
    await req.saveCheckpoint({ publish_call_at: new Date().toISOString() });
    const res = await call(
      this.fetchFn,
      `${V4}/${req.account.remoteId}/localPosts`,
      { method: 'POST', headers: this.headers(req.account.token), body: JSON.stringify(body) },
      'Business Profile post',
    );
    const json = await readJson(res);
    if (!res.ok) throw this.fail(res.status, json, 'Business Profile post');
    if (json.state === 'REJECTED') {
      throw new AdapterError(
        'invalid',
        'Google rejected the post (state REJECTED): it breaks the Business Profile content policy.',
        'Rewrite it (no phone numbers in the text, no prohibited content) and post again.',
      );
    }
    const cp = {
      post_name: idOf(json.name, 'Business Profile post'),
      search_url: json.searchUrl ?? null,
      state: json.state ?? null,
    };
    await req.saveCheckpoint(cp);
    return this.result(cp);
  }

  private result(cp: Record<string, unknown>): PublishResult {
    return {
      remoteId: String(cp.post_name),
      ...(typeof cp.search_url === 'string' ? { url: cp.search_url } : {}),
      ...(cp.state === 'PROCESSING'
        ? { warnings: ['Google is still reviewing the post; it appears once approved.'] }
        : {}),
    };
  }

  /** The location's recent posts are listable, so a crash mid-call can be settled exactly. */
  async reconcile(req: PublishRequest): Promise<ReconcileResult> {
    if (typeof req.checkpoint.post_name === 'string')
      return { state: 'published', result: this.result(req.checkpoint) };
    if (!req.checkpoint.publish_call_at) return { state: 'not_published' };
    const res = await call(
      this.fetchFn,
      `${V4}/${req.account.remoteId}/localPosts?pageSize=20`,
      { headers: this.headers(req.account.token) },
      'Business Profile post lookup',
    );
    const json = await readJson(res);
    if (!res.ok) throw this.fail(res.status, json, 'Business Profile post lookup');
    const since = req.attemptStartedAt.getTime() - 60_000;
    const hit = (
      (json.localPosts ?? []) as Array<{
        name: string;
        summary?: string;
        createTime?: string;
        searchUrl?: string;
        state?: string;
      }>
    ).find(
      (p) =>
        sameText(p.summary, req.content.caption) &&
        (!p.createTime || new Date(p.createTime).getTime() >= since),
    );
    if (!hit) return { state: 'not_published' };
    const cp = { post_name: hit.name, search_url: hit.searchUrl ?? null, state: hit.state ?? null };
    await req.saveCheckpoint(cp);
    return { state: 'published', result: this.result(cp) };
  }

  async delete(account: PublishAccount, remoteId: string): Promise<void> {
    if (!remoteId.startsWith(`${account.remoteId}/localPosts/`)) {
      throw new AdapterError(
        'invalid',
        'That post belongs to another location.',
        'Check the post id.',
      );
    }
    const res = await call(
      this.fetchFn,
      `${V4}/${remoteId}`,
      { method: 'DELETE', headers: this.headers(account.token) },
      'Business Profile delete',
    );
    if (!res.ok && res.status !== 404)
      throw this.fail(res.status, await readJson(res), 'Business Profile delete');
  }

  async checkHealth(account: PublishAccount): Promise<HealthResult> {
    const res = await call(
      this.fetchFn,
      `${V4}/${account.remoteId}/localPosts?pageSize=1`,
      { headers: this.headers(account.token) },
      'Business Profile health',
    );
    if (res.ok) return { ok: true };
    const err = this.fail(res.status, await readJson(res), 'Business Profile health');
    return { ok: false, needsReconnect: err.needsReconnect, message: err.message };
  }
}
