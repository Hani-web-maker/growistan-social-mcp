import { AdapterError, call, httpKind, readJson, type FetchFn } from '../adapters/types.js';
import type { Config } from '../config.js';
import { registerToken } from '../lib/secrets.js';
import { GoogleAuthError, GoogleClient } from './google.js';
import {
  basicAuth,
  connectError,
  expiry,
  postForm,
  refreshError,
  tokenSet,
  type Connectable,
  type Now,
  type OAuthProvider,
  type TokenSet,
} from './oauth.js';

/**
 * Connect providers for Google Business Profile, YouTube, TikTok, LinkedIn company pages,
 * Pinterest, Threads and X. Sources for every endpoint: docs/design/platforms.md.
 */

async function getJson(
  fetchFn: FetchFn,
  url: string,
  token: string,
  what: string,
  headers: Record<string, string> = {},
): Promise<Record<string, unknown>> {
  const res = await call(
    fetchFn,
    url,
    { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...headers } },
    what,
  );
  const body = await readJson(res);
  if (!res.ok) {
    const e = body.error as { message?: string } | string | undefined;
    const msg = typeof e === 'string' ? e : (e?.message ?? body.message ?? `HTTP ${res.status}`);
    throw new AdapterError(
      httpKind(res.status),
      `${what}: ${String(msg).slice(0, 300)}`,
      'Open the connect link again.',
    );
  }
  return body;
}

// ---------------------------------------------------------------- Google (GBP, YouTube)

abstract class GoogleProvider implements OAuthProvider {
  abstract readonly platform: string;
  abstract readonly label: string;
  abstract readonly instructions: string;
  readonly pkce = true;
  protected abstract readonly scopes: string[];

  constructor(
    protected readonly cfg: Config,
    protected readonly fetchFn: FetchFn,
    protected readonly now: Now,
  ) {}

  protected client(): GoogleClient {
    return new GoogleClient(
      this.cfg.GOOGLE_CLIENT_ID!,
      this.cfg.GOOGLE_CLIENT_SECRET!,
      this.fetchFn,
    );
  }

  configured(): boolean {
    return Boolean(this.cfg.GOOGLE_CLIENT_ID && this.cfg.GOOGLE_CLIENT_SECRET);
  }

  authUrl(p: { state: string; redirectUri: string; codeChallenge?: string }): string {
    return this.client().authUrl({
      redirectUri: p.redirectUri,
      scopes: this.scopes,
      state: p.state,
      offline: true,
      ...(p.codeChallenge ? { codeChallenge: p.codeChallenge } : {}),
    });
  }

  async exchange(code: string, redirectUri: string, verifier?: string): Promise<TokenSet> {
    let t;
    try {
      t = await this.client().exchangeCode(code, redirectUri, verifier);
    } catch (err) {
      throw new AdapterError('auth', (err as Error).message, 'Open the connect link again.');
    }
    if (!t.refresh_token) {
      throw new AdapterError(
        'auth',
        'Google did not return offline access.',
        'Remove the app at myaccount.google.com/permissions and open the link again.',
      );
    }
    const granted = (t.scope ?? '').split(' ');
    const missing = this.scopes.filter((s) => !granted.includes(s));
    if (missing.length) {
      throw new AdapterError(
        'permission',
        `Not every permission was granted (missing: ${missing.join(', ')}).`,
        'Open the link again and tick every box on the Google consent page.',
      );
    }
    return {
      accessToken: t.access_token,
      expiresAt: expiry(this.now, t.expires_in),
      refreshToken: t.refresh_token,
      scopes: granted,
    };
  }

  async refresh(refreshToken: string | null): Promise<TokenSet> {
    if (!refreshToken) throw refreshError(this.label, 400, { error: 'no refresh token' });
    try {
      const t = await this.client().refresh(refreshToken);
      return { accessToken: t.access_token, expiresAt: expiry(this.now, t.expires_in) };
    } catch (err) {
      if (err instanceof GoogleAuthError) {
        throw new AdapterError(
          err.revoked ? 'auth' : 'retryable',
          `${this.label} token refresh failed: ${err.message}`,
          err.revoked
            ? `Reconnect ${this.label} with get_connect_link.`
            : 'Will retry automatically.',
        );
      }
      throw err;
    }
  }

