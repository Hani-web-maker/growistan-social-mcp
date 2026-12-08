/**
 * The OAuth 2.1 provider, every refusal path (#24, 100% on auth): client registration,
 * authorize, code exchange, refresh rotation with theft detection, access-token checks and
 * revocation, against real Postgres.
 */
import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PgOAuthProvider,
  REFRESH_GRACE_MS,
  SCOPE,
  redirectAllowed,
} from '../../src/auth/provider.js';
import { sha256Hex } from '../../src/lib/crypto.js';
import { makeDeps, type TestDeps } from '../helpers.js';

let deps: TestDeps;
let p: PgOAuthProvider;
let client: OAuthClientInformationFull;
const EMAIL = 'approver@example.com';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

function fakeRes(): Response & { location?: string } {
  const r = {
    location: undefined as string | undefined,
    redirect(_status: number, url: string) {
      r.location = url;
    },
  };
  return r as unknown as Response & { location?: string };
}

async function code(over: Partial<{ email: string; redirectUri: string }> = {}): Promise<string> {
  const url = await p.issueCode({
    clientId: client.client_id,
    email: over.email ?? EMAIL,
    redirectUri: over.redirectUri ?? REDIRECT,
    codeChallenge: 'challenge',
    scopes: [SCOPE],
    state: null,
  });
  const u = new URL(url);
  expect(u.searchParams.has('state')).toBe(false);
  return u.searchParams.get('code')!;
}

/** The same provider, but the Google account is no longer on the allow list. */
const revokedEmail = () =>
  new PgOAuthProvider({ ...deps, cfg: { ...deps.cfg, ALLOWED_GOOGLE_EMAILS: [] } });

beforeAll(async () => {
  deps = await makeDeps();
  p = new PgOAuthProvider(deps);
  client = await p.clientsStore.registerClient!({
    redirect_uris: [REDIRECT],
    client_name: 'Claude',
  } as OAuthClientInformationFull);
});
afterAll(async () => deps.close());

describe('redirect URIs', () => {
  it('allows listed URIs and plain-http loopback only', () => {
    const allowed = [REDIRECT];
    expect(redirectAllowed(REDIRECT, allowed)).toBe(true);
    expect(redirectAllowed('http://localhost:8080/cb', allowed)).toBe(true);
    expect(redirectAllowed('http://127.0.0.1/cb', allowed)).toBe(true);
    expect(redirectAllowed('http://[::1]:9/cb', allowed)).toBe(true);
    expect(redirectAllowed('http://user:pw@localhost/cb', allowed)).toBe(false);
    expect(redirectAllowed('https://localhost/cb', allowed)).toBe(false);
    expect(redirectAllowed('http://evil.example/cb', allowed)).toBe(false);
    expect(redirectAllowed('not a url', allowed)).toBe(false);
  });
});

describe('client registration', () => {
  it('refuses foreign redirect URIs and oversized names; keeps a given client id', async () => {
    const store = p.clientsStore;
    await expect(
      store.registerClient!({
        redirect_uris: ['https://evil.example/cb'],
      } as OAuthClientInformationFull),
    ).rejects.toThrow(/redirect_uri not allowed.*evil/);
    await expect(
      store.registerClient!({
        redirect_uris: [REDIRECT],
        client_name: 'x'.repeat(201),
      } as OAuthClientInformationFull),
    ).rejects.toThrow(/client_name too long/);
    const id = randomUUID();
    const c = await store.registerClient!({
      redirect_uris: [REDIRECT],
      client_id: id,
      client_id_issued_at: 1,
    } as OAuthClientInformationFull);
    expect(c).toMatchObject({ client_id: id, client_id_issued_at: 1 });
    expect(await store.getClient(id)).toMatchObject({ client_id: id });
    expect(await store.getClient(randomUUID())).toBeUndefined();
  });
});

describe('authorize', () => {
  it('only issues tokens for this server (RFC 8707)', async () => {
    await expect(
      p.authorize(
        client,
        {
          redirectUri: REDIRECT,
          codeChallenge: 'c',
          resource: new URL('https://other.example/mcp'),
        },
        fakeRes(),
      ),
    ).rejects.toThrow(/only issues tokens/);
  });

  it('drops unknown scopes, defaults to the social scope and names unnamed clients', async () => {
    const unnamed = await p.clientsStore.registerClient!({
      redirect_uris: [REDIRECT],
    } as OAuthClientInformationFull);
    const res = fakeRes();
    await p.authorize(
      unnamed,
      { redirectUri: REDIRECT, codeChallenge: 'c', scopes: ['admin', 'offline_access', SCOPE] },
      res,
    );
    const id = decodeURIComponent(res.location!.split('req=')[1]!);
    const row = await deps.owner.query<{ payload: Record<string, unknown> }>(
      'SELECT payload FROM flow_states WHERE state_hash = $1',
      [sha256Hex(id)],
    );
    expect(row.rows[0]!.payload).toMatchObject({
      client_name: 'Unnamed client',
      scopes: ['offline_access', SCOPE],
      state: null,
    });

    const res2 = fakeRes();
    await p.authorize(
      client,
      { redirectUri: REDIRECT, codeChallenge: 'c', scopes: ['admin'], state: 's' },
      res2,
    );
    const id2 = decodeURIComponent(res2.location!.split('req=')[1]!);
    const row2 = await deps.owner.query<{ payload: Record<string, unknown> }>(
      'SELECT payload FROM flow_states WHERE state_hash = $1',
      [sha256Hex(id2)],
    );
    expect(row2.rows[0]!.payload).toMatchObject({ scopes: [SCOPE], state: 's' });
  });
});

