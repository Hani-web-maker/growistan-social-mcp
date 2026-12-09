/**
 * The generic OAuth connect flow and token upkeep for the Milestone C platforms, on a real
 * database: account picker, PKCE, single-use links, shared grants refreshed once under a row
 * lock, reconnect marking, and the daily renewal. Platform APIs are fixtures.
 */
import { createHash } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import type { AccountRow } from '../../src/db/repo.js';
import { withScope } from '../../src/db/scope.js';
import { createApp } from '../../src/http/app.js';
import {
  accessToken,
  createConnectLink,
  renewIfAging,
  RENEW_BEFORE_DAYS,
} from '../../src/services/accounts.js';
import { upsertBrand } from '../../src/services/brands.js';
import { checkAccounts } from '../../src/worker/maintenance.js';
import { claude, makeDeps, type TestDeps } from '../helpers.js';

type Handler = (url: URL, init?: RequestInit) => Response | Promise<Response>;
let handler: Handler = () => {
  throw new Error('no handler');
};
const calls: Array<{ url: URL; init?: RequestInit; form: URLSearchParams }> = [];
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

let deps: TestDeps;
let app: Express;
let brandId: string;

beforeAll(async () => {
  deps = await makeDeps({
    env: {
      PINTEREST_APP_ID: 'pin-id',
      PINTEREST_APP_SECRET: 'pin-secret',
      X_CLIENT_ID: 'x-id',
      X_CLIENT_SECRET: 'x-secret',
      X_ENABLED: 'true',
      TIKTOK_CLIENT_KEY: 'tt-key',
      TIKTOK_CLIENT_SECRET: 'tt-secret',
      TIKTOK_AUDIT: 'development',
      PINTEREST_ACCESS: 'development',
      GBP_API_ACCESS: 'development',
    },
    fetchFn: async (input, init) => {
      const url = new URL(String(input));
      const form = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams();
      calls.push({ url, init, form });
      return handler(url, init);
    },
  });
  deps.clock.now = new Date();
  app = createApp(deps).app;
  const r = await upsertBrand(deps, claude, {
    slug: 'oauthbrand',
    name: 'OAuth Brand',
    timezone: 'Asia/Karachi',
  });
  brandId = (r.brand as { brand_id: string }).brand_id;
});
afterAll(async () => deps.close());
beforeEach(() => {
  calls.length = 0;
});

const pathOf = (u: string) => {
  const x = new URL(u);
  return x.pathname + x.search;
};

async function begin(platform: string): Promise<{ link: string; auth: URL }> {
  const r = await createConnectLink(deps, claude, 'oauthbrand', platform);
  const link = pathOf(String(r.url));
  const res = await request(app).get(link);
  expect(res.status).toBe(302);
  return { link, auth: new URL(res.headers.location!) };
}

/** Run as the worker does: inside one brand's database scope. */
const asWorker = <T>(fn: () => Promise<T>) => withScope({ user: 'system:worker', brandId }, fn);

async function rows(platform: string): Promise<AccountRow[]> {
  return (
    await deps.owner.query<AccountRow>(
      'SELECT * FROM accounts WHERE brand_id = $1 AND platform = $2 ORDER BY remote_id',
      [brandId, platform],
    )
  ).rows;
}

function pinterestApi(boards: Array<{ id: string; name: string }>): Handler {
  return (url) => {
    if (url.pathname === '/v5/oauth/token')
      return json({
        access_token: 'pina_first',
        refresh_token: 'pinr_first',
        expires_in: 2_592_000,
        refresh_token_expires_in: 5_184_000,
        scope: 'boards:read,pins:read,pins:write,user_accounts:read',
      });
    if (url.pathname === '/v5/user_account') return json({ username: 'bakery' });
    if (url.pathname === '/v5/boards') return json({ items: boards });
    throw new Error(`unexpected ${url}`);
  };
}