  abstract accounts(t: TokenSet): Promise<Connectable[]>;
}

export const GBP_SCOPE = 'https://www.googleapis.com/auth/business.manage';

export class GbpProvider extends GoogleProvider {
  readonly platform = 'gbp';
  readonly label = 'Google Business Profile';
  readonly instructions =
    'Send this link to an owner or manager of the Business Profile. They sign in with Google, allow access, and pick the location(s). One-time use, valid 24 h.';
  protected readonly scopes = [GBP_SCOPE];

  async accounts(t: TokenSet): Promise<Connectable[]> {
    const out: Connectable[] = [];
    const accounts: Array<{ name: string; accountName?: string }> = [];
    let page: string | undefined;
    for (let i = 0; i < 10; i += 1) {
      const u = new URL('https://mybusinessaccountmanagement.googleapis.com/v1/accounts');
      u.searchParams.set('pageSize', '20');
      if (page) u.searchParams.set('pageToken', page);
      const b = await getJson(
        this.fetchFn,
        u.toString(),
        t.accessToken,
        'Listing Business Profile accounts',
      );
      accounts.push(...((b.accounts ?? []) as typeof accounts));
      page = typeof b.nextPageToken === 'string' ? b.nextPageToken : undefined;
      if (!page) break;
    }
    for (const a of accounts) {
      let lp: string | undefined;
      for (let i = 0; i < 20; i += 1) {
        const u = new URL(
          `https://mybusinessbusinessinformation.googleapis.com/v1/${a.name}/locations`,
        );
        u.searchParams.set('readMask', 'name,title,storefrontAddress');
        u.searchParams.set('pageSize', '100');
        if (lp) u.searchParams.set('pageToken', lp);
        const b = await getJson(
          this.fetchFn,
          u.toString(),
          t.accessToken,
          'Listing Business Profile locations',
        );
        for (const l of (b.locations ?? []) as Array<{
          name: string;
          title?: string;
          storefrontAddress?: { locality?: string };
        }>) {
          const title = l.title ?? l.name;
          const city = l.storefrontAddress?.locality;
          out.push({
            // v4 localPosts take accounts/{a}/locations/{l}; Business Information returns locations/{l}.
            remoteId: `${a.name}/${l.name}`,
            displayName: city ? `${title} (${city})` : title,
            label: `${title}${city ? `, ${city}` : ''} (${a.accountName ?? a.name})`,
            meta: { account: a.name, location: l.name },
          });
        }
        lp = typeof b.nextPageToken === 'string' ? b.nextPageToken : undefined;
        if (!lp) break;
      }
    }
    return out;
  }
}

export const YOUTUBE_SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  // Reads the channel and statistics, and deletes videos (videos.delete does not accept youtube.upload).
  'https://www.googleapis.com/auth/youtube.force-ssl',
];

export class YouTubeProvider extends GoogleProvider {
  readonly platform = 'youtube';
  readonly label = 'YouTube';
  readonly instructions =
    'Send this link to the YouTube channel owner. They sign in with the Google account of the channel and allow uploads. One-time use, valid 24 h.';
  protected readonly scopes = YOUTUBE_SCOPES;

  async accounts(t: TokenSet): Promise<Connectable[]> {
    const b = await getJson(
      this.fetchFn,
      'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true&maxResults=50',
      t.accessToken,
      'Reading the YouTube channel',
    );
    return (
      (b.items ?? []) as Array<{ id: string; snippet?: { title?: string; customUrl?: string } }>
    ).map((c) => ({
      remoteId: c.id,
      displayName: c.snippet?.title ?? c.id,
      username: c.snippet?.customUrl ?? null,
      label: `${c.snippet?.title ?? c.id}${c.snippet?.customUrl ? ` (${c.snippet.customUrl})` : ''}`,
      meta: {},
    }));
  }
}

