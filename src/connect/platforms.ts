import { trustedUrl, TRUSTED_HOSTS } from '../adapters/trusted-url.js';
import { AdapterError, readJson, type FetchFn } from '../adapters/types.js';
import { graphError } from '../adapters/meta/graph.js';
import { registerToken } from '../lib/secrets.js';

/**
 * "Connect account" OAuth for Meta and LinkedIn (from social-studio, extended).
 * Meta docs: https://developers.facebook.com/docs/facebook-login/guides/advanced/manual-flow
 *            https://developers.facebook.com/docs/facebook-login/guides/access-tokens/get-long-lived
 * LinkedIn:  https://learn.microsoft.com/en-us/linkedin/shared/authentication/authorization-code-flow
 */

export const META_SCOPES = [
  'pages_show_list',
  'pages_read_engagement',
  'pages_manage_posts',
  'pages_manage_engagement',
  'pages_read_user_content',
  'read_insights',
  'business_management',
  'instagram_basic',
  'instagram_content_publish',
  'instagram_manage_comments',
  'instagram_manage_insights',
  // DELETE /{ig-media-id} needs this one (developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-media#deleting).
  'instagram_manage_contents',
];

export interface MetaPage {
  id: string;
  name: string;
  accessToken: string;
  instagram?: { id: string; username?: string };
}

export class MetaConnect {
  constructor(
    private readonly appId: string,
    private readonly appSecret: string,
    private readonly version: string,
    private readonly configId: string | undefined,
    private readonly fetchFn: FetchFn,
  ) {}

  private graph(path: string): string {
    return `https://graph.facebook.com/${this.version}${path}`;
  }

  authUrl(state: string, redirectUri: string): string {
    const u = new URL(`https://www.facebook.com/${this.version}/dialog/oauth`);
    u.searchParams.set('client_id', this.appId);
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('state', state);
    u.searchParams.set('response_type', 'code');
    // Facebook Login for Business uses a saved configuration instead of a scope list.
    // Verified 2026-12-08: "config_id has replaced scope" for User-token configurations
    // (developers.facebook.com/docs/facebook-login/facebook-login-for-business).
    if (this.configId) u.searchParams.set('config_id', this.configId);
    else u.searchParams.set('scope', META_SCOPES.join(','));
    return u.toString();
  }

  /**
   * Code → short-lived user token → long-lived user token (~60 days). Both calls are the
   * documented GETs (developers.facebook.com/docs/facebook-login/guides/advanced/manual-flow and
   * .../access-tokens/get-long-lived). The app secret is in the query string of a server-to-server
   * TLS request; these URLs are never logged (graphError carries only Meta's error body).
   */
  async exchangeCode(code: string, redirectUri: string): Promise<string> {
    const u1 = new URL(this.graph('/oauth/access_token'));
    u1.searchParams.set('client_id', this.appId);
    u1.searchParams.set('redirect_uri', redirectUri);
    u1.searchParams.set('client_secret', this.appSecret);
    u1.searchParams.set('code', code);
    const r1 = await this.fetchFn(u1, { method: 'GET' });
    const b1 = await readJson(r1);
    if (!r1.ok || typeof b1.access_token !== 'string')
      throw graphError(r1.status, b1, 'Meta login');
    registerToken(b1.access_token);

    const u2 = new URL(this.graph('/oauth/access_token'));
    u2.searchParams.set('grant_type', 'fb_exchange_token');
    u2.searchParams.set('client_id', this.appId);
    u2.searchParams.set('client_secret', this.appSecret);
    u2.searchParams.set('fb_exchange_token', b1.access_token);
    const r2 = await this.fetchFn(u2, { method: 'GET' });
    const b2 = await readJson(r2);
    if (!r2.ok || typeof b2.access_token !== 'string')
      throw graphError(r2.status, b2, 'Meta token exchange');
    registerToken(b2.access_token);
    return b2.access_token;
  }

