import { createHash, randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import { createServer } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../../src/http/app.js';
import { sha256Hex } from '../../src/lib/crypto.js';
import { Publisher } from '../../src/worker/publisher.js';
import { jpeg, makeDeps, seedAccount, type TestDeps } from '../helpers.js';

let deps: TestDeps;
let server: Server;
let base: string;
const REDIRECT = 'http://localhost:8765/callback';
const SESSION = 'test-session-cookie-value';

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
}

beforeAll(async () => {
  const port = await freePort();
  deps = await makeDeps({ env: { PUBLIC_BASE_URL: `http://localhost:${port}` } });
  // The SDK checks token expiry against the real clock.
  deps.clock.now = new Date();
  base = `http://localhost:${port}`;
  const { app } = createApp(deps);
  await new Promise<void>((resolve) => {
    server = app.listen(port, () => resolve());
  });
  await deps.owner.query(
    'INSERT INTO web_sessions (id_hash, email, expires_at) VALUES ($1, $2, $3)',
    [sha256Hex(SESSION), 'approver@example.com', new Date(Date.now() + 3_600_000)],
  );
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  await deps.close();
});

const form = (o: Record<string, string>) => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(o).toString(),
  redirect: 'manual' as const,
});

async function register(): Promise<string> {
  const r = await fetch(`${base}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Claude',
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  });
  expect(r.status).toBe(201);
  return ((await r.json()) as { client_id: string }).client_id;
}

/** Full browser leg: /authorize → consent (signed in) → code → /token. */
async function authorize(clientId: string, cookie = SESSION) {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'xyz',
    scope: 'social',
    resource: `${base}/mcp`,
  });
  const a = await fetch(`${base}/authorize?${q}`, { redirect: 'manual' });
  expect(a.status).toBe(302);
  const consentPath = a.headers.get('location')!;
  expect(consentPath).toMatch(/^\/oauth\/consent\?req=/);
  const c = await fetch(`${base}${consentPath}`, {
    headers: { cookie: `gsm_sess=${cookie}` },
    redirect: 'manual',
  });
  expect(c.status).toBe(200);
  const html = await c.text();
  expect(html).toContain('localhost:8765'); // shows where the code goes
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;
  const reqId = new URL(consentPath, base).searchParams.get('req')!;
  const p = await fetch(`${base}/oauth/consent`, {
    ...form({ req: reqId, csrf, decision: 'allow' }),
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `gsm_sess=${cookie}` },
  });
  expect(p.status).toBe(302);
  const cb = new URL(p.headers.get('location')!);
  expect(cb.origin + cb.pathname).toBe(REDIRECT);
  expect(cb.searchParams.get('state')).toBe('xyz');
  const code = cb.searchParams.get('code')!;
  const t = await fetch(
    `${base}/token`,
    form({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: REDIRECT,
      resource: `${base}/mcp`,
    }),
  );
  const body = (await t.json()) as Record<string, unknown>;
  expect(t.status, JSON.stringify(body)).toBe(200);
  return {
    code,
    verifier,
    tokens: body as { access_token: string; refresh_token: string; expires_in: number },
  };
}

async function mcpStatus(token: string): Promise<number> {
  const r = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  return r.status;
}

describe('discovery', () => {
  it('returns 401 with resource_metadata on an unauthenticated /mcp call', async () => {
    const r = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toContain(
      `resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  it('publishes protected-resource and authorization-server metadata', async () => {
    const pr = (await (
      await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)
    ).json()) as Record<string, unknown>;
    expect(pr.resource).toBe(`${base}/mcp`);
    expect(pr.authorization_servers).toEqual([`${base}/`]);
    const as = (await (
      await fetch(`${base}/.well-known/oauth-authorization-server`)
    ).json()) as Record<string, unknown>;
    expect(as.code_challenge_methods_supported).toEqual(['S256']);
    expect(as.registration_endpoint).toBe(`${base}/register`);
    expect(as.scopes_supported).toEqual(['social']);
  });

  it('serves /health', async () => {
    const r = await fetch(`${base}/health`);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, checks: { db: true, storage: true } });
  });
});