// ---------------------------------------------------------------- TikTok

export const TIKTOK_SCOPES = ['user.info.basic', 'video.publish', 'video.upload', 'video.list'];
const TIKTOK_TOKEN = 'https://open.tiktokapis.com/v2/oauth/token/';

export class TikTokProvider implements OAuthProvider {
  readonly platform = 'tiktok';
  readonly label = 'TikTok';
  readonly pkce = false; // PKCE is for TikTok's mobile and desktop SDKs; the web flow uses the secret.
  readonly instructions =
    'Send this link to the TikTok account owner. They log in to TikTok and allow posting. One-time use, valid 24 h.';

  constructor(
    private readonly cfg: Config,
    private readonly fetchFn: FetchFn,
    private readonly now: Now,
  ) {}

  configured(): boolean {
    return Boolean(this.cfg.TIKTOK_CLIENT_KEY && this.cfg.TIKTOK_CLIENT_SECRET);
  }

  authUrl(p: { state: string; redirectUri: string }): string {
    const u = new URL('https://www.tiktok.com/v2/auth/authorize/');
    u.searchParams.set('client_key', this.cfg.TIKTOK_CLIENT_KEY!);
    u.searchParams.set('scope', TIKTOK_SCOPES.join(','));
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('redirect_uri', p.redirectUri);
    u.searchParams.set('state', p.state);
    return u.toString();
  }

  private async token(form: Record<string, string>, what: string) {
    return postForm(
      this.fetchFn,
      TIKTOK_TOKEN,
      {
        client_key: this.cfg.TIKTOK_CLIENT_KEY!,
        client_secret: this.cfg.TIKTOK_CLIENT_SECRET!,
        ...form,
      },
      what,
    );
  }

  async exchange(code: string, redirectUri: string): Promise<TokenSet> {
    const r = await this.token(
      { code, grant_type: 'authorization_code', redirect_uri: redirectUri },
      'TikTok sign-in',
    );
    const t = r.ok ? tokenSet(r.body, this.now, { refreshExpires: 'refresh_expires_in' }) : null;
    if (!t) throw connectError('TikTok', r.status, r.body);
    return t;
  }

  async refresh(refreshToken: string | null): Promise<TokenSet> {
    if (!refreshToken) throw refreshError('TikTok', 400, { error: 'no refresh token' });
    const r = await this.token(
      { grant_type: 'refresh_token', refresh_token: refreshToken },
      'TikTok token refresh',
    );
    const t = r.ok ? tokenSet(r.body, this.now, { refreshExpires: 'refresh_expires_in' }) : null;
    if (!t) throw refreshError('TikTok', r.status, r.body);
    return t;
  }

  async accounts(t: TokenSet): Promise<Connectable[]> {
    const b = await getJson(
      this.fetchFn,
      'https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name',
      t.accessToken,
      'Reading the TikTok profile',
    );
    const u = (b.data as { user?: { open_id?: string; display_name?: string } } | undefined)?.user;
    if (!u?.open_id)
      throw new AdapterError(
        'invalid',
        'TikTok returned no profile.',
        'Open the connect link again.',
      );
    return [
      {
        remoteId: u.open_id,
        displayName: u.display_name ?? 'TikTok account',
        label: `TikTok: ${u.display_name ?? u.open_id}`,
        meta: {},
      },
    ];
  }
}

// ---------------------------------------------------------------- LinkedIn company pages

export const LINKEDIN_ORG_SCOPES = [
  'rw_organization_admin',
  'w_organization_social',
  'r_organization_social',
];
const LI_TOKEN = 'https://www.linkedin.com/oauth/v2/accessToken';

export class LinkedInOrgProvider implements OAuthProvider {
  readonly platform = 'linkedin_org';
  readonly label = 'LinkedIn company page';
  readonly pkce = false;
  readonly instructions =
    'Send this link to a Super admin or Content admin of the LinkedIn company page. They sign in and pick the page(s). One-time use, valid 24 h.';

  constructor(
    private readonly cfg: Config,
    private readonly fetchFn: FetchFn,
    private readonly now: Now,
  ) {}