describe('authorization codes', () => {
  it('refuses unknown and expired codes', async () => {
    await expect(p.challengeForAuthorizationCode(client, 'gsm_ac_nope')).rejects.toThrow(
      /Invalid or expired/,
    );
    const c = await code();
    const later = new PgOAuthProvider({
      ...deps,
      now: () => new Date(deps.now().getTime() + 11 * 60_000),
    });
    await expect(later.challengeForAuthorizationCode(client, c)).rejects.toThrow(
      /Invalid or expired/,
    );
  });

  it('a reused code revokes every token issued from it', async () => {
    const c = await code();
    expect(await p.challengeForAuthorizationCode(client, c)).toBe('challenge');
    const t = await p.exchangeAuthorizationCode(client, c, undefined, REDIRECT);
    await expect(p.challengeForAuthorizationCode(client, c)).rejects.toThrow(/already used/);
    await expect(p.verifyAccessToken(t.access_token)).rejects.toThrow(/revoked/);
  });

  it('exchanging a code twice is refused', async () => {
    const c = await code();
    await p.exchangeAuthorizationCode(client, c);
    await expect(p.exchangeAuthorizationCode(client, c)).rejects.toThrow(/already used/);
  });

  it('refuses a different redirect URI and an account taken off the allow list', async () => {
    await expect(
      p.exchangeAuthorizationCode(client, await code(), undefined, 'http://localhost/other'),
    ).rejects.toThrow(/redirect_uri does not match/);
    await expect(revokedEmail().exchangeAuthorizationCode(client, await code())).rejects.toThrow(
      /no longer allowed/,
    );
  });
});

describe('refresh tokens', () => {
  async function pair() {
    return p.exchangeAuthorizationCode(client, await code());
  }

  it('refuses another client, revoked, expired and no-longer-allowed refresh tokens', async () => {
    const other = await p.clientsStore.registerClient!({
      redirect_uris: [REDIRECT],
    } as OAuthClientInformationFull);
    const t = await pair();
    await expect(p.exchangeRefreshToken(other, t.refresh_token!)).rejects.toThrow(
      /Invalid refresh token/,
    );
    await expect(revokedEmail().exchangeRefreshToken(client, t.refresh_token!)).rejects.toThrow(
      /no longer allowed/,
    );
    const later = new PgOAuthProvider({
      ...deps,
      now: () => new Date(deps.now().getTime() + 31 * 86_400_000),
    });
    await expect(later.exchangeRefreshToken(client, t.refresh_token!)).rejects.toThrow(/expired/);
    await p.revokeToken(client, { token: t.refresh_token! });
    await expect(p.exchangeRefreshToken(client, t.refresh_token!)).rejects.toThrow(/revoked/);
  });

  it('a retried refresh inside the grace window gets the same pair; later reuse kills the family', async () => {
    const t = await pair();
    const first = await p.exchangeRefreshToken(client, t.refresh_token!);
    const again = await p.exchangeRefreshToken(client, t.refresh_token!);
    expect(again).toEqual(first);
    const late = new PgOAuthProvider({
      ...deps,
      now: () => new Date(deps.now().getTime() + REFRESH_GRACE_MS + 1000),
    });
    await expect(late.exchangeRefreshToken(client, t.refresh_token!)).rejects.toThrow(
      /already used/,
    );
    await expect(p.verifyAccessToken(first.access_token)).rejects.toThrow(/revoked/);
    const audit = await deps.owner.query(
      "SELECT 1 FROM audit_log WHERE action = 'oauth.refresh_reuse' AND result = 'blocked'",
    );
    expect(audit.rowCount).toBeGreaterThan(0);
  });
});

describe('access tokens', () => {
  it('accepts a live token bound to this resource, refuses expired and disallowed ones', async () => {
    const t = await p.exchangeAuthorizationCode(client, await code());
    const info = await p.verifyAccessToken(t.access_token);
    expect(info).toMatchObject({ clientId: client.client_id, extra: { email: EMAIL } });
    expect(info.resource?.href).toBe('http://localhost:3999/mcp');
    await expect(revokedEmail().verifyAccessToken(t.access_token)).rejects.toThrow(
      /no longer allowed/,
    );
    const later = new PgOAuthProvider({
      ...deps,
      now: () => new Date(deps.now().getTime() + 2 * 3_600_000),
    });
    await expect(later.verifyAccessToken(t.access_token)).rejects.toThrow(/expired/);
    await expect(p.verifyAccessToken('gsm_at_unknown')).rejects.toThrow(/Invalid/);
  });

  it('a token stored without a resource is accepted without an audience', async () => {
    const t = await p.exchangeAuthorizationCode(client, await code());
    await deps.owner.query('UPDATE oauth_tokens SET resource = NULL WHERE token_hash = $1', [
      sha256Hex(t.access_token),
    ]);
    const info = await p.verifyAccessToken(t.access_token);
    expect(info.resource).toBeUndefined();
  });

  it('revoking an access token kills only it; unknown tokens are ignored', async () => {
    const t = await p.exchangeAuthorizationCode(client, await code());
    await p.revokeToken(client, { token: 'gsm_at_unknown' });
    await p.revokeToken(client, { token: t.access_token });
    await expect(p.verifyAccessToken(t.access_token)).rejects.toThrow(/revoked/);
    // The refresh token still works and yields a fresh access token.
    const next = await p.exchangeRefreshToken(client, t.refresh_token!);
    expect((await p.verifyAccessToken(next.access_token)).clientId).toBe(client.client_id);
  });
});
