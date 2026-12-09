import {
  AdapterError,
  call,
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
 * LinkedIn personal profile posting (Posts API + Images API), "Share on LinkedIn" product.
 * Company Pages need the Community Management API (Phase 2).
 * Docs: https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api
 *       https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/images-api
 */

const API = 'https://api.linkedin.com/rest';
// VERIFY: the little-text reserved set; '#' outside a hashtag template is left as is.
const RESERVED = /[\\|{}@[\]()<>*_~]/g;

/**
 * Posts API "little text": escape reserved characters, keep hashtags clickable.
 * Hashtags are found on the raw text first (so "#growth_2026" stays one tag), then each
 * plain segment is escaped. Docs: https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/little-text-format
 */
export function toLittleText(text: string): string {
  const esc = (t: string) => t.replace(RESERVED, (c) => `\\${c}`);
  const out: string[] = [];
  const re = /(^|\s)#([\p{L}\p{N}_]+)/gu;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const start = m.index + m[1]!.length;
    out.push(esc(text.slice(last, start)));
    // VERIFY: reserved characters inside a hashtag template are escaped like plain text.
    out.push(`{hashtag|\\#|${esc(m[2]!)}}`);
    last = start + 1 + m[2]!.length;
  }
  out.push(esc(text.slice(last)));
  return out.join('');
}

export class LinkedInAdapter implements PlatformAdapter {
  readonly platform = 'linkedin';

  constructor(
    private readonly apiVersion: string,
    private readonly fetchFn: FetchFn,
  ) {}

  private headers(token: string): Record<string, string> {
    return {
      Authorization: `Bearer ${token}`,
      'LinkedIn-Version': this.apiVersion,
      'X-Restli-Protocol-Version': '2.0.0',
      'Content-Type': 'application/json',
    };
  }

  private fail(status: number, body: Record<string, unknown>, what: string): AdapterError {
    const detail = String(body.message ?? body.raw ?? `HTTP ${status}`);
    let kind = httpKind(status);
    let fix = 'Will retry automatically.';
    if (kind === 'auth')
      fix =
        'Reconnect LinkedIn (member tokens last ~60 days): get_connect_link with platform="linkedin".';
    if (kind === 'permission')
      fix =
        'The LinkedIn app lacks "Share on LinkedIn" (w_member_social), or the member revoked it. Reconnect.';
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
      value.uploadUrl,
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

  async publish(req: PublishRequest): Promise<PublishResult> {
    const { account, content, media } = req;
    let urn = typeof req.checkpoint.post_urn === 'string' ? req.checkpoint.post_urn : undefined;
    if (!urn) {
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
      for (let i = images.length; i < media.length; i += 1) {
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
      if (images.length === 1)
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

  private async finish(req: PublishRequest, urn: string): Promise<PublishResult> {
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
  // VERIFY: self-serve apps cannot read member posts (r_member_social restricted), so reconcile after a crash returns unknown.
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