  configured(): boolean {
    return Boolean(this.cfg.LINKEDIN_ORG_CLIENT_ID && this.cfg.LINKEDIN_ORG_CLIENT_SECRET);
  }

  authUrl(p: { state: string; redirectUri: string }): string {
    const u = new URL('https://www.linkedin.com/oauth/v2/authorization');
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('client_id', this.cfg.LINKEDIN_ORG_CLIENT_ID!);
    u.searchParams.set('redirect_uri', p.redirectUri);
    u.searchParams.set('state', p.state);
    u.searchParams.set('scope', LINKEDIN_ORG_SCOPES.join(' '));
    return u.toString();
  }

  private form(extra: Record<string, string>) {
    return {
      client_id: this.cfg.LINKEDIN_ORG_CLIENT_ID!,
      client_secret: this.cfg.LINKEDIN_ORG_CLIENT_SECRET!,
      ...extra,
    };
  }

  async exchange(code: string, redirectUri: string): Promise<TokenSet> {
    const r = await postForm(
      this.fetchFn,
      LI_TOKEN,
      this.form({ grant_type: 'authorization_code', code, redirect_uri: redirectUri }),
      'LinkedIn sign-in',
    );
    const t = r.ok ? tokenSet(r.body, this.now) : null;
    if (!t) throw connectError('LinkedIn', r.status, r.body);
    return t;
  }

  /** Programmatic refresh exists only for apps LinkedIn enabled it for; else reconnect at ~60 days. */
  async refresh(refreshToken: string | null): Promise<TokenSet> {
    if (!refreshToken) {
      throw new AdapterError(
        'auth',
        'The LinkedIn company page token expired and LinkedIn gave no refresh token.',
        'Reconnect the page with get_connect_link (platform "linkedin_org").',
      );
    }
    const r = await postForm(
      this.fetchFn,
      LI_TOKEN,
      this.form({ grant_type: 'refresh_token', refresh_token: refreshToken }),
      'LinkedIn token refresh',
    );
    const t = r.ok ? tokenSet(r.body, this.now) : null;
    if (!t) throw refreshError('LinkedIn', r.status, r.body);
    return t;
  }

  async accounts(t: TokenSet): Promise<Connectable[]> {
    const headers = {
      'LinkedIn-Version': this.cfg.LINKEDIN_API_VERSION,
      'X-Restli-Protocol-Version': '2.0.0',
    };
    const roles = new Map<string, string>();
    for (const role of ['ADMINISTRATOR', 'CONTENT_ADMINISTRATOR']) {
      const b = await getJson(
        this.fetchFn,
        `https://api.linkedin.com/rest/organizationAcls?q=roleAssignee&role=${role}&state=APPROVED&count=100`,
        t.accessToken,
        'Listing LinkedIn pages you manage',
        headers,
      );
      for (const e of (b.elements ?? []) as Array<{
        organization?: string;
        organizationTarget?: string;
      }>) {
        const urn = e.organization ?? e.organizationTarget;
        if (urn && !roles.has(urn)) roles.set(urn, role);
      }
    }
    const out: Connectable[] = [];
    for (const [urn, role] of roles) {
      const id = urn.split(':').pop()!;
      let name = `LinkedIn page ${id}`;
      let vanity: string | null = null;
      try {
        const o = await getJson(
          this.fetchFn,
          `https://api.linkedin.com/rest/organizations/${id}`,
          t.accessToken,
          'Reading the LinkedIn page',
          headers,
        );
        if (typeof o.localizedName === 'string') name = o.localizedName;
        if (typeof o.vanityName === 'string') vanity = o.vanityName;
      } catch {
        // Content admins may not read the organization; keep the id.
      }
      out.push({
        remoteId: urn,
        displayName: name,
        username: vanity,
        label: `${name} (${role === 'ADMINISTRATOR' ? 'admin' : 'content admin'})`,
        meta: { role },
      });
    }
    return out;
  }
}

// ---------------------------------------------------------------- Pinterest

