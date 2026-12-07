import { readFileSync } from 'node:fs';
import type { MetaConfig } from '../config';
import {
  PublishError,
  readJson,
  retryableHttp,
  type Adapter,
  type FetchFn,
  type PublishInput,
  type PublishResult,
} from './types';

/**
 * Own Meta layer: Facebook Pages + Instagram Business/Creator accounts linked to them.
 *
 * Works today without App Review while the Meta app is in Development mode, for Pages
 * and IG accounts owned by people who have a role on the app (admin/developer/tester).
 * VERIFY: permission names and the use-case setup in the Meta App Dashboard.
 */
export const META_SCOPES = [
  'pages_show_list',
  'pages_read_engagement',
  'pages_manage_posts',
  'instagram_basic',
  'instagram_content_publish',
  'business_management',
];

interface GraphError {
  message?: string;
  code?: number;
  error_subcode?: number;
}

/** Token errors (190), permission errors (10, 200-299) and bad params (100) never retry. */
function graphRetryable(status: number, err: GraphError | undefined): boolean {
  const code = err?.code;
  if (
    code === 190 ||
    code === 10 ||
    code === 100 ||
    (code !== undefined && code >= 200 && code < 300)
  ) {
    return false;
  }
  if (code === 4 || code === 17 || code === 32 || code === 613 || code === 2 || code === 1)
    return true;
  return retryableHttp(status);
}

function graphFail(status: number, body: Record<string, unknown>, what: string): PublishError {
  const err = body.error as GraphError | undefined;
  let msg = `${what}: ${err?.message ?? `HTTP ${status}`}`;
  if (err?.code === 190) msg += ' — reconnect this profile (token expired or revoked).';
  if (err?.code === 10 || (err?.code !== undefined && err.code >= 200 && err.code < 300)) {
    msg += ' — the Meta app is missing a permission or your account has no role on the app.';
  }
  return new PublishError(msg, graphRetryable(status, err));
}

export class MetaClient {
  constructor(
    private readonly cfg: MetaConfig,
    private readonly fetchFn: FetchFn = fetch,
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((r) => setTimeout(r, ms)),
  ) {}

  private graph(path: string): string {
    return `https://graph.facebook.com/${this.cfg.graphVersion}${path}`;
  }

  authUrl(state: string, redirectUri: string): string {
    const u = new URL(`https://www.facebook.com/${this.cfg.graphVersion}/dialog/oauth`);
    u.searchParams.set('client_id', this.cfg.appId);
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('state', state);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('scope', META_SCOPES.join(','));
    return u.toString();
  }

  /** Code → short-lived user token → long-lived user token (~60 days). */
  async exchangeCode(code: string, redirectUri: string): Promise<string> {
    const u1 = new URL(this.graph('/oauth/access_token'));
    u1.searchParams.set('client_id', this.cfg.appId);
    u1.searchParams.set('client_secret', this.cfg.appSecret);
    u1.searchParams.set('redirect_uri', redirectUri);
    u1.searchParams.set('code', code);
    const r1 = await this.fetchFn(u1);
    const b1 = await readJson(r1);
    if (!r1.ok || typeof b1.access_token !== 'string') throw graphFail(r1.status, b1, 'Meta login');

    const u2 = new URL(this.graph('/oauth/access_token'));
    u2.searchParams.set('grant_type', 'fb_exchange_token');
    u2.searchParams.set('client_id', this.cfg.appId);
    u2.searchParams.set('client_secret', this.cfg.appSecret);
    u2.searchParams.set('fb_exchange_token', b1.access_token);
    const r2 = await this.fetchFn(u2);
    const b2 = await readJson(r2);
    if (!r2.ok || typeof b2.access_token !== 'string')
      throw graphFail(r2.status, b2, 'Meta token exchange');
    return b2.access_token;
  }

  /**
   * Pages the user manages, with their Page tokens (long-lived when the user token is
   * long-lived) and any linked Instagram professional account.
   */
  async listPages(userToken: string): Promise<
    Array<{
      id: string;
      name: string;
      accessToken: string;
      instagram?: { id: string; username?: string };
    }>
  > {
    const out: Array<{
      id: string;
      name: string;
      accessToken: string;
      instagram?: { id: string; username?: string };
    }> = [];
    let next: string | undefined = (() => {
      const u = new URL(this.graph('/me/accounts'));
      u.searchParams.set('fields', 'id,name,access_token,instagram_business_account{id,username}');
      u.searchParams.set('limit', '100');
      u.searchParams.set('access_token', userToken);
      return u.toString();
    })();
    while (next) {
      const res = await this.fetchFn(next);
      const body = await readJson(res);
      if (!res.ok) throw graphFail(res.status, body, 'Listing Facebook Pages');
      const data = (body.data ?? []) as Array<{
        id: string;
        name: string;
        access_token: string;
        instagram_business_account?: { id: string; username?: string };
      }>;
      for (const p of data) {
        out.push({
          id: p.id,
          name: p.name,
          accessToken: p.access_token,
          ...(p.instagram_business_account ? { instagram: p.instagram_business_account } : {}),
        });
      }
      next = (body.paging as { next?: string } | undefined)?.next;
    }
    return out;
  }

