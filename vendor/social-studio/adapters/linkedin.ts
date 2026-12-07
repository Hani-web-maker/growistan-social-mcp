import { readFileSync } from 'node:fs';
import type { LinkedInConfig } from '../config';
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
 * LinkedIn personal profile posting.
 *
 * Needs the self-serve products "Sign In with LinkedIn using OpenID Connect" and
 * "Share on LinkedIn" on the LinkedIn app. Company Page posting needs the Community
 * Management API (review) and comes later.
 */
export const LINKEDIN_SCOPES = ['openid', 'profile', 'w_member_social'];

const RESERVED = /[\\|{}@[\]()<>*_~]/g;

/**
 * Posts API "little text" format: reserved characters must be escaped or LinkedIn
 * cuts the post short. Hashtags become {hashtag|\#|tag} so they stay clickable.
 */
export function toLittleText(text: string): string {
  const escaped = text.replace(RESERVED, (c) => `\\${c}`);
  return escaped.replace(/(^|\s)#([\p{L}\p{N}_]+)/gu, (_m, pre: string, tag: string) => {
    return `${pre}{hashtag|\\#|${tag}}`;
  });
}

export class LinkedInClient {
  constructor(
    private readonly cfg: LinkedInConfig,
    private readonly fetchFn: FetchFn = fetch,
  ) {}

  authUrl(state: string, redirectUri: string): string {
    const u = new URL('https://www.linkedin.com/oauth/v2/authorization');
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('client_id', this.cfg.clientId);
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('state', state);
    u.searchParams.set('scope', LINKEDIN_SCOPES.join(' '));
    return u.toString();
  }

  async exchangeCode(
    code: string,
    redirectUri: string,
  ): Promise<{ token: string; expiresAt?: string; personUrn: string; name: string }> {
    const res = await this.fetchFn('https://www.linkedin.com/oauth/v2/accessToken', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: this.cfg.clientId,
        client_secret: this.cfg.clientSecret,
      }),
    });
    const body = await readJson(res);
    if (!res.ok || typeof body.access_token !== 'string') {
      throw new Error(
        `LinkedIn login failed: ${String(body.error_description ?? body.error ?? res.status)}`,
      );
    }
    const token = body.access_token;
    const expiresIn = typeof body.expires_in === 'number' ? body.expires_in : undefined;

    const me = await this.fetchFn('https://api.linkedin.com/v2/userinfo', {
      headers: { Authorization: `Bearer ${token}` },
    });
    const info = await readJson(me);
    if (!me.ok || typeof info.sub !== 'string') {
      throw new Error(
        `LinkedIn profile lookup failed (HTTP ${me.status}). Is "Sign In with LinkedIn using OpenID Connect" added to the app?`,
      );
    }
    return {
      token,
      ...(expiresIn ? { expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString() } : {}),
      personUrn: `urn:li:person:${info.sub}`,
      name: typeof info.name === 'string' ? info.name : 'LinkedIn member',
    };
  }

  private headers(token: string): Record<string, string> {
    return {
      Authorization: `Bearer ${token}`,
      'LinkedIn-Version': this.cfg.apiVersion,
      'X-Restli-Protocol-Version': '2.0.0',
      'Content-Type': 'application/json',
    };
  }

  private fail(status: number, body: Record<string, unknown>, what: string): PublishError {
    const detail = String(body.message ?? body.raw ?? `HTTP ${status}`);
    let msg = `${what}: ${detail}`;
    if (status === 401) msg += ' — reconnect LinkedIn (token expired; tokens last ~60 days).';
    if (status === 426 || /version/i.test(detail)) {
      msg += ` — LinkedIn-Version ${this.cfg.apiVersion} may be retired; set LINKEDIN_API_VERSION to a recent YYYYMM.`;
    }
    return new PublishError(msg, retryableHttp(status));
  }

  private async uploadImage(token: string, owner: string, path: string): Promise<string> {
    const r1 = await this.fetchFn('https://api.linkedin.com/rest/images?action=initializeUpload', {
      method: 'POST',
      headers: this.headers(token),
      body: JSON.stringify({ initializeUploadRequest: { owner } }),
    });
    const b1 = await readJson(r1);
    const value = b1.value as { uploadUrl?: string; image?: string } | undefined;
    if (!r1.ok || !value?.uploadUrl || !value.image)
      throw this.fail(r1.status, b1, 'LinkedIn image upload (init)');

    const r2 = await this.fetchFn(value.uploadUrl, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/jpeg' },
      body: readFileSync(path),
    });
    if (!r2.ok) throw this.fail(r2.status, await readJson(r2), 'LinkedIn image upload');
    return value.image;
  }

  async publish(input: PublishInput): Promise<PublishResult> {
    const { profile, token, text, media } = input;
    if (!token) throw new PublishError('LinkedIn profile has no token — reconnect it.', false);
    if (!text && !media) throw new PublishError('LinkedIn post needs text or an image.', false);

    const author = profile.remoteId;
    const body: Record<string, unknown> = {
      author,
      commentary: toLittleText(text),
      visibility: 'PUBLIC',
      distribution: {
        feedDistribution: 'MAIN_FEED',
        targetEntities: [],
        thirdPartyDistributionChannels: [],
      },
      lifecycleState: 'PUBLISHED',
      isReshareDisabledByAuthor: false,
    };
    if (media) {
      const image = await this.uploadImage(token, author, media.path);
      body.content = { media: { id: image } };
    }

    const res = await this.fetchFn('https://api.linkedin.com/rest/posts', {
      method: 'POST',
      headers: this.headers(token),
      body: JSON.stringify(body),
    });
    if (!res.ok) throw this.fail(res.status, await readJson(res), 'LinkedIn publish');
    const urn = res.headers.get('x-restli-id') ?? res.headers.get('x-linkedin-id');
    if (!urn) throw new PublishError('LinkedIn returned no post ID.', true);
    return { remoteId: urn, postUrl: `https://www.linkedin.com/feed/update/${urn}/` };
  }
}

export function linkedinAdapter(client: LinkedInClient): Adapter {
  return { publish: (i) => client.publish(i) };
}