export const PINTEREST_SCOPES = ['boards:read', 'pins:read', 'pins:write', 'user_accounts:read'];

/** Trial access ("development") writes to Pinterest's sandbox; Standard access to production. */
export function pinterestBase(cfg: Pick<Config, 'PINTEREST_ACCESS'>): string {
  return cfg.PINTEREST_ACCESS === 'approved'
    ? 'https://api.pinterest.com/v5'
    : 'https://api-sandbox.pinterest.com/v5';
}

export class PinterestProvider implements OAuthProvider {
  readonly platform = 'pinterest';
  readonly label = 'Pinterest';
  readonly pkce = false;
  readonly instructions =
    'Send this link to the Pinterest business account owner. They log in, allow access and pick the board(s) to post to. One-time use, valid 24 h.';

  constructor(
    private readonly cfg: Config,
    private readonly fetchFn: FetchFn,
    private readonly now: Now,
  ) {}

  configured(): boolean {
    return Boolean(this.cfg.PINTEREST_APP_ID && this.cfg.PINTEREST_APP_SECRET);
  }

  authUrl(p: { state: string; redirectUri: string }): string {
    const u = new URL('https://www.pinterest.com/oauth/');
    u.searchParams.set('client_id', this.cfg.PINTEREST_APP_ID!);
    u.searchParams.set('redirect_uri', p.redirectUri);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('scope', PINTEREST_SCOPES.join(','));
    u.searchParams.set('state', p.state);
    return u.toString();
  }

  private async token(form: Record<string, string>, what: string) {
    return postForm(this.fetchFn, 'https://api.pinterest.com/v5/oauth/token', form, what, {
      Authorization: basicAuth(this.cfg.PINTEREST_APP_ID!, this.cfg.PINTEREST_APP_SECRET!),
    });
  }

  async exchange(code: string, redirectUri: string): Promise<TokenSet> {
    const r = await this.token(
      // Apps created before 2025-09-25 must ask for the continuous refresh token explicitly.
      {
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        continuous_refresh: 'true',
      },
      'Pinterest sign-in',
    );
    const t = r.ok ? tokenSet(r.body, this.now) : null;
    if (!t) throw connectError('Pinterest', r.status, r.body);
    return t;
  }

  async refresh(refreshToken: string | null): Promise<TokenSet> {
    if (!refreshToken) throw refreshError('Pinterest', 400, { error: 'no refresh token' });
    const r = await this.token(
      { grant_type: 'refresh_token', refresh_token: refreshToken, continuous_refresh: 'true' },
      'Pinterest token refresh',
    );
    const t = r.ok ? tokenSet(r.body, this.now) : null;
    if (!t) throw refreshError('Pinterest', r.status, r.body);
    return t;
  }

  async accounts(t: TokenSet): Promise<Connectable[]> {
    const base = pinterestBase(this.cfg);
    const me = await getJson(
      this.fetchFn,
      `${base}/user_account`,
      t.accessToken,
      'Reading the Pinterest account',
    );
    const user = typeof me.username === 'string' ? me.username : 'Pinterest';
    const out: Connectable[] = [];
    let bookmark: string | undefined;
    for (let i = 0; i < 10; i += 1) {
      const u = new URL(`${base}/boards`);
      u.searchParams.set('page_size', '100');
      if (bookmark) u.searchParams.set('bookmark', bookmark);
      const b = await getJson(
        this.fetchFn,
        u.toString(),
        t.accessToken,
        'Listing Pinterest boards',
      );
      for (const board of (b.items ?? []) as Array<{
        id: string;
        name: string;
        privacy?: string;
      }>) {
        out.push({
          remoteId: board.id,
          displayName: `${user} / ${board.name}`,
          username: user,
          label: `Board: ${board.name}${board.privacy && board.privacy !== 'PUBLIC' ? ` (${board.privacy.toLowerCase()})` : ''}`,
          meta: { board_name: board.name, privacy: board.privacy ?? null },
        });
      }
      bookmark = typeof b.bookmark === 'string' && b.bookmark ? b.bookmark : undefined;
      if (!bookmark) break;
    }
    return out;
  }
}