  async publishFacebook(input: PublishInput): Promise<PublishResult> {
    const { profile, token, text, media } = input;
    if (!token) throw new PublishError('Facebook Page has no token — reconnect it.', false);

    let res: Response;
    if (media) {
      const form = new FormData();
      form.set('source', new Blob([readFileSync(media.path)], { type: 'image/jpeg' }), 'image.jpg');
      if (text) form.set('caption', text);
      form.set('published', 'true');
      form.set('access_token', token);
      res = await this.fetchFn(this.graph(`/${profile.remoteId}/photos`), {
        method: 'POST',
        body: form,
      });
    } else {
      if (!text) throw new PublishError('Facebook post needs text or an image.', false);
      res = await this.fetchFn(this.graph(`/${profile.remoteId}/feed`), {
        method: 'POST',
        body: new URLSearchParams({ message: text, access_token: token }),
      });
    }
    const body = await readJson(res);
    if (!res.ok) throw graphFail(res.status, body, 'Facebook publish');
    const postId = (body.post_id ?? body.id) as string | undefined;
    if (!postId) throw new PublishError('Facebook returned no post ID.', true);
    return { remoteId: postId, postUrl: `https://www.facebook.com/${postId}` };
  }

  async publishInstagram(input: PublishInput): Promise<PublishResult> {
    const { profile, token, text, media } = input;
    if (!token) throw new PublishError('Instagram account has no token — reconnect it.', false);
    if (!media) throw new PublishError('Instagram posts need an image.', false);
    if (!media.igPublicUrl) {
      throw new PublishError(
        'Instagram downloads the image from a public URL. Set PUBLIC_BASE_URL (start a cloudflared tunnel) and retry.',
        false,
      );
    }

    // 1. Create the media container.
    const r1 = await this.fetchFn(this.graph(`/${profile.remoteId}/media`), {
      method: 'POST',
      body: new URLSearchParams({
        image_url: media.igPublicUrl,
        caption: text,
        access_token: token,
      }),
    });
    const b1 = await readJson(r1);
    if (!r1.ok || typeof b1.id !== 'string') throw graphFail(r1.status, b1, 'Instagram container');
    const creationId = b1.id;

    // 2. Wait until Instagram has fetched and processed the image.
    let ready = false;
    for (let i = 0; i < 20; i += 1) {
      const u = new URL(this.graph(`/${creationId}`));
      u.searchParams.set('fields', 'status_code,status');
      u.searchParams.set('access_token', token);
      const r = await this.fetchFn(u);
      const b = await readJson(r);
      if (!r.ok) throw graphFail(r.status, b, 'Instagram container status');
      if (b.status_code === 'FINISHED') {
        ready = true;
        break;
      }
      if (b.status_code === 'ERROR' || b.status_code === 'EXPIRED') {
        throw new PublishError(
          `Instagram could not process the image (${String(b.status ?? b.status_code)}). Check that PUBLIC_BASE_URL is reachable.`,
          false,
        );
      }
      await this.sleep(3000);
    }
    if (!ready)
      throw new PublishError('Instagram is still processing the image; will retry.', true);

    // 3. Publish.
    const r3 = await this.fetchFn(this.graph(`/${profile.remoteId}/media_publish`), {
      method: 'POST',
      body: new URLSearchParams({ creation_id: creationId, access_token: token }),
    });
    const b3 = await readJson(r3);
    if (!r3.ok || typeof b3.id !== 'string') throw graphFail(r3.status, b3, 'Instagram publish');
    const mediaId = b3.id;

    // 4. Permalink (best effort).
    let postUrl: string | undefined;
    try {
      const u = new URL(this.graph(`/${mediaId}`));
      u.searchParams.set('fields', 'permalink');
      u.searchParams.set('access_token', token);
      const r4 = await this.fetchFn(u);
      const b4 = await readJson(r4);
      if (typeof b4.permalink === 'string') postUrl = b4.permalink;
    } catch {
      // The post is live; a missing permalink is not a failure.
    }
    return { remoteId: mediaId, ...(postUrl ? { postUrl } : {}) };
  }
}

export function facebookAdapter(client: MetaClient): Adapter {
  return { publish: (i) => client.publishFacebook(i) };
}

export function instagramAdapter(client: MetaClient): Adapter {
  return { publish: (i) => client.publishInstagram(i) };
}
