/** Human-facing pages: Google sign-in, approvals, and platform connect flows (fixtures, no network). */
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../src/http/app.js';
import { sha256Hex } from '../../src/lib/crypto.js';
import { createConnectLink, listAccountsView } from '../../src/services/accounts.js';
import { policyOf, setPolicy, upsertBrand } from '../../src/services/brands.js';
import { createPost, getPost } from '../../src/services/posts.js';
import { claude, makeDeps, seedAccount, type TestDeps } from '../helpers.js';

type Handler = (url: URL, init?: RequestInit) => Response | Promise<Response>;
let handler: Handler = () => {
  throw new Error('no handler');
};
const calls: Array<{ url: URL; init?: RequestInit }> = [];
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
const idToken = (claims: Record<string, unknown>) =>
  `e30.${Buffer.from(JSON.stringify({ iss: 'https://accounts.google.com', aud: 'google-client', exp: Math.floor(Date.now() / 1000) + 600, sub: 'g-1', ...claims })).toString('base64url')}.sig`;

let deps: TestDeps;
let app: Express;
let brandId: string;
const COOKIE = 'gsm_sess=web-flow-session';

beforeAll(async () => {
  deps = await makeDeps({
    fetchFn: async (input, init) => {
      const url = new URL(String(input));
      calls.push({ url, init });
      return handler(url, init);
    },
  });
  deps.clock.now = new Date();
  app = createApp(deps).app;
  const r = await upsertBrand(deps, claude, {
    slug: 'webbrand',
    name: 'Web Brand',
    timezone: 'Asia/Karachi',
  });
  brandId = (r.brand as { brand_id: string }).brand_id;
  await seedAccount(deps, brandId, 'mock');
  await deps.owner.query(
    'INSERT INTO web_sessions (id_hash, email, expires_at) VALUES ($1, $2, $3)',
    [sha256Hex('web-flow-session'), 'approver@example.com', new Date(Date.now() + 3_600_000)],
  );
});
afterAll(async () => deps.close());
beforeEach(() => {
  calls.length = 0;
});

const pathOf = (u: string) => {
  const x = new URL(u);
  return x.pathname + x.search;
};
const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!;