// ---------------------------------------------------------------- Threads

export const THREADS_SCOPES = [
  'threads_basic',
  'threads_content_publish',
  'threads_manage_insights',
  'threads_delete',
  // Read and hide replies, and answer them (engagement inbox, #35).
  'threads_read_replies',
  'threads_manage_replies',
];
export const THREADS_GRAPH = 'https://graph.threads.com';

export class ThreadsProvider implements OAuthProvider {
  readonly platform = 'threads';
  readonly label = 'Threads';
  readonly pkce = false;
  /** Long-lived tokens last 60 days; refresh during the last week (must be ≥ 24 h old). */
  readonly refreshBeforeMs = 7 * 86_400_000;
  readonly instructions =
    'Send this link to the Threads account owner. They log in with Instagram/Threads and allow posting. One-time use, valid 24 h.';

  constructor(
    private readonly cfg: Config,
    private readonly fetchFn: FetchFn,
    private readonly now: Now,
  ) {}

  configured(): boolean {
    return Boolean(this.cfg.THREADS_APP_ID && this.cfg.THREADS_APP_SECRET);
  }

  authUrl(p: { state: string; redirectUri: string }): string {
    const u = new URL('https://threads.com/oauth/authorize');
    u.searchParams.set('client_id', this.cfg.THREADS_APP_ID!);
    u.searchParams.set('redirect_uri', p.redirectUri);
    u.searchParams.set('scope', THREADS_SCOPES.join(','));
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('state', p.state);
    return u.toString();
  }

  async exchange(code: string, redirectUri: string): Promise<TokenSet> {
    const r = await postForm(
      this.fetchFn,
      `${THREADS_GRAPH}/oauth/access_token`,
      {
        client_id: this.cfg.THREADS_APP_ID!,
        client_secret: this.cfg.THREADS_APP_SECRET!,
        code,
        grant_type: 'authorization_code',
        redirect_uri: redirectUri,
      },
      'Threads sign-in',
    );
    const short = r.ok ? tokenSet(r.body, this.now) : null;
    if (!short) throw connectError('Threads', r.status, r.body);
    // Short-lived (1 h) → long-lived (60 days).
    const u = new URL(`${THREADS_GRAPH}/access_token`);
    u.searchParams.set('grant_type', 'th_exchange_token');
    u.searchParams.set('client_secret', this.cfg.THREADS_APP_SECRET!);
    u.searchParams.set('access_token', short.accessToken);
    const res = await call(this.fetchFn, u, { method: 'GET' }, 'Threads token exchange');
    const body = await readJson(res);
    const long = res.ok ? tokenSet(body, this.now) : null;
    if (!long) throw connectError('Threads', res.status, body);
    return long;
  }

  async refresh(_refresh: string | null, accessToken: string): Promise<TokenSet> {
    const u = new URL(`${THREADS_GRAPH}/refresh_access_token`);
    u.searchParams.set('grant_type', 'th_refresh_token');
    u.searchParams.set('access_token', accessToken);
    const res = await call(this.fetchFn, u, { method: 'GET' }, 'Threads token refresh');
    const body = await readJson(res);
    const t = res.ok ? tokenSet(body, this.now) : null;
    if (!t) throw refreshError('Threads', res.status, body);
    return t;
  }

  async accounts(t: TokenSet): Promise<Connectable[]> {
    const b = await getJson(
      this.fetchFn,
      `${THREADS_GRAPH}/v1.0/me?fields=id,username,name`,
      t.accessToken,
      'Reading the Threads profile',
    );
    const id = String(b.id ?? '');
    if (!id)
      throw new AdapterError(
        'invalid',
        'Threads returned no profile.',
        'Open the connect link again.',
      );
    const username = typeof b.username === 'string' ? b.username : null;
    return [
      {
        remoteId: id,
        displayName: username ? `@${username}` : String(b.name ?? 'Threads account'),
        username,
        label: `Threads: ${username ? `@${username}` : id}`,
        meta: {},
      },
    ];
  }
}

