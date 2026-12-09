/**
 * Connect providers for the Milestone C platforms: authorize URLs, code exchange, account
 * listing (the picker's choices), refresh and error mapping. Fixtures only.
 */
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import {
  basicAuth,
  connectError,
  expiry,
  oauthMessage,
  refreshError,
  tokenSet,
} from '../../src/connect/oauth.js';
import {
  buildProviders,
  GBP_SCOPE,
  LINKEDIN_ORG_SCOPES,
  pinterestBase,
  THREADS_SCOPES,
  TIKTOK_SCOPES,
  X_SCOPES,
  YOUTUBE_SCOPES,
} from '../../src/connect/providers.js';
import { scrubSecrets } from '../../src/lib/secrets.js';
import { rejection, json } from '../adapter-req.js';
import { fixture, type Route } from '../fake-fetch.js';
import { testEnv } from '../helpers.js';

const NOW = new Date('2026-12-09T10:00:00Z');
const now = () => NOW;
const env = {
  TIKTOK_CLIENT_KEY: 'tt-key',
  TIKTOK_CLIENT_SECRET: 'tt-secret',
  LINKEDIN_ORG_CLIENT_ID: 'lio-id',
  LINKEDIN_ORG_CLIENT_SECRET: 'lio-secret',
  PINTEREST_APP_ID: 'pin-id',
  PINTEREST_APP_SECRET: 'pin-secret',
  THREADS_APP_ID: 'th-id',
  THREADS_APP_SECRET: 'th-secret',
  X_CLIENT_ID: 'x-id',
  X_CLIENT_SECRET: 'x-secret',
};
const REDIRECT = 'http://localhost:3999/connect/oauth/p/callback';

function providers(routes: Array<[string, Route]> = [], extra: Record<string, string> = {}) {
  const f = fixture(routes);
  const p = buildProviders(loadConfig(testEnv({ ...env, ...extra })), f.fetchFn, now);
  return { ...f, get: (name: string) => p.get(name)! };
}

const q = (url: string) => new URL(url).searchParams;

describe('OAuth helpers', () => {
  it('parses token responses and registers every token for scrubbing', () => {
    const t = tokenSet(
      {
        access_token: 'fake-access-aaaa',
        refresh_token: 'fake-refresh-bbbb',
        expires_in: 3600,
        refresh_token_expires_in: 86400,
        scope: 'a,b c',
      },
      now,
    )!;
    expect(t).toEqual({
      accessToken: 'fake-access-aaaa',
      refreshToken: 'fake-refresh-bbbb',
      expiresAt: new Date(NOW.getTime() + 3_600_000),
      refreshExpiresAt: new Date(NOW.getTime() + 86_400_000),
      scopes: ['a', 'b', 'c'],
    });
    expect(scrubSecrets('x fake-access-aaaa fake-refresh-bbbb')).not.toMatch(
      /fake-(access|refresh)/,
    );
    expect(tokenSet({ error: 'nope' }, now)).toBeNull();
    expect(tokenSet({ access_token: 'only-access-token' }, now)).toEqual({
      accessToken: 'only-access-token',
      expiresAt: null,
    });
    expect(expiry(now, 'x')).toBeNull();
    expect(expiry(now, -1)).toBeNull();
  });

  it('maps OAuth errors without leaking anything but the message', () => {
    expect(oauthMessage({ error: 'invalid_grant', error_description: 'Code expired' }, 400)).toBe(
      'Code expired',
    );
    expect(oauthMessage({ error: { message: 'bad' } }, 400)).toBe('bad');
    expect(oauthMessage({ message: 'm' }, 400)).toBe('m');
    expect(oauthMessage({}, 502)).toBe('HTTP 502');
    expect(refreshError('X', 400, { error: 'invalid_request' }).kind).toBe('auth');
    expect(refreshError('X', 200, { error: 'token revoked' }).kind).toBe('auth');
    const transient = refreshError('X', 503, {});
    expect([transient.kind, transient.fix]).toEqual(['retryable', 'Will retry automatically.']);
    expect(connectError('X', 401, {}).fix).toMatch(/connect link again/);
    expect(basicAuth('a', 'b')).toBe(`Basic ${Buffer.from('a:b').toString('base64')}`);
  });
});

