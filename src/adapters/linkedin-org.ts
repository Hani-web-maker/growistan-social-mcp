import { LinkedInAdapter, toLittleText } from './linkedin.js';
import {
  AdapterError,
  call,
  readJson,
  sameText,
  type AdapterCapabilities,
  type HealthResult,
  type MetricsSnapshot,
  type PublishAccount,
  type PublishedRef,
  type PublishRequest,
  type ReconcileResult,
} from './types.js';

/**
 * LinkedIn company pages: the same Posts, Images and Videos APIs as members, with the
 * organization URN as author (Community Management API, w_organization_social).
 * Docs: https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api
 *       https://learn.microsoft.com/en-us/linkedin/marketing/community-management/organizations/share-statistics
 *       https://learn.microsoft.com/en-us/linkedin/marketing/community-management/organizations/organization-access-control-by-role
 * Unlike member posts, a page's posts can be listed (r_organization_social), so a crash in the
 * publish call is settled exactly instead of going to needs_review.
 */
const API = 'https://api.linkedin.com/rest';

/** Rest.li 2.0 list of one URN, e.g. List(urn%3Ali%3Ashare%3A1). */
function restliList(urn: string): string {
  return `List(${encodeURIComponent(urn)})`;
}

export class LinkedInOrgAdapter extends LinkedInAdapter {
  override readonly platform: string = 'linkedin_org';
  override readonly capabilities: AdapterCapabilities = {
    delete: { supported: true },
    metrics: { supported: true },
  };
  protected override reconnectFix =
    'Reconnect the company page: get_connect_link with platform="linkedin_org" (opened by a page admin).';
  protected override permissionFix =
    'The person who connected the page is no longer its admin or content admin, or the app lacks the Community Management API. Reconnect with a current page admin.';

  override async reconcile(req: PublishRequest): Promise<ReconcileResult> {
    if (typeof req.checkpoint.post_urn === 'string')
      return { state: 'published', result: await this.finish(req, req.checkpoint.post_urn) };
    if (!req.checkpoint.publish_call_at) return { state: 'not_published' };
    const res = await call(
      this.fetchFn,
      `${API}/posts?author=${encodeURIComponent(req.account.remoteId)}&q=author&count=20&sortBy=CREATED`,
      { headers: { ...this.headers(req.account.token), 'X-RestLi-Method': 'FINDER' } },
      'LinkedIn page posts',
    );
    const json = await readJson(res);
    if (!res.ok) throw this.fail(res.status, json, 'LinkedIn page posts');
    const since = req.attemptStartedAt.getTime() - 60_000;
    const want = toLittleText(req.content.caption);
    const hit = (
      (json.elements ?? []) as Array<{ id: string; commentary?: string; createdAt?: number }>
    ).find(
      (p) =>
        (sameText(p.commentary, want) || sameText(p.commentary, req.content.caption)) &&
        (p.createdAt ?? 0) >= since,
    );
    if (!hit) return { state: 'not_published' };
    await req.saveCheckpoint({ post_urn: hit.id });
    return { state: 'published', result: await this.finish(req, hit.id) };
  }

  async getMetrics(account: PublishAccount, ref: PublishedRef): Promise<MetricsSnapshot> {
    const kind = ref.remoteId.startsWith('urn:li:ugcPost:') ? 'ugcPosts' : 'shares';
    const url = `${API}/organizationalEntityShareStatistics?q=organizationalEntity&organizationalEntity=${encodeURIComponent(account.remoteId)}&${kind}=${restliList(ref.remoteId)}`;
    const res = await call(
      this.fetchFn,
      url,
      { headers: this.headers(account.token) },
      'LinkedIn page statistics',
    );
    const json = await readJson(res);
    if (!res.ok) throw this.fail(res.status, json, 'LinkedIn page statistics');
    const s = ((json.elements ?? []) as Array<{ totalShareStatistics?: Record<string, number> }>)[0]
      ?.totalShareStatistics;
    if (!s)
      throw new AdapterError(
        'invalid',
        'LinkedIn returned no statistics for this post.',
        'Statistics cover the last 12 months only.',
      );
    const raw: Record<string, number> = {};
    for (const [k, v] of Object.entries(s)) if (typeof v === 'number') raw[k] = v;
    return {
      ...(raw.impressionCount !== undefined ? { views: raw.impressionCount } : {}),
      ...(raw.uniqueImpressionsCount !== undefined ? { reach: raw.uniqueImpressionsCount } : {}),
      ...(raw.likeCount !== undefined ? { reactions: raw.likeCount } : {}),
      ...(raw.commentCount !== undefined ? { comments: raw.commentCount } : {}),
      ...(raw.shareCount !== undefined ? { shares: raw.shareCount } : {}),
      ...(raw.clickCount !== undefined ? { clicks: raw.clickCount } : {}),
      raw,
    };
  }

  /** The connecting person must still hold a posting role on the page. */
  override async checkHealth(account: PublishAccount): Promise<HealthResult> {
    for (const role of ['ADMINISTRATOR', 'CONTENT_ADMINISTRATOR']) {
      const res = await call(
        this.fetchFn,
        `${API}/organizationAcls?q=roleAssignee&role=${role}&state=APPROVED&count=100`,
        { headers: this.headers(account.token) },
        'LinkedIn page health',
      );
      const json = await readJson(res);
      if (!res.ok) {
        const err = this.fail(res.status, json, 'LinkedIn page health');
        return { ok: false, needsReconnect: err.needsReconnect, message: err.message };
      }
      const orgs = (
        (json.elements ?? []) as Array<{ organization?: string; organizationTarget?: string }>
      ).map((e) => e.organization ?? e.organizationTarget);
      if (orgs.includes(account.remoteId)) return { ok: true };
    }
    return {
      ok: false,
      needsReconnect: true,
      message: 'The person who connected this page is no longer an admin or content admin of it.',
    };
  }
}