describe('OAuth 2.1', () => {
  it('refuses to register a redirect URI that is not allow-listed', async () => {
    const r = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Evil',
        redirect_uris: ['https://evil.example/cb'],
        token_endpoint_auth_method: 'none',
      }),
    });
    expect(r.status).toBe(400);
    expect(await r.text()).toContain('redirect_uri not allowed');
  });

  it('sends an unsigned-in user to Google sign-in from the consent page', async () => {
    const clientId = await register();
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: 'a'.repeat(43),
      code_challenge_method: 'S256',
    });
    const a = await fetch(`${base}/authorize?${q}`, { redirect: 'manual' });
    const c = await fetch(`${base}${a.headers.get('location')}`, { redirect: 'manual' });
    expect(c.status).toBe(302);
    expect(c.headers.get('location')).toMatch(/^\/auth\/google\/start\?next=/);
  });

  it('shows an expired page for an unknown request, and refuses a consent posted twice', async () => {
    const gone = await fetch(`${base}/oauth/consent?req=req_unknown`, {
      headers: { cookie: `gsm_sess=${SESSION}` },
    });
    expect(gone.status).toBe(400);
    expect(await gone.text()).toContain('expired');
    const clientId = await register();
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: 'a'.repeat(43),
      code_challenge_method: 'S256',
      state: 'st1',
    });
    const a = await fetch(`${base}/authorize?${q}`, { redirect: 'manual' });
    const consentPath = a.headers.get('location')!;
    const html = await (
      await fetch(`${base}${consentPath}`, { headers: { cookie: `gsm_sess=${SESSION}` } })
    ).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;
    const reqId = new URL(consentPath, base).searchParams.get('req')!;
    const post = () =>
      fetch(`${base}/oauth/consent`, {
        ...form({ req: reqId, csrf, decision: 'deny' }),
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie: `gsm_sess=${SESSION}`,
        },
      });
    // Deny: back to the client with access_denied and its state, no code.
    const denied = await post();
    expect(denied.status).toBe(302);
    const back = new URL(denied.headers.get('location')!);
    expect(back.searchParams.get('error')).toBe('access_denied');
    expect(back.searchParams.get('state')).toBe('st1');
    expect(back.searchParams.has('code')).toBe(false);
    // The request was consumed: a second post is refused.
    const twice = await post();
    expect(twice.status).toBe(400);
  });

  it('a denied request without a client state returns only the error', async () => {
    const clientId = await register();
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: 'a'.repeat(43),
      code_challenge_method: 'S256',
    });
    const a = await fetch(`${base}/authorize?${q}`, { redirect: 'manual' });
    const consentPath = a.headers.get('location')!;
    const html = await (
      await fetch(`${base}${consentPath}`, { headers: { cookie: `gsm_sess=${SESSION}` } })
    ).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;
    const r = await fetch(`${base}/oauth/consent`, {
      ...form({ req: new URL(consentPath, base).searchParams.get('req')!, csrf }),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: `gsm_sess=${SESSION}`,
      },
    });
    const back = new URL(r.headers.get('location')!);
    expect(back.searchParams.get('error')).toBe('access_denied');
    expect(back.searchParams.has('state')).toBe(false);
    // A post with no body at all is refused before anything is read.
    const empty = await fetch(`${base}/oauth/consent`, {
      method: 'POST',
      headers: { cookie: `gsm_sess=${SESSION}` },
      redirect: 'manual',
    });
    expect(empty.status).toBe(403);
  });

  it('rejects consent with a wrong CSRF token', async () => {
    const clientId = await register();
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: 'a'.repeat(43),
      code_challenge_method: 'S256',
    });
    const a = await fetch(`${base}/authorize?${q}`, { redirect: 'manual' });
    const reqId = new URL(a.headers.get('location')!, base).searchParams.get('req')!;
    const p = await fetch(`${base}/oauth/consent`, {
      ...form({ req: reqId, csrf: 'bad', decision: 'allow' }),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: `gsm_sess=${SESSION}`,
      },
    });
    expect(p.status).toBe(403);
  });

  it('rejects a token request with the wrong PKCE verifier', async () => {
    const clientId = await register();
    const { tokens } = await authorize(clientId);
    expect(tokens.expires_in).toBe(3600);
    expect(await mcpStatus(tokens.access_token)).toBe(200);
    // Separate flow with a tampered verifier.
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    const a = await fetch(`${base}/authorize?${q}`, { redirect: 'manual' });
    const consentPath = a.headers.get('location')!;
    const html = await (
      await fetch(`${base}${consentPath}`, { headers: { cookie: `gsm_sess=${SESSION}` } })
    ).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;
    const p = await fetch(`${base}/oauth/consent`, {
      ...form({
        req: new URL(consentPath, base).searchParams.get('req')!,
        csrf,
        decision: 'allow',
      }),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: `gsm_sess=${SESSION}`,
      },
    });
    const code = new URL(p.headers.get('location')!).searchParams.get('code')!;
    const t = await fetch(
      `${base}/token`,
      form({
        grant_type: 'authorization_code',
        code,
        code_verifier: 'x'.repeat(43),
        client_id: clientId,
        redirect_uri: REDIRECT,
      }),
    );
    expect(t.status).toBe(400);
    expect(await t.json()).toMatchObject({ error: 'invalid_grant' });
  });

  it('revokes the whole token family when an authorization code is replayed', async () => {
    const clientId = await register();
    const { code, verifier, tokens } = await authorize(clientId);
    const again = await fetch(
      `${base}/token`,
      form({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        client_id: clientId,
        redirect_uri: REDIRECT,
      }),
    );
    expect(again.status).toBe(400);
    expect(await mcpStatus(tokens.access_token)).toBe(401);
  });

  it('rotates refresh tokens, tolerates a parallel retry, and revokes on late reuse', async () => {
    const clientId = await register();
    const { tokens } = await authorize(clientId);
    const r1 = await fetch(
      `${base}/token`,
      form({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: clientId,
      }),
    );
    const n1 = (await r1.json()) as { access_token: string; refresh_token: string };
    expect(r1.status).toBe(200);
    expect(n1.refresh_token).not.toBe(tokens.refresh_token);
    // Parallel refresh inside the grace window gets the same replacement pair.
    const r2 = await fetch(
      `${base}/token`,
      form({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: clientId,
      }),
    );
    expect(((await r2.json()) as { refresh_token: string }).refresh_token).toBe(n1.refresh_token);
    expect(await mcpStatus(n1.access_token)).toBe(200);
    // After the grace window, reusing the old token is theft: the family dies.
    deps.clock.now = new Date(Date.now() + 5 * 60_000);
    const r3 = await fetch(
      `${base}/token`,
      form({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: clientId,
      }),
    );
    expect(r3.status).toBe(400);
    expect(await r3.json()).toMatchObject({ error: 'invalid_grant' });
    deps.clock.now = new Date();
    expect(await mcpStatus(n1.access_token)).toBe(401);
  });

  it('rejects tokens of an email removed from the allow-list', async () => {
    const clientId = await register();
    const { tokens } = await authorize(clientId);
    const saved = deps.cfg.ALLOWED_GOOGLE_EMAILS;
    deps.cfg.ALLOWED_GOOGLE_EMAILS = ['someone-else@example.com'];
    try {
      expect(await mcpStatus(tokens.access_token)).toBe(401);
    } finally {
      deps.cfg.ALLOWED_GOOGLE_EMAILS = saved;
    }
  });

  it('rejects garbage bearer tokens', async () => {
    expect(await mcpStatus('gsm_at_nope')).toBe(401);
  });
});