describe('Google sign-in', () => {
  async function start(): Promise<string> {
    const r = await request(app).get('/auth/google/start?next=/somewhere');
    expect(r.status).toBe(302);
    const u = new URL(r.headers.location!);
    expect(u.host).toBe('accounts.google.com');
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(u.searchParams.get('redirect_uri')).toBe(
      `${deps.cfg.PUBLIC_BASE_URL}/auth/google/callback`,
    );
    return u.searchParams.get('state')!;
  }

  it('signs in an allow-listed, verified email and redirects to next', async () => {
    const state = await start();
    handler = (url) => {
      expect(url.host).toBe('oauth2.googleapis.com');
      return json({
        access_token: 'g-at',
        expires_in: 3600,
        id_token: idToken({ email: 'Approver@example.com', email_verified: true }),
      });
    };
    const r = await request(app).get(`/auth/google/callback?state=${state}&code=abc`);
    expect(r.status).toBe(302);
    expect(r.headers.location).toBe('/somewhere');
    const cookie = String(r.headers['set-cookie']);
    expect(cookie).toMatch(/gsm_sess=.+HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    // The PKCE verifier was sent to Google.
    expect(String(calls[0]!.init?.body)).toContain('code_verifier=');
  });

  it('refuses an email that is not allow-listed', async () => {
    const state = await start();
    handler = () =>
      json({
        access_token: 'g-at',
        expires_in: 3600,
        id_token: idToken({ email: 'intruder@example.com', email_verified: true }),
      });
    const r = await request(app).get(`/auth/google/callback?state=${state}&code=abc`);
    expect(r.status).toBe(403);
    expect(r.headers['set-cookie']).toBeUndefined();
  });

  it('refuses an unverified email', async () => {
    const state = await start();
    handler = () =>
      json({
        access_token: 'g-at',
        expires_in: 3600,
        id_token: idToken({ email: 'approver@example.com', email_verified: false }),
      });
    expect((await request(app).get(`/auth/google/callback?state=${state}&code=abc`)).status).toBe(
      403,
    );
  });

  it('refuses a reused or unknown state', async () => {
    const state = await start();
    handler = () =>
      json({
        access_token: 'g-at',
        expires_in: 3600,
        id_token: idToken({ email: 'approver@example.com', email_verified: true }),
      });
    expect((await request(app).get(`/auth/google/callback?state=${state}&code=abc`)).status).toBe(
      302,
    );
    expect((await request(app).get(`/auth/google/callback?state=${state}&code=abc`)).status).toBe(
      400,
    );
    expect((await request(app).get('/auth/google/callback?state=st_nope&code=abc')).status).toBe(
      400,
    );
  });

  it('refuses a sign-in whose ID token has no email (or no ID token at all)', async () => {
    let state = await start();
    handler = () =>
      json({ access_token: 'g-at', expires_in: 3600, id_token: idToken({ email_verified: true }) });
    let r = await request(app).get(`/auth/google/callback?state=${state}&code=abc`);
    expect(r.status).toBe(403);
    expect(r.text).toContain('Unknown account');
    state = await start();
    handler = () => json({ access_token: 'g-at', expires_in: 3600 });
    r = await request(app).get(`/auth/google/callback?state=${state}&code=abc`);
    expect([403, 502]).toContain(r.status);
    expect(r.headers['set-cookie']).toBeUndefined();
  });

  it('reports a Google error without leaking details', async () => {
    const state = await start();
    handler = () => json({ error: 'invalid_grant' }, 400);
    const r = await request(app).get(`/auth/google/callback?state=${state}&code=abc`);
    expect(r.status).toBe(502);
  });

  it('never redirects off-site after sign-in', async () => {
    const r = await request(app).get('/auth/google/start?next=//evil.example/x');
    const state = new URL(r.headers.location!).searchParams.get('state')!;
    handler = () =>
      json({
        access_token: 'g-at',
        expires_in: 3600,
        id_token: idToken({ email: 'approver@example.com', email_verified: true }),
      });
    const cb = await request(app).get(`/auth/google/callback?state=${state}&code=abc`);
    expect(cb.headers.location).toBe('/');
  });
});

describe('approval pages', () => {
  let n = 0;
  async function pendingPost(): Promise<{ postId: string; url: string }> {
    n += 1;
    const r = await createPost(deps, claude, {
      brand: 'webbrand',
      caption: `Needs approval ${n} ${Math.random()}`,
      media_ids: [],
      per_platform: {},
      targets: ['mock'],
      when: { type: 'at', local: `2027-01-${String(n + 1).padStart(2, '0')}T10:00` },
    });
    expect(r.status).toBe('pending_approval');
    return { postId: String(r.post_id), url: String(r.approval_url) };
  }

  it('requires sign-in, then approves a post exactly once', async () => {
    const { postId, url } = await pendingPost();
    const p = pathOf(url);
    const anon = await request(app).get(p);
    expect(anon.status).toBe(302);
    expect(anon.headers.location).toMatch(/^\/auth\/google\/start/);

    const page = await request(app).get(p).set('Cookie', COOKIE);
    expect(page.status).toBe(200);
    expect(page.text).toContain('Approve post for Web Brand');
    expect(page.text).toContain('mock · mock account');
    expect(page.headers['content-security-policy']).toBeTruthy();

    const bad = await request(app)
      .post(p)
      .set('Cookie', COOKIE)
      .type('form')
      .send({ csrf: 'x', decision: 'approve' });
    expect(bad.status).toBe(403);

    const ok = await request(app)
      .post(p)
      .set('Cookie', COOKIE)
      .type('form')
      .send({ csrf: csrfOf(page.text), decision: 'approve', note: 'ok' });
    expect(ok.status).toBe(200);
    expect(ok.text).toContain('Approved');
    const post = await getPost(deps, claude, postId);
    expect(post.status).toBe('scheduled');

    const again = await request(app)
      .post(p)
      .set('Cookie', COOKIE)
      .type('form')
      .send({ csrf: csrfOf(page.text), decision: 'reject' });
    expect(again.text).toContain('already decided');
    expect((await request(app).get(p).set('Cookie', COOKIE)).status).toBe(410);
  });

  it('rejects a post', async () => {
    const { postId, url } = await pendingPost();
    const p = pathOf(url);
    const page = await request(app).get(p).set('Cookie', COOKIE);
    await request(app)
      .post(p)
      .set('Cookie', COOKIE)
      .type('form')
      .send({ csrf: csrfOf(page.text), decision: 'reject' });
    expect((await getPost(deps, claude, postId)).status).toBe('rejected');
  });

  it('applies an approved policy change, and supersedes a stale one', async () => {
    const r1 = await setPolicy(deps, claude, brandId, { autonomy: 'full_auto' });
    const p1 = pathOf(String(r1.approval_url));
    const page = await request(app).get(p1).set('Cookie', COOKIE);
    expect(page.status).toBe(200);
    expect(page.text).toContain('full_auto');
    await request(app)
      .post(p1)
      .set('Cookie', COOKIE)
      .type('form')
      .send({ csrf: csrfOf(page.text), decision: 'approve' });
    const brand = await deps.owner.query('SELECT policy FROM brands WHERE id = $1', [brandId]);
    expect(policyOf(brand.rows[0]).autonomy).toBe('full_auto');

    // Tighten (applies at once), request a loosening, then change the policy before approval.
    await setPolicy(deps, claude, brandId, { autonomy: 'approve_first' });
    const r2 = await setPolicy(deps, claude, brandId, { autonomy: 'full_auto' });
    const p2 = pathOf(String(r2.approval_url));
    const page2 = await request(app).get(p2).set('Cookie', COOKIE);
    await setPolicy(deps, claude, brandId, { autonomy: 'drafts_only' });
    const res = await request(app)
      .post(p2)
      .set('Cookie', COOKIE)
      .type('form')
      .send({ csrf: csrfOf(page2.text), decision: 'approve' });
    expect(res.text).toMatch(/policy changed|already decided/);
    const after = await deps.owner.query('SELECT policy FROM brands WHERE id = $1', [brandId]);
    expect(policyOf(after.rows[0]).autonomy).toBe('drafts_only');
    await setPolicy(deps, claude, brandId, { autonomy: 'approve_first' });
  });

  it('404s unknown approval tokens', async () => {
    expect(
      (await request(app).get('/approve/apv_aaaaaaaaaaaaaaaaaaaaaaaa').set('Cookie', COOKIE))
        .status,
    ).toBe(404);
    expect(
      (await request(app).post('/approve/apv_aaaaaaaaaaaaaaaaaaaaaaaa').set('Cookie', COOKIE))
        .status,
    ).toBe(403);
  });
});

describe('connect flows', () => {
  async function link(platform: string): Promise<string> {
    const r = await createConnectLink(deps, claude, 'webbrand', platform);
    return pathOf(String(r.url));
  }

  it('connects Facebook Pages and their Instagram accounts, single use', async () => {
    const p = await link('instagram');
    const r = await request(app).get(p);
    expect(r.status).toBe(302);
    const dialog = new URL(r.headers.location!);
    expect(dialog.host).toBe('www.facebook.com');
    expect(dialog.searchParams.get('redirect_uri')).toBe(
      `${deps.cfg.PUBLIC_BASE_URL}/connect/meta/callback`,
    );
    const state = dialog.searchParams.get('state')!;

    handler = (url, init) => {
      if (url.pathname.endsWith('/oauth/access_token')) {
        // The documented GET form (manual-flow / get-long-lived guides).
        expect(init?.method).toBe('GET');
        expect(url.searchParams.get('client_secret')).toBe(deps.cfg.META_APP_SECRET);
        const exchange = url.searchParams.get('grant_type') === 'fb_exchange_token';
        if (exchange) expect(url.searchParams.get('fb_exchange_token')).toBe('short-user');
        else expect(url.searchParams.get('code')).toBe('c1');
        return json({ access_token: exchange ? 'long-user' : 'short-user' });
      }
      if (url.pathname.endsWith('/me/accounts')) {
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer long-user');
        return json({
          data: [
            {
              id: 'P1',
              name: 'Growistan Page',
              access_token: 'page-tok-1',
              instagram_business_account: { id: 'IG9', username: 'growistan' },
            },
            { id: 'P2', name: 'Other Page', access_token: 'page-tok-2' },
          ],
        });
      }
      throw new Error(`unexpected ${url}`);
    };
    const cb = await request(app).get(`/connect/meta/callback?state=${state}&code=c1`);
    expect(cb.status).toBe(200);
    expect(cb.text).toContain('Growistan Page');
    expect(cb.text).not.toContain('page-tok-1'); // tokens never reach the browser
    const sel = /name="state" value="([^"]+)"/.exec(cb.text)![1]!;
    const done = await request(app)
      .post('/connect/meta/select')
      .type('form')
      .send(`state=${encodeURIComponent(sel)}&page=0`);
    expect(done.status).toBe(200);
    expect(done.text).toContain('Instagram: @growistan');

    const accounts = (await listAccountsView(deps, claude, 'webbrand')) as {
      accounts: Array<{ platform: string; name: string }>;
    };
    const names = accounts.accounts.map((a) => `${a.platform}:${a.name}`);
    expect(names).toContain('facebook:Growistan Page');
    expect(names).toContain('instagram:@growistan');
    expect(names).not.toContain('facebook:Other Page');
    const stored = await deps.owner.query(
      "SELECT token_ciphertext FROM accounts WHERE remote_id = 'P1'",
    );
    expect(stored.rows[0].token_ciphertext).not.toContain('page-tok-1');

    expect((await request(app).get(p)).status).toBe(410);
  });

  it('handles a cancelled Facebook dialog', async () => {
    const p = await link('facebook');
    const state = new URL((await request(app).get(p)).headers.location!).searchParams.get('state')!;
    const r = await request(app).get(`/connect/meta/callback?state=${state}&error=access_denied`);
    expect(r.status).toBe(400);
    expect(r.text).toContain('access_denied');
  });

  it('connects a LinkedIn member', async () => {
    const p = await link('linkedin');
    const state = new URL((await request(app).get(p)).headers.location!).searchParams.get('state')!;
    handler = (url) => {
      if (url.pathname === '/oauth/v2/accessToken')
        return json({ access_token: 'li-tok', expires_in: 5_184_000 });
      if (url.pathname === '/v2/userinfo') return json({ sub: 'abc123', name: 'Hanzala' });
      throw new Error(`unexpected ${url}`);
    };
    const r = await request(app).get(`/connect/linkedin/callback?state=${state}&code=x`);
    expect(r.status).toBe(200);
    const row = await deps.owner.query(
      "SELECT remote_id, token_expires_at FROM accounts WHERE platform = 'linkedin'",
    );
    expect(row.rows[0].remote_id).toBe('urn:li:person:abc123');
    expect(row.rows[0].token_expires_at).toBeTruthy();
  });

  it('reports a LinkedIn app without OpenID Connect', async () => {
    const p = await link('linkedin');
    const state = new URL((await request(app).get(p)).headers.location!).searchParams.get('state')!;
    handler = (url) =>
      url.pathname === '/oauth/v2/accessToken' ? json({ access_token: 'li-tok' }) : json({}, 403);
    const r = await request(app).get(`/connect/linkedin/callback?state=${state}&code=x`);
    expect(r.status).toBe(502);
    expect(r.text).toContain('OpenID Connect');
  });

  it('connects Google Drive read-only with offline access', async () => {
    const p = await link('google_drive');
    const auth = new URL((await request(app).get(p)).headers.location!);
    expect(auth.searchParams.get('access_type')).toBe('offline');
    expect(auth.searchParams.get('scope')).toContain('drive.readonly');
    const state = auth.searchParams.get('state')!;
    handler = () =>
      json({
        access_token: 'd-at',
        refresh_token: 'd-rt',
        expires_in: 3600,
        scope: 'openid email https://www.googleapis.com/auth/drive.readonly',
        id_token: idToken({ email: 'owner@example.com', email_verified: true }),
      });
    const r = await request(app).get(`/connect/google/callback?state=${state}&code=x`);
    expect(r.status).toBe(200);
    expect(r.text).toContain('owner@example.com');
  });

  it('refuses Drive without a refresh token or without the Drive scope', async () => {
    for (const body of [
      {
        access_token: 'a',
        expires_in: 3600,
        scope: 'drive.readonly',
        id_token: idToken({ email: 'o@example.com' }),
      },
      {
        access_token: 'a',
        refresh_token: 'r',
        expires_in: 3600,
        scope: 'openid email',
        id_token: idToken({ email: 'o@example.com' }),
      },
    ]) {
      const p = await link('google_drive');
      const state = new URL((await request(app).get(p)).headers.location!).searchParams.get(
        'state',
      )!;
      handler = () => json(body);
      expect(
        (await request(app).get(`/connect/google/callback?state=${state}&code=x`)).status,
      ).toBe(400);
    }
  });

  it('rejects malformed and unknown connect links', async () => {
    expect((await request(app).get('/connect/nope')).status).toBe(404);
    expect((await request(app).get('/connect/cl_aaaaaaaaaaaaaaaaaaaaaaaaaaaa')).status).toBe(410);
    expect((await request(app).get('/connect/linkedin/callback?state=st_x&code=y')).status).toBe(
      400,
    );
    expect(
      (await request(app).post('/connect/meta/select').type('form').send({ state: 'st_x' })).status,
    ).toBe(400);
  });
});

describe('misc pages', () => {
  it('serves the home page, 404s, and the mock post page', async () => {
    expect((await request(app).get('/')).status).toBe(200);
    expect((await request(app).get('/nope')).status).toBe(404);
    expect((await request(app).get('/mock/abc')).text).toContain('Mock post abc');
    const r = await request(app).get('/health');
    expect(r.headers['x-request-id']).toBeTruthy();
  });
});

describe('Google sign-in not configured', () => {
  it('fails closed with a 500 and no redirect', async () => {
    const d = await makeDeps({ env: { GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '' } });
    try {
      const r = await request(createApp(d).app).get('/auth/google/start');
      expect(r.status).toBe(500);
      expect(r.headers.location).toBeUndefined();
      expect(r.text).not.toMatch(/GOOGLE_CLIENT/);
    } finally {
      await d.close();
    }
  });
});