describe('connect through a provider', () => {
  it('lists the boards to pick from, stores only the chosen ones under one grant, single use', async () => {
    const { link, auth } = await begin('pinterest');
    expect(auth.origin).toBe('https://www.pinterest.com');
    expect(auth.searchParams.get('redirect_uri')).toBe(
      `${deps.cfg.PUBLIC_BASE_URL}/connect/oauth/pinterest/callback`,
    );
    handler = pinterestApi([
      { id: 'B1', name: 'Cakes' },
      { id: 'B2', name: 'Bread' },
      { id: 'B3', name: 'Coffee' },
    ]);
    const state = auth.searchParams.get('state')!;
    const pick = await request(app).get(`/connect/oauth/pinterest/callback?state=${state}&code=c1`);
    expect(pick.status).toBe(200);
    expect(pick.text).toContain('Board: Cakes');
    expect(pick.text).toContain('Board: Coffee');
    expect(pick.text).not.toContain('pina_first'); // tokens never reach the browser
    expect(pick.text).not.toContain('pinr_first');
    // The state cannot be replayed on the callback.
    expect(
      (await request(app).get(`/connect/oauth/pinterest/callback?state=${state}&code=c1`)).status,
    ).toBe(400);

    const sel = /name="state" value="([^"]+)"/.exec(pick.text)![1]!;
    const done = await request(app)
      .post('/connect/oauth/select')
      .type('form')
      .send(`state=${encodeURIComponent(sel)}&pick=0&pick=2&pick=9`);
    expect(done.status).toBe(200);
    expect(done.text).toContain('Pinterest connected');

    const stored = await rows('pinterest');
    expect(stored.map((r) => r.remote_id)).toEqual(['B1', 'B3']);
    const grants = new Set(stored.map((r) => r.meta.grant));
    expect(grants.size).toBe(1);
    expect([...grants][0]).toMatch(/^[0-9a-f-]{36}$/);
    for (const r of stored) {
      expect(r.token_ciphertext).not.toContain('pina_first');
      expect(r.refresh_ciphertext).not.toContain('pinr_first');
      expect(r.refresh_expires_at).toBeTruthy();
      expect(r.token_expires_at).toBeTruthy();
    }
    // Picker state is single use, and so is the link.
    expect(
      (
        await request(app)
          .post('/connect/oauth/select')
          .type('form')
          .send(`state=${encodeURIComponent(sel)}&pick=1`)
      ).status,
    ).toBe(400);
    expect((await request(app).get(link)).status).toBe(410);
    const audit = await deps.owner.query(
      "SELECT detail FROM audit_log WHERE brand_id = $1 AND action = 'account.connect' AND target = 'pinterest'",
      [brandId],
    );
    expect(audit.rows[0].detail.connected).toEqual([
      'Pinterest: bakery / Cakes',
      'Pinterest: bakery / Coffee',
    ]);
  });

  it('refuses an empty selection', async () => {
    const { auth } = await begin('pinterest');
    handler = pinterestApi([
      { id: 'B7', name: 'A' },
      { id: 'B8', name: 'B' },
    ]);
    const pick = await request(app).get(
      `/connect/oauth/pinterest/callback?state=${auth.searchParams.get('state')}&code=c`,
    );
    const sel = /name="state" value="([^"]+)"/.exec(pick.text)![1]!;
    const r = await request(app)
      .post('/connect/oauth/select')
      .type('form')
      .send(`state=${encodeURIComponent(sel)}`);
    expect(r.status).toBe(400);
    expect(r.text).toContain('Nothing was selected');
  });

  it('uses PKCE for X: the verifier sent at exchange matches the challenge', async () => {
    const { auth } = await begin('x');
    expect(auth.searchParams.get('code_challenge_method')).toBe('S256');
    const challenge = auth.searchParams.get('code_challenge')!;
    handler = (url) => {
      if (url.pathname === '/2/oauth2/token')
        return json({ access_token: 'x-access', refresh_token: 'x-refresh', expires_in: 7200 });
      if (url.pathname === '/2/users/me') return json({ data: { id: '42', username: 'bakery' } });
      throw new Error(`unexpected ${url}`);
    };
    const r = await request(app).get(
      `/connect/oauth/x/callback?state=${auth.searchParams.get('state')}&code=xc`,
    );
    expect(r.status).toBe(200); // one account: connected without a picker
    expect(r.text).toContain('X: @bakery');
    const verifier = calls
      .find((c) => c.url.pathname === '/2/oauth2/token')!
      .form.get('code_verifier')!;
    expect(createHash('sha256').update(verifier).digest('base64url')).toBe(challenge);
    expect((await rows('x'))[0]).toMatchObject({ remote_id: '42', username: 'bakery' });
  });

  it('explains a cancelled sign-in, a login with no account, and a state for another platform', async () => {
    const t = await begin('tiktok');
    expect(t.auth.searchParams.has('code_challenge')).toBe(false); // TikTok web flow: no PKCE
    const denied = await request(app).get(
      `/connect/oauth/tiktok/callback?state=${t.auth.searchParams.get('state')}&error=access_denied&error_description=User%20cancelled`,
    );
    expect(denied.status).toBe(400);
    expect(denied.text).toContain('User cancelled');

    const g = await begin('gbp');
    handler = (url) => {
      if (url.hostname === 'oauth2.googleapis.com')
        return json({
          access_token: 'g-a',
          refresh_token: 'g-r',
          expires_in: 3600,
          scope: 'https://www.googleapis.com/auth/business.manage',
        });
      if (url.pathname === '/v1/accounts') return json({ accounts: [] });
      throw new Error(`unexpected ${url}`);
    };
    const none = await request(app).get(
      `/connect/oauth/gbp/callback?state=${g.auth.searchParams.get('state')}&code=c`,
    );
    expect(none.status).toBe(400);
    expect(none.text).toContain('owns or manages the Business Profile');

    const p = await begin('pinterest');
    const wrong = await request(app).get(
      `/connect/oauth/x/callback?state=${p.auth.searchParams.get('state')}&code=c`,
    );
    expect(wrong.status).toBe(400);
    expect((await request(app).get('/connect/oauth/myspace/callback?state=st_x')).status).toBe(400);
  });

  it('shows the platform error without secrets when the code exchange fails', async () => {
    const { auth } = await begin('tiktok');
    handler = () =>
      json({ error: 'invalid_grant', error_description: 'Authorization code expired' }, 400);
    const r = await request(app).get(
      `/connect/oauth/tiktok/callback?state=${auth.searchParams.get('state')}&code=c`,
    );
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.text).toContain('Authorization code expired');
    expect(r.text).not.toContain('tt-secret');
  });
});