  /** Pages the user manages, with Page tokens and any linked Instagram professional account. */
  // Verified 2026-12-08: "Long-lived Page access token do not have an expiration date and only
  // expire or are invalidated under certain conditions" (.../access-tokens/get-long-lived). Stored
  // without expiry; the daily health check catches revocation.
  async listPages(userToken: string): Promise<MetaPage[]> {
    const out: MetaPage[] = [];
    const first = new URL(this.graph('/me/accounts'));
    first.searchParams.set(
      'fields',
      'id,name,access_token,instagram_business_account{id,username}',
    );
    first.searchParams.set('limit', '100');
    let next: string | undefined = first.toString();
    for (let page = 0; next && page < 20; page += 1) {
      const url =
        page === 0 ? next : trustedUrl(next, TRUSTED_HOSTS.meta, 'Listing Facebook Pages');
      const res = await this.fetchFn(url, { headers: { Authorization: `Bearer ${userToken}` } });
      const body = await readJson(res);
      if (!res.ok) throw graphError(res.status, body, 'Listing Facebook Pages');
      for (const p of (body.data ?? []) as Array<{
        id: string;
        name: string;
        access_token: string;
        instagram_business_account?: { id: string; username?: string };
      }>) {
        out.push({
          id: p.id,
          name: p.name,
          accessToken: (registerToken(p.access_token), p.access_token),
          ...(p.instagram_business_account ? { instagram: p.instagram_business_account } : {}),
        });
      }
      next = (body.paging as { next?: string } | undefined)?.next;
    }
    return out;
  }
}

export const LINKEDIN_SCOPES = ['openid', 'profile', 'w_member_social'];

export class LinkedInConnect {
  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
    private readonly fetchFn: FetchFn,
  ) {}

  authUrl(state: string, redirectUri: string): string {
    const u = new URL('https://www.linkedin.com/oauth/v2/authorization');
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('client_id', this.clientId);
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('state', state);
    u.searchParams.set('scope', LINKEDIN_SCOPES.join(' '));
    return u.toString();
  }

  async exchangeCode(
    code: string,
    redirectUri: string,
  ): Promise<{
    token: string;
    expiresAt: Date | null;
    refreshToken?: string;
    refreshExpiresAt?: Date;
    personUrn: string;
    name: string;
  }> {
    const res = await this.fetchFn('https://www.linkedin.com/oauth/v2/accessToken', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: this.clientId,
        client_secret: this.clientSecret,
      }),
    });
    const body = await readJson(res);
    if (!res.ok || typeof body.access_token !== 'string') {
      throw new AdapterError(
        'auth',
        `LinkedIn login failed: ${String(body.error_description ?? body.error ?? res.status)}`,
        'Try connecting again.',
      );
    }
    registerToken(body.access_token);
    if (typeof body.refresh_token === 'string') registerToken(body.refresh_token);
    const now = Date.now();
    const me = await this.fetchFn('https://api.linkedin.com/v2/userinfo', {
      headers: { Authorization: `Bearer ${body.access_token}` },
    });
    const info = await readJson(me);
    if (!me.ok || typeof info.sub !== 'string') {
      throw new AdapterError(
        'permission',
        `LinkedIn profile lookup failed (HTTP ${me.status}).`,
        'Add "Sign In with LinkedIn using OpenID Connect" to the LinkedIn app.',
      );
    }
    return {
      token: body.access_token,
      expiresAt:
        typeof body.expires_in === 'number' ? new Date(now + body.expires_in * 1000) : null,
      ...(typeof body.refresh_token === 'string' ? { refreshToken: body.refresh_token } : {}),
      ...(typeof body.refresh_token_expires_in === 'number'
        ? { refreshExpiresAt: new Date(now + body.refresh_token_expires_in * 1000) }
        : {}),
      personUrn: `urn:li:person:${info.sub}`,
      name: typeof info.name === 'string' ? info.name : 'LinkedIn member',
    };
  }
}