// ---------------------------------------------------------------- X

export const X_SCOPES = [
  'tweet.read',
  'tweet.write',
  'users.read',
  'offline.access',
  'media.write',
];
const X_TOKEN = 'https://api.x.com/2/oauth2/token';

export class XProvider implements OAuthProvider {
  readonly platform = 'x';
  readonly label = 'X';
  readonly pkce = true;
  readonly instructions =
    'Send this link to the X account owner. They log in to X and authorize posting. One-time use, valid 24 h.';

  constructor(
    private readonly cfg: Config,
    private readonly fetchFn: FetchFn,
    private readonly now: Now,
  ) {}

  configured(): boolean {
    return Boolean(this.cfg.X_CLIENT_ID && this.cfg.X_CLIENT_SECRET);
  }

  authUrl(p: { state: string; redirectUri: string; codeChallenge?: string }): string {
    const u = new URL('https://x.com/i/oauth2/authorize');
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('client_id', this.cfg.X_CLIENT_ID!);
    u.searchParams.set('redirect_uri', p.redirectUri);
    u.searchParams.set('scope', X_SCOPES.join(' '));
    u.searchParams.set('state', p.state);
    u.searchParams.set('code_challenge', p.codeChallenge ?? '');
    u.searchParams.set('code_challenge_method', 'S256');
    return u.toString();
  }

  private auth() {
    return { Authorization: basicAuth(this.cfg.X_CLIENT_ID!, this.cfg.X_CLIENT_SECRET!) };
  }

  async exchange(code: string, redirectUri: string, verifier?: string): Promise<TokenSet> {
    const r = await postForm(
      this.fetchFn,
      X_TOKEN,
      {
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier ?? '',
      },
      'X sign-in',
      this.auth(),
    );
    const t = r.ok ? tokenSet(r.body, this.now) : null;
    if (!t) throw connectError('X', r.status, r.body);
    return t;
  }

  async refresh(refreshToken: string | null): Promise<TokenSet> {
    if (!refreshToken) throw refreshError('X', 400, { error: 'no refresh token' });
    const r = await postForm(
      this.fetchFn,
      X_TOKEN,
      { grant_type: 'refresh_token', refresh_token: refreshToken },
      'X token refresh',
      this.auth(),
    );
    const t = r.ok ? tokenSet(r.body, this.now) : null;
    if (!t) throw refreshError('X', r.status, r.body);
    return t;
  }

  async accounts(t: TokenSet): Promise<Connectable[]> {
    const b = await getJson(
      this.fetchFn,
      'https://api.x.com/2/users/me',
      t.accessToken,
      'Reading the X profile',
    );
    const u = b.data as { id?: string; name?: string; username?: string } | undefined;
    if (!u?.id)
      throw new AdapterError('invalid', 'X returned no profile.', 'Open the connect link again.');
    return [
      {
        remoteId: u.id,
        displayName: u.username ? `@${u.username}` : (u.name ?? 'X account'),
        username: u.username ?? null,
        label: `X: @${u.username ?? u.id}`,
        meta: {},
      },
    ];
  }
}

// ---------------------------------------------------------------- registry

export type Providers = Map<string, OAuthProvider>;

export function buildProviders(cfg: Config, fetchFn: FetchFn, now: Now): Providers {
  const list: OAuthProvider[] = [
    new GbpProvider(cfg, fetchFn, now),
    new YouTubeProvider(cfg, fetchFn, now),
    new TikTokProvider(cfg, fetchFn, now),
    new LinkedInOrgProvider(cfg, fetchFn, now),
    new PinterestProvider(cfg, fetchFn, now),
    new ThreadsProvider(cfg, fetchFn, now),
    new XProvider(cfg, fetchFn, now),
  ];
  return new Map(list.map((p) => [p.platform, p]));
}

/** Tokens handed back by a provider are registered for scrubbing (refresh paths included). */
export function registerTokens(t: TokenSet): void {
  registerToken(t.accessToken);
  registerToken(t.refreshToken);
}