describe('token upkeep for a shared grant', () => {
  async function due(ids: string[], expiresInMs: number, refreshInDays = 50) {
    await deps.owner.query(
      'UPDATE accounts SET token_expires_at = $2, refresh_expires_at = $3, status = $4 WHERE id = ANY($1::uuid[])',
      [
        ids,
        new Date(deps.clock.now.getTime() + expiresInMs),
        new Date(deps.clock.now.getTime() + refreshInDays * 86_400_000),
        'active',
      ],
    );
  }

  it('refreshes once for all boards of the grant, even when two workers ask at once', async () => {
    const boards = await rows('pinterest');
    const grant = boards.find((b) => b.remote_id === 'B1')!.meta.grant;
    const group = boards.filter((b) => b.meta.grant === grant);
    expect(group).toHaveLength(2);
    await due(
      group.map((b) => b.id),
      60_000,
    );
    let refreshes = 0;
    handler = async (url) => {
      expect(url.pathname).toBe('/v5/oauth/token');
      refreshes += 1;
      await new Promise((r) => setTimeout(r, 50));
      return json({
        access_token: 'pina_second',
        refresh_token: 'pinr_second',
        expires_in: 2_592_000,
        refresh_token_expires_in: 5_184_000,
      });
    };
    const fresh = await rows('pinterest');
    const [a, b] = fresh.filter((r) => r.meta.grant === grant);
    const tokens = await Promise.all([
      asWorker(() => accessToken(deps.worker, a!)),
      asWorker(() => accessToken(deps.worker, b!)),
    ]);
    expect(tokens).toEqual(['pina_second', 'pina_second']);
    expect(refreshes).toBe(1);
    expect(calls[0]!.form.get('refresh_token')).toBe('pinr_first');
    expect(calls[0]!.form.get('continuous_refresh')).toBe('true');
    // Both rows now carry the rotated refresh token (sealed per row).
    for (const r of (await rows('pinterest')).filter((x) => x.meta.grant === grant)) {
      expect(r.token_expires_at!.getTime()).toBeGreaterThan(deps.clock.now.getTime() + 86_400_000);
      expect(r.refresh_ciphertext).not.toContain('pinr_second');
    }
    calls.length = 0;
    handler = () => json({ access_token: 'pina_third', expires_in: 2_592_000 });
    await due([a!.id], 30_000);
    const latest = (await rows('pinterest')).find((r) => r.id === a!.id)!;
    await asWorker(() => accessToken(deps.worker, latest));
    expect(calls[0]!.form.get('refresh_token')).toBe('pinr_second');
  });

  it('marks the whole grant for reconnect when the platform refuses the refresh', async () => {
    const group = (await rows('pinterest')).filter((r) => ['B1', 'B3'].includes(r.remote_id));
    await due(
      group.map((r) => r.id),
      0,
    );
    handler = () => json({ code: 1, message: 'invalid_grant' }, 400);
    const expired = (await rows('pinterest')).find((r) => r.remote_id === 'B1')!;
    const e = await asWorker(() => accessToken(deps.worker, expired)).then(
      () => undefined,
      (x: unknown) => x as Error,
    );
    expect(e?.message).toMatch(/Pinterest access ended/);
    const after = (await rows('pinterest')).filter((r) => ['B1', 'B3'].includes(r.remote_id));
    expect(after.map((r) => r.status)).toEqual(['needs_reconnect', 'needs_reconnect']);
    // A transient failure leaves the accounts alone.
    await due(
      group.map((r) => r.id),
      0,
    );
    handler = () => json({ message: 'down' }, 503);
    const again = (await rows('pinterest')).find((r) => r.remote_id === 'B1')!;
    const transient = await asWorker(() => accessToken(deps.worker, again)).then(
      () => undefined,
      (x: unknown) => x as Error,
    );
    expect(transient?.message).toMatch(/503|down/);
    expect((await rows('pinterest')).find((r) => r.remote_id === 'B1')!.status).toBe('active');
  });

  it('renews a quiet account before its refresh token lapses, and leaves a fresh one alone', async () => {
    const [x] = await rows('x');
    await due([x!.id], 3_600_000, 60);
    handler = () => {
      throw new Error('no refresh expected');
    };
    const quiet = (await rows('x'))[0]!;
    expect(await asWorker(() => renewIfAging(deps.worker, quiet))).toBe(false);
    await due([x!.id], 3_600_000, RENEW_BEFORE_DAYS - 1);
    handler = () =>
      json({ access_token: 'x-access-2', refresh_token: 'x-refresh-2', expires_in: 7200 });
    const aging = (await rows('x'))[0]!;
    expect(await asWorker(() => renewIfAging(deps.worker, aging))).toBe(true);
    expect(calls.at(-1)!.form.get('grant_type')).toBe('refresh_token');
  });

  it('daily maintenance renews instead of declaring a 2-hour token expired', async () => {
    const [x] = await rows('x');
    await deps.owner.query(
      'UPDATE accounts SET token_expires_at = $2, refresh_expires_at = NULL, last_checked_at = NULL WHERE id = $1',
      [x!.id, new Date(deps.clock.now.getTime() - 60_000)],
    );
    await deps.owner.query(
      "UPDATE accounts SET last_checked_at = now() WHERE brand_id = $1 AND platform <> 'x'",
      [brandId],
    );
    const alerts: string[] = [];
    handler = (url) => {
      if (url.pathname === '/2/oauth2/token')
        return json({ access_token: 'x-access-3', refresh_token: 'x-refresh-3', expires_in: 7200 });
      if (url.pathname === '/2/users/me') return json({ data: { id: '42' } });
      throw new Error(`unexpected ${url}`);
    };
    await checkAccounts(deps.worker, async (subject) => {
      alerts.push(subject);
    });
    const after = (await rows('x'))[0]!;
    expect(after.status).toBe('active');
    expect(after.token_expires_at!.getTime()).toBeGreaterThan(deps.clock.now.getTime());
    expect(alerts).toEqual([]);
    const renewed = await deps.owner.query(
      "SELECT count(*)::int AS n FROM audit_log WHERE action = 'account.token_renewed' AND target = $1",
      [x!.id],
    );
    expect(renewed.rows[0].n).toBe(1);
  });
});