describe('Google providers (Business Profile, YouTube)', () => {
  const token = (scope: string, refresh = true) =>
    json({
      access_token: 'g-access-token',
      expires_in: 3599,
      scope,
      ...(refresh ? { refresh_token: 'g-refresh-token' } : {}),
    });

  it('asks for offline access with PKCE and the right scopes', () => {
    const { get } = providers();
    const gbp = q(get('gbp').authUrl({ state: 's1', redirectUri: REDIRECT, codeChallenge: 'cc' }));
    expect(gbp.get('scope')).toBe(GBP_SCOPE);
    expect(gbp.get('access_type')).toBe('offline');
    expect(gbp.get('code_challenge')).toBe('cc');
    expect(gbp.get('state')).toBe('s1');
    expect(q(get('youtube').authUrl({ state: 's', redirectUri: REDIRECT })).get('scope')).toBe(
      YOUTUBE_SCOPES.join(' '),
    );
    expect(get('gbp').pkce && get('youtube').pkce).toBe(true);
  });

  it('lists every location of every account, paging both', async () => {
    const { calls, get } = providers([
      ['POST /token', () => token(GBP_SCOPE)],
      [
        'GET /v1/accounts',
        (c) =>
          c.url.searchParams.get('pageToken')
            ? { accounts: [{ name: 'accounts/2', accountName: 'Second' }] }
            : {
                accounts: [{ name: 'accounts/1', accountName: 'Bakery Group' }],
                nextPageToken: 'n',
              },
      ],
      [
        'GET /v1/accounts/1/locations',
        (c) =>
          c.url.searchParams.get('pageToken')
            ? { locations: [{ name: 'locations/11', title: 'Bakery East' }] }
            : {
                locations: [
                  {
                    name: 'locations/10',
                    title: 'Bakery',
                    storefrontAddress: { locality: 'Lahore' },
                  },
                ],
                nextPageToken: 'p2',
              },
      ],
      ['GET /v1/accounts/2/locations', () => ({})],
    ]);
    const p = get('gbp');
    const t = await p.exchange('code', REDIRECT, 'verifier');
    expect(t.refreshToken).toBe('g-refresh-token');
    expect(calls[0]!.body).toMatchObject({ code: 'code', code_verifier: 'verifier' });
    const accounts = await p.accounts(t);
    expect(accounts).toEqual([
      {
        remoteId: 'accounts/1/locations/10',
        displayName: 'Bakery (Lahore)',
        label: 'Bakery, Lahore (Bakery Group)',
        meta: { account: 'accounts/1', location: 'locations/10' },
      },
      {
        remoteId: 'accounts/1/locations/11',
        displayName: 'Bakery East',
        label: 'Bakery East (Bakery Group)',
        meta: { account: 'accounts/1', location: 'locations/11' },
      },
    ]);
    const loc = calls.find((c) => c.url.pathname === '/v1/accounts/1/locations')!;
    expect(loc.url.searchParams.get('readMask')).toBe('name,title,storefrontAddress');
    expect(loc.headers.get('authorization')).toBe('Bearer g-access-token');
  });

  it('refuses a sign-in without offline access or with unticked scopes', async () => {
    const noRefresh = providers([['POST /token', () => token(GBP_SCOPE, false)]]);
    expect((await rejection(noRefresh.get('gbp').exchange('c', REDIRECT))).message).toMatch(
      /offline/,
    );
    const partial = providers([
      ['POST /token', () => token('https://www.googleapis.com/auth/youtube.upload')],
    ]);
    const e = await rejection(partial.get('youtube').exchange('c', REDIRECT));
    expect(e.kind).toBe('permission');
    expect(e.message).toContain('youtube.force-ssl');
    const bad = providers([['POST /token', () => json({ error: 'invalid_grant' }, 400)]]);
    expect((await rejection(bad.get('youtube').exchange('c', REDIRECT))).kind).toBe('auth');
  });

  it('lists the YouTube channel and refreshes; a revoked grant needs a reconnect', async () => {
    let refresh: Response = json({ access_token: 'g-new-access', expires_in: 3599 });
    const { get } = providers([
      [
        'GET /youtube/v3/channels',
        () => ({ items: [{ id: 'UC1', snippet: { title: 'Bakery TV', customUrl: '@bakerytv' } }] }),
      ],
      ['POST /token', () => refresh],
    ]);
    const p = get('youtube');
    expect(await p.accounts({ accessToken: 'a', expiresAt: null })).toEqual([
      {
        remoteId: 'UC1',
        displayName: 'Bakery TV',
        username: '@bakerytv',
        label: 'Bakery TV (@bakerytv)',
        meta: {},
      },
    ]);
    expect(await p.refresh!('r', 'a')).toEqual({
      accessToken: 'g-new-access',
      expiresAt: new Date(NOW.getTime() + 3_599_000),
    });
    refresh = json(
      { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' },
      400,
    );
    expect((await rejection(p.refresh!('r', 'a'))).kind).toBe('auth');
    refresh = json({ error: 'backend' }, 503);
    expect((await rejection(p.refresh!('r', 'a'))).kind).toBe('retryable');
    expect((await rejection(p.refresh!(null, 'a'))).kind).toBe('auth');
  });
});

describe('TikTok provider', () => {
  const tok = {
    access_token: 'act.tiktok-access',
    expires_in: 7200,
    refresh_token: 'rft.tiktok-refresh',
    refresh_expires_in: 15_552_000,
    open_id: 'open-1',
    scope: TIKTOK_SCOPES.join(','),
  };

  it('signs in with the client key and secret, reads the profile, and refreshes', async () => {
    const { calls, get } = providers([
      ['POST /v2/oauth/token/', () => tok],
      [
        'GET /v2/user/info/',
        () => ({ data: { user: { open_id: 'open-1', display_name: 'Bakery' } } }),
      ],
    ]);
    const p = get('tiktok');
    const auth = q(p.authUrl({ state: 's', redirectUri: REDIRECT }));
    expect([auth.get('client_key'), auth.get('scope'), auth.get('response_type')]).toEqual([
      'tt-key',
      'user.info.basic,video.publish,video.upload,video.list',
      'code',
    ]);
    expect(p.pkce).toBe(false);
    const t = await p.exchange('code', REDIRECT);
    expect(calls[0]!.body).toEqual({
      client_key: 'tt-key',
      client_secret: 'tt-secret',
      code: 'code',
      grant_type: 'authorization_code',
      redirect_uri: REDIRECT,
    });
    expect(t.refreshExpiresAt).toEqual(new Date(NOW.getTime() + 15_552_000_000));
    expect(t.expiresAt).toEqual(new Date(NOW.getTime() + 7_200_000));
    expect(await p.accounts(t)).toEqual([
      { remoteId: 'open-1', displayName: 'Bakery', label: 'TikTok: Bakery', meta: {} },
    ]);
    expect(calls[1]!.url.searchParams.get('fields')).toBe('open_id,display_name');
    await p.refresh!('rft.tiktok-refresh', 'x');
    expect(calls[2]!.body).toMatchObject({
      grant_type: 'refresh_token',
      refresh_token: 'rft.tiktok-refresh',
    });
  });

  it('maps failures', async () => {
    const { get } = providers([
      [
        'POST /v2/oauth/token/',
        () => json({ error: 'invalid_grant', error_description: 'Code expired' }, 400),
      ],
      ['GET /v2/user/info/', () => ({ data: {} })],
    ]);
    const p = get('tiktok');
    expect((await rejection(p.exchange('c', REDIRECT))).message).toContain('Code expired');
    expect((await rejection(p.refresh!('r', 'a'))).kind).toBe('auth');
    expect((await rejection(p.refresh!(null, 'a'))).kind).toBe('auth');
    expect((await rejection(p.accounts({ accessToken: 'a', expiresAt: null }))).kind).toBe(
      'invalid',
    );
  });
});

describe('LinkedIn company page provider', () => {
  it('lists pages from both roles once, with names where readable', async () => {
    const { calls, get } = providers([
      [
        'POST /oauth/v2/accessToken',
        () => ({ access_token: 'li-org-access', expires_in: 5_184_000 }),
      ],
      [
        'GET /rest/organizationAcls',
        (c) =>
          c.url.searchParams.get('role') === 'ADMINISTRATOR'
            ? { elements: [{ organization: 'urn:li:organization:1' }] }
            : {
                elements: [
                  { organization: 'urn:li:organization:1' },
                  { organizationTarget: 'urn:li:organization:2' },
                ],
              },
      ],
      [
        'GET /rest/organizations/1',
        () => ({ localizedName: 'Builders Ltd', vanityName: 'builders' }),
      ],
      ['GET /rest/organizations/2', () => json({ message: 'Not enough permissions' }, 403)],
    ]);
    const p = get('linkedin_org');
    expect(q(p.authUrl({ state: 's', redirectUri: REDIRECT })).get('scope')).toBe(
      LINKEDIN_ORG_SCOPES.join(' '),
    );
    expect(q(p.authUrl({ state: 's', redirectUri: REDIRECT })).get('client_id')).toBe('lio-id');
    const t = await p.exchange('code', REDIRECT);
    expect(calls[0]!.body).toMatchObject({ client_id: 'lio-id', client_secret: 'lio-secret' });
    expect(await p.accounts(t)).toEqual([
      {
        remoteId: 'urn:li:organization:1',
        displayName: 'Builders Ltd',
        username: 'builders',
        label: 'Builders Ltd (admin)',
        meta: { role: 'ADMINISTRATOR' },
      },
      {
        remoteId: 'urn:li:organization:2',
        displayName: 'LinkedIn page 2',
        username: null,
        label: 'LinkedIn page 2 (content admin)',
        meta: { role: 'CONTENT_ADMINISTRATOR' },
      },
    ]);
    expect(calls[1]!.headers.get('x-restli-protocol-version')).toBe('2.0.0');
    expect(calls[1]!.headers.get('linkedin-version')).toBeTruthy();
  });

  it('refreshes only with a refresh token LinkedIn issued', async () => {
    const { calls, get } = providers([
      ['POST /oauth/v2/accessToken', () => ({ access_token: 'li-org-new', expires_in: 100 })],
    ]);
    const p = get('linkedin_org');
    const e = await rejection(p.refresh!(null, 'a'));
    expect([e.kind, e.fix]).toEqual([
      'auth',
      'Reconnect the page with get_connect_link (platform "linkedin_org").',
    ]);
    expect(calls).toHaveLength(0);
    expect((await p.refresh!('li-ref', 'a')).accessToken).toBe('li-org-new');
  });
});

describe('Pinterest provider', () => {
  it('uses Basic auth, asks for continuous refresh, and lists boards from the right host', async () => {
    const routes: Array<[string, Route]> = [
      [
        'POST /v5/oauth/token',
        () => ({
          access_token: 'pina_access',
          expires_in: 2_592_000,
          refresh_token: 'pinr_refresh',
          refresh_token_expires_in: 5_184_000,
          scope: 'boards:read,pins:read,pins:write,user_accounts:read',
        }),
      ],
      ['GET /v5/user_account', () => ({ username: 'bakery' })],
      [
        'GET /v5/boards',
        (c) =>
          c.url.searchParams.get('bookmark')
            ? { items: [{ id: 'B2', name: 'Secret', privacy: 'SECRET' }], bookmark: null }
            : { items: [{ id: 'B1', name: 'Cakes', privacy: 'PUBLIC' }], bookmark: 'bm' },
      ],
    ];
    const { calls, get } = providers(routes);
    const p = get('pinterest');
    const auth = q(p.authUrl({ state: 's', redirectUri: REDIRECT }));
    expect(auth.get('scope')).toBe('boards:read,pins:read,pins:write,user_accounts:read');
    const t = await p.exchange('code', REDIRECT);
    expect(calls[0]!.headers.get('authorization')).toBe(basicAuth('pin-id', 'pin-secret'));
    expect(calls[0]!.body).toMatchObject({ continuous_refresh: 'true', code: 'code' });
    expect(t.refreshExpiresAt).toEqual(new Date(NOW.getTime() + 5_184_000_000));
    const boards = await p.accounts(t);
    expect(boards.map((b) => [b.remoteId, b.label])).toEqual([
      ['B1', 'Board: Cakes'],
      ['B2', 'Board: Secret (secret)'],
    ]);
    expect(calls[1]!.url.origin).toBe('https://api-sandbox.pinterest.com');
    const prod = providers(routes, { PINTEREST_ACCESS: 'approved' });
    await prod.get('pinterest').accounts(t);
    expect(prod.calls[0]!.url.origin).toBe('https://api.pinterest.com');
    expect(pinterestBase({ PINTEREST_ACCESS: 'pending' })).toContain('sandbox');
  });

  it('refreshes continuously and maps a refused refresh to a reconnect', async () => {
    let reply: Response = json({
      access_token: 'pina_new',
      expires_in: 2_592_000,
      refresh_token: 'pinr_new',
    });
    const { calls, get } = providers([['POST /v5/oauth/token', () => reply]]);
    const p = get('pinterest');
    expect((await p.refresh!('pinr_refresh', 'a')).refreshToken).toBe('pinr_new');
    expect(calls[0]!.body).toEqual({
      grant_type: 'refresh_token',
      refresh_token: 'pinr_refresh',
      continuous_refresh: 'true',
    });
    reply = json({ code: 1, message: 'invalid_grant' }, 400);
    expect((await rejection(p.refresh!('pinr_refresh', 'a'))).kind).toBe('auth');
  });
});

describe('Threads provider', () => {
  it('swaps the code for a short token, then a 60-day token, and reads the profile', async () => {
    const { calls, get } = providers([
      ['POST /oauth/access_token', () => ({ access_token: 'th-short-token', user_id: 1784 })],
      [
        'GET /access_token',
        () => ({ access_token: 'th-long-token', token_type: 'bearer', expires_in: 5_183_944 }),
      ],
      ['GET /me', () => ({ id: '1784', username: 'bakery', name: 'Bakery' })],
    ]);
    const p = get('threads');
    const auth = q(p.authUrl({ state: 's', redirectUri: REDIRECT }));
    expect(auth.get('scope')).toBe(THREADS_SCOPES.join(','));
    expect(new URL(p.authUrl({ state: 's', redirectUri: REDIRECT })).origin).toBe(
      'https://threads.com',
    );
    const t = await p.exchange('code', REDIRECT);
    expect(calls[0]!.body).toMatchObject({ client_id: 'th-id', grant_type: 'authorization_code' });
    expect(calls[1]!.url.searchParams.get('grant_type')).toBe('th_exchange_token');
    expect(calls[1]!.url.searchParams.get('access_token')).toBe('th-short-token');
    expect(t).toMatchObject({ accessToken: 'th-long-token' });
    expect(t.expiresAt).toEqual(new Date(NOW.getTime() + 5_183_944_000));
    expect(await p.accounts(t)).toEqual([
      {
        remoteId: '1784',
        displayName: '@bakery',
        username: 'bakery',
        label: 'Threads: @bakery',
        meta: {},
      },
    ]);
    expect(p.refreshBeforeMs).toBe(7 * 86_400_000);
  });

  it('refreshes the long-lived token itself; a failed exchange or refresh is an auth error', async () => {
    let refresh: Response = json({ access_token: 'th-refreshed', expires_in: 5_184_000 });
    const { calls, get } = providers([
      ['POST /oauth/access_token', () => ({ access_token: 'th-short-token' })],
      ['GET /access_token', () => json({ error: { message: 'Session expired' } }, 400)],
      ['GET /refresh_access_token', () => refresh],
      ['GET /me', () => ({})],
    ]);
    const p = get('threads');
    expect((await rejection(p.exchange('code', REDIRECT))).message).toContain('Session expired');
    expect((await p.refresh!(null, 'th-long-token')).accessToken).toBe('th-refreshed');
    const r = calls.find((c) => c.url.pathname === '/refresh_access_token')!;
    expect(r.url.searchParams.get('grant_type')).toBe('th_refresh_token');
    expect(r.url.searchParams.get('access_token')).toBe('th-long-token');
    refresh = json({ error: { message: 'Error validating access token', code: 190 } }, 400);
    expect((await rejection(p.refresh!(null, 'x'))).kind).toBe('auth');
    expect((await rejection(p.accounts({ accessToken: 'a', expiresAt: null }))).kind).toBe(
      'invalid',
    );
  });
});

describe('X provider', () => {
  it('uses PKCE and Basic auth, reads the user, and refreshes', async () => {
    const { calls, get } = providers([
      [
        'POST /2/oauth2/token',
        (c) => ({
          access_token: c.body.grant_type === 'refresh_token' ? 'x-access-2' : 'x-access-1',
          refresh_token: 'x-refresh-2',
          expires_in: 7200,
          scope: X_SCOPES.join(' '),
        }),
      ],
      ['GET /2/users/me', () => ({ data: { id: '42', name: 'Bakery', username: 'bakery' } })],
    ]);
    const p = get('x');
    const auth = q(p.authUrl({ state: 's', redirectUri: REDIRECT, codeChallenge: 'chal' }));
    expect([auth.get('code_challenge'), auth.get('code_challenge_method')]).toEqual([
      'chal',
      'S256',
    ]);
    expect(auth.get('scope')).toBe('tweet.read tweet.write users.read offline.access media.write');
    expect(p.pkce).toBe(true);
    const t = await p.exchange('code', REDIRECT, 'verif');
    expect(calls[0]!.body).toEqual({
      grant_type: 'authorization_code',
      code: 'code',
      redirect_uri: REDIRECT,
      code_verifier: 'verif',
    });
    expect(calls[0]!.headers.get('authorization')).toBe(basicAuth('x-id', 'x-secret'));
    expect(await p.accounts(t)).toEqual([
      { remoteId: '42', displayName: '@bakery', username: 'bakery', label: 'X: @bakery', meta: {} },
    ]);
    expect((await p.refresh!('x-refresh-1', 'a')).accessToken).toBe('x-access-2');
  });

  it('maps failures and reports unconfigured providers', async () => {
    const { get } = providers([
      ['POST /2/oauth2/token', () => json({ error: 'invalid_request' }, 400)],
      ['GET /2/users/me', () => json({ title: 'Unauthorized' }, 401)],
    ]);
    const p = get('x');
    expect((await rejection(p.exchange('c', REDIRECT, 'v'))).kind).toBe('auth');
    expect((await rejection(p.refresh!('r', 'a'))).kind).toBe('auth');
    expect((await rejection(p.refresh!(null, 'a'))).kind).toBe('auth');
    expect((await rejection(p.accounts({ accessToken: 'a', expiresAt: null }))).kind).toBe('auth');
    const bare = buildProviders(loadConfig(testEnv()), fixture([]).fetchFn, now);
    for (const name of ['tiktok', 'linkedin_org', 'pinterest', 'threads', 'x'])
      expect([name, bare.get(name)!.configured()]).toEqual([name, false]);
    expect(bare.get('gbp')!.configured()).toBe(true); // shares the Google client
    expect([...bare.keys()].sort()).toEqual([
      'gbp',
      'linkedin_org',
      'pinterest',
      'threads',
      'tiktok',
      'x',
      'youtube',
    ]);
  });
});
