import { AdapterError, call, readJson, type FetchFn } from '../adapters/types.js';
import { registerToken } from '../lib/secrets.js';

/**
 * Generic OAuth 2.0 authorization-code connect for the platforms added in Milestone C
 * (design: docs/design/platforms.md). Facebook/Instagram, LinkedIn members and Google Drive
 * keep their own flows in connect/platforms.ts and connect/google.ts.
 *
 * A provider knows its authorize URL, how to swap a code for tokens, which publishable
 * accounts the person can pick (Pages, locations, boards, channels…), and how to refresh.
 * The routes in http/connect-routes.ts drive it; tokens never reach the browser.
 */

export interface TokenSet {
  accessToken: string;
  expiresAt: Date | null;
  refreshToken?: string;
  refreshExpiresAt?: Date | null;
  scopes?: string[];
}

/** One account the person can connect (a channel, a location, a board, an organization…). */
export interface Connectable {
  remoteId: string;
  displayName: string;
  username?: string | null;
  /** Shown on the picker page, e.g. "Board: Kitchen ideas (Growistan Builders)". */
  label: string;
  meta: Record<string, unknown>;
}

export interface OAuthProvider {
  /** Account platform written to `accounts.platform` and `connect_links.platform`. */
  readonly platform: string;
  readonly label: string;
  /** Send a PKCE S256 challenge (X requires it; harmless elsewhere it is supported). */
  readonly pkce: boolean;
  /** Text for get_connect_link. */
  readonly instructions: string;
  /** Refresh this long before expiry (default 5 minutes). */
  readonly refreshBeforeMs?: number;
  configured(): boolean;
  authUrl(p: { state: string; redirectUri: string; codeChallenge?: string }): string;
  exchange(code: string, redirectUri: string, verifier?: string): Promise<TokenSet>;
  accounts(t: TokenSet): Promise<Connectable[]>;
  /** Absent when the platform has no refresh (reconnect before expiry instead). */
  refresh?(refreshToken: string | null, accessToken: string): Promise<TokenSet>;
}

/** Wall-clock source, so tests can pin expiry times. */
export type Now = () => Date;

export function expiry(now: Now, seconds: unknown): Date | null {
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0
    ? new Date(now().getTime() + seconds * 1000)
    : null;
}

/**
 * Parse a standard token response. Every token is registered for scrubbing before anything
 * else happens with it, so it can never appear in a log line or an error.
 */
export function tokenSet(
  body: Record<string, unknown>,
  now: Now,
  names: { access?: string; refresh?: string; expires?: string; refreshExpires?: string } = {},
): TokenSet | null {
  const access = body[names.access ?? 'access_token'];
  if (typeof access !== 'string' || !access) return null;
  registerToken(access);
  const refresh = body[names.refresh ?? 'refresh_token'];
  if (typeof refresh === 'string' && refresh) registerToken(refresh);
  const scope = body.scope;
  return {
    accessToken: access,
    expiresAt: expiry(now, body[names.expires ?? 'expires_in']),
    ...(typeof refresh === 'string' && refresh ? { refreshToken: refresh } : {}),
    ...(body[names.refreshExpires ?? 'refresh_token_expires_in'] !== undefined
      ? { refreshExpiresAt: expiry(now, body[names.refreshExpires ?? 'refresh_token_expires_in']) }
      : {}),
    ...(typeof scope === 'string' ? { scopes: scope.split(/[ ,]+/).filter(Boolean) } : {}),
  };
}

/** OAuth error text without anything that could be a credential. */
export function oauthMessage(body: Record<string, unknown>, status: number): string {
  const e = body.error;
  const text =
    (typeof body.error_description === 'string' && body.error_description) ||
    (typeof e === 'string' && e) ||
    (e && typeof e === 'object' && typeof (e as { message?: unknown }).message === 'string'
      ? (e as { message: string }).message
      : '') ||
    (typeof body.message === 'string' && body.message) ||
    `HTTP ${status}`;
  return text.slice(0, 300);
}

/**
 * A refresh the platform refused for good (revoked, expired, rotated away): the account needs
 * a reconnect. Anything else (network, 5xx) is retryable.
 */
export function refreshError(
  platform: string,
  status: number,
  body: Record<string, unknown>,
): AdapterError {
  const msg = oauthMessage(body, status);
  const permanent =
    status === 400 ||
    status === 401 ||
    status === 403 ||
    /invalid_grant|expired|revoked/i.test(msg);
  return new AdapterError(
    permanent ? 'auth' : 'retryable',
    `${platform} token refresh failed: ${msg}`,
    permanent ? `Reconnect ${platform} with get_connect_link.` : 'Will retry automatically.',
  );
}

export async function postForm(
  fetchFn: FetchFn,
  url: string,
  form: Record<string, string>,
  what: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; ok: boolean; body: Record<string, unknown> }> {
  const res = await call(
    fetchFn,
    url,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        ...headers,
      },
      body: new URLSearchParams(form),
    },
    what,
  );
  return { status: res.status, ok: res.ok, body: await readJson(res) };
}

export function basicAuth(id: string, secret: string): string {
  return `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;
}

/** Login failed during connect: shown on the connect page, never retried. */
export function connectError(platform: string, status: number, body: Record<string, unknown>) {
  return new AdapterError(
    'auth',
    `${platform} sign-in failed: ${oauthMessage(body, status)}`,
    'Open the connect link again; ask for a new link if it expired.',
  );
}