describe('MCP end to end (official client)', () => {
  it('lists tools and runs a schedule → publish → get_post flow', async () => {
    const clientId = await register();
    const { tokens } = await authorize(clientId);
    const client = new Client({ name: 'e2e', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
      }),
    );
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = (await client.callTool({ name, arguments: args })) as {
        content: Array<{ text: string }>;
        isError?: boolean;
      };
      return {
        error: r.isError === true,
        body: JSON.parse(r.content[0]!.text) as Record<string, unknown>,
      };
    };

    const tools = (await client.listTools()).tools.map((t) => t.name);
    for (const t of [
      'list_brands',
      'upsert_brand',
      'import_media',
      'create_post',
      'get_post',
      'set_policy',
      'engage_kill_switch',
    ]) {
      expect(tools).toContain(t);
    }
    expect(tools).not.toContain('disengage_kill_switch');

    const brand = await call('upsert_brand', {
      slug: 'growistan-ventures',
      name: 'Growistan Ventures',
      timezone: 'Asia/Karachi',
    });
    expect(brand.error).toBe(false);
    const brandId = (brand.body.brand as { brand_id: string }).brand_id;
    await seedAccount(deps, brandId, 'mock');

    // Claude cannot loosen policy on its own: it gets an approval link.
    const pol = await call('set_policy', {
      brand: 'growistan-ventures',
      policy: { autonomy: 'full_auto' },
    });
    expect(JSON.stringify(pol.body)).toMatch(/approv/i);

    const media = await call('import_media', {
      brand: 'growistan-ventures',
      source: { type: 'base64', data: (await jpeg()).toString('base64') },
    });
    expect(media.error).toBe(false);
    const mediaId = (media.body.media as Array<{ media_id: string }>)[0]!.media_id;

    const tomorrow = new Date(deps.now().getTime() + 86_400_000).toISOString().slice(0, 10);
    const post = await call('create_post', {
      brand: 'growistan-ventures',
      caption: 'Hello from the e2e test',
      media_ids: [mediaId],
      targets: ['mock'],
      when: { type: 'at', local: `${tomorrow}T10:00` },
      idempotency_key: 'e2e-post-0001',
    });
    expect(post.error, JSON.stringify(post.body)).toBe(false);
    // approve_first is the default policy: the post waits for a human.
    expect(post.body.status).toBe('pending_approval');
    expect(String(post.body.approval_url ?? JSON.stringify(post.body))).toContain('/approve/');

    // Validation errors come back as tool errors with a fix, not exceptions.
    const bad = await call('create_post', {
      brand: 'growistan-ventures',
      caption: '',
      targets: ['mock'],
      when: { type: 'now' },
    });
    expect(bad.error).toBe(true);
    expect(bad.body).toHaveProperty('fix');

    // Unknown brands are reported, not leaked.
    const nope = await call('get_brand', { brand: 'no-such-brand' });
    expect(nope.error).toBe(true);

    await client.close();
  });

  it('publishes a full_auto post through the worker and returns the live URL', async () => {
    const clientId = await register();
    const { tokens } = await authorize(clientId);
    const client = new Client({ name: 'e2e', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
      }),
    );
    const call = async (name: string, args: Record<string, unknown>) =>
      JSON.parse(
        ((await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }> })
          .content[0]!.text,
      ) as Record<string, unknown>;

    const brand = await call('upsert_brand', {
      slug: 'auto-brand',
      name: 'Auto',
      timezone: 'Asia/Karachi',
    });
    const brandId = (brand.brand as { brand_id: string }).brand_id;
    const { setPolicy } = await import('../../src/services/brands.js');
    const { human } = await import('../helpers.js');
    await setPolicy(deps, human, brandId, { autonomy: 'full_auto' });
    await seedAccount(deps, brandId, 'mock');
    const media = await call('import_media', {
      brand: 'auto-brand',
      source: { type: 'base64', data: (await jpeg()).toString('base64') },
    });
    const mediaId = (media.media as Array<{ media_id: string }>)[0]!.media_id;
    const post = await call('create_post', {
      brand: 'auto-brand',
      caption: 'Live soon',
      media_ids: [mediaId],
      targets: ['mock'],
      when: { type: 'now' },
    });
    expect(post.status).toBe('scheduled');
    await new Publisher(deps.worker, async () => undefined).tick();
    const got = await call('get_post', { post_id: post.post_id });
    expect(got.status).toBe('published');
    const targets = got.targets as Array<{ status: string; url: string }>;
    expect(targets[0]).toMatchObject({ status: 'published' });
    expect(targets[0]!.url).toMatch(/^http:\/\/localhost:\d+\/mock\//);
    await client.close();
  });
});
