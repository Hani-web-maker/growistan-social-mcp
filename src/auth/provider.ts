import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTargetError,
  InvalidTokenError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { mcpResourceUrl } from '../config.js';
import { personAllowed } from './people.js';
import type { Deps } from '../context.js';
import { tx } from '../db/pool.js';
import { audit, one } from '../db/repo.js';
import { randomToken, sha256Hex } from '../lib/crypto.js';

/**
 * OAuth 2.1 authorization server for Claude (and other MCP clients), backed by Postgres.
 *
 * - Dynamic client registration, limited to allow-listed redirect URIs (Claude's callback and
 *   loopback for Claude Code), so a stranger cannot register a client that sends codes elsewhere.
 * - PKCE S256 (checked by the SDK token handler against our stored challenge).
 * - The human approves on our consent page after Google sign-in with an allow-listed account.
 * - Opaque tokens, stored only as SHA-256 hashes. Access: 1 h. Refresh: 30 days, rotated on every
 *   use; a reused refresh token revokes the whole family (theft detection), except within a
 *   short grace window where a retried refresh gets the same new pair back.
 * - Tokens are bound to the MCP resource URL (RFC 8707 audience).
 */

export const SCOPE = 'social';
export const CODE_TTL_MS = 10 * 60_000;
export const REFRESH_GRACE_MS = 60_000;

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export function redirectAllowed(uri: string, allowed: string[]): boolean {
  if (allowed.includes(uri)) return true;
  try {
    const u = new URL(uri);
    return u.protocol === 'http:' && LOOPBACK.has(u.hostname) && !u.username && !u.password;
  } catch {
    return false;
  }
}

interface CodeRow {
  client_id: string;
  user_email: string;
  code_challenge: string;
  redirect_uri: string;
  scopes: string[];
  resource: string | null;
  family_id: string;
  used_at: Date | null;
  expires_at: Date;
}

interface TokenRow {
  token_hash: string;
  kind: 'access' | 'refresh';
  client_id: string;
  user_email: string;
  scopes: string[];
  resource: string | null;
  family_id: string;
  expires_at: Date;
  revoked_at: Date | null;
  rotated_at: Date | null;
  replacement_ciphertext: string | null;
}

export class PgOAuthProvider implements OAuthServerProvider {
  constructor(private readonly deps: Deps) {}

  private get resource(): string {
    return mcpResourceUrl(this.deps.cfg);
  }

  /** Admins and active team members (issue #40); checked on every token use. */
  private emailAllowed(email: string): Promise<boolean> {
    return personAllowed(this.deps, email);
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    const { db, cfg } = this.deps;
    return {
      getClient: async (clientId: string) => {
        const row = await one<{ info: OAuthClientInformationFull }>(
          db,
          'SELECT info FROM oauth_clients WHERE client_id = $1',
          [clientId],
        );
        return row?.info;
      },
      registerClient: async (
        client: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>,
      ) => {
        const full = client as OAuthClientInformationFull;
        const bad = full.redirect_uris.filter(
          (u) => !redirectAllowed(String(u), cfg.OAUTH_ALLOWED_REDIRECT_URIS),
        );
        if (bad.length) {
          throw new InvalidClientMetadataError(
            `redirect_uri not allowed on this server: ${bad.join(', ')}`,
          );
        }
        if ((full.client_name?.length ?? 0) > 200)
          throw new InvalidClientMetadataError('client_name too long');
        const info: OAuthClientInformationFull = {
          ...full,
          client_id: full.client_id ?? randomUUID(),
          client_id_issued_at: full.client_id_issued_at ?? Math.floor(Date.now() / 1000),
        };
        await db.query('INSERT INTO oauth_clients (client_id, info) VALUES ($1, $2)', [
          info.client_id,
          JSON.stringify(info),
        ]);
        return info;
      },
    };
  }

  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ): Promise<void> {
    if (params.resource && params.resource.href.replace(/\/$/, '') !== this.resource) {
      throw new InvalidTargetError(`This server only issues tokens for ${this.resource}`);
    }
    const scopes = params.scopes?.length
      ? params.scopes.filter((s) => s === SCOPE || s === 'offline_access')
      : [SCOPE];
    const id = randomToken('req_');
    await this.deps.db.query(
      "INSERT INTO flow_states (state_hash, kind, payload, expires_at) VALUES ($1, 'mcp_authorize', $2, $3)",
      [
        sha256Hex(id),
        JSON.stringify({
          client_id: client.client_id,
          client_name: client.client_name ?? 'Unnamed client',
          redirect_uri: params.redirectUri,
          code_challenge: params.codeChallenge,
          state: params.state ?? null,
          scopes: scopes.length ? scopes : [SCOPE],
        }),
        new Date(this.deps.now().getTime() + 15 * 60_000),
      ],
    );
    res.redirect(302, `/oauth/consent?req=${encodeURIComponent(id)}`);
  }

  /** Called by the consent page once the human approved. Returns the redirect URL. */
  async issueCode(p: {
    clientId: string;
    email: string;
    redirectUri: string;
    codeChallenge: string;
    scopes: string[];
    state: string | null;
  }): Promise<string> {
    const code = randomToken('gsm_ac_');
    await this.deps.db.query(
      `INSERT INTO oauth_codes (code_hash, client_id, user_email, code_challenge, redirect_uri, scopes, resource, family_id, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        sha256Hex(code),
        p.clientId,
        p.email.toLowerCase(),
        p.codeChallenge,
        p.redirectUri,
        p.scopes,
        this.resource,
        randomUUID(),
        new Date(this.deps.now().getTime() + CODE_TTL_MS),
      ],
    );
    const u = new URL(p.redirectUri);
    u.searchParams.set('code', code);
    if (p.state !== null) u.searchParams.set('state', p.state);
    return u.toString();
  }

  async challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
  ): Promise<string> {
    const row = await one<CodeRow>(
      this.deps.db,
      'SELECT * FROM oauth_codes WHERE code_hash = $1 AND client_id = $2',
      [sha256Hex(code), client.client_id],
    );
    if (!row || row.expires_at.getTime() < this.deps.now().getTime())
      throw new InvalidGrantError('Invalid or expired authorization code');
    if (row.used_at) {
      await this.revokeFamily(row.family_id);
      throw new InvalidGrantError('Authorization code already used');
    }
    return row.code_challenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _verifier?: string,
    redirectUri?: string,
  ): Promise<OAuthTokens> {
    return tx(this.deps.db, async (c) => {
      const row = await one<CodeRow>(
        c,
        `UPDATE oauth_codes SET used_at = $3 WHERE code_hash = $1 AND client_id = $2 AND used_at IS NULL AND expires_at > $3 RETURNING *`,
        [sha256Hex(code), client.client_id, this.deps.now()],
      );
      if (!row) throw new InvalidGrantError('Invalid, expired or already used authorization code');
      if (redirectUri !== undefined && redirectUri !== row.redirect_uri)
        throw new InvalidGrantError('redirect_uri does not match');
      if (!(await this.emailAllowed(row.user_email)))
        throw new InvalidGrantError('This Google account is no longer allowed');
      const tokens = await this.issueTokens(
        c,
        client.client_id,
        row.user_email,
        row.scopes,
        row.family_id,
      );
      await audit(c, {
        actor: { id: client.client_id, type: 'human', email: row.user_email },
        action: 'oauth.authorize',
        target: client.client_id,
        result: 'ok',
        detail: { client_name: client.client_name },
      });
      return tokens;
    });
  }

  private async issueTokens(
    c: Parameters<typeof one>[0],
    clientId: string,
    email: string,
    scopes: string[],
    family: string,
  ): Promise<OAuthTokens> {
    const now = this.deps.now().getTime();
    const access = randomToken('gsm_at_');
    const refresh = randomToken('gsm_rt_');
    const ttl = this.deps.cfg.OAUTH_ACCESS_TOKEN_TTL_SECONDS;
    await c.query(
      `INSERT INTO oauth_tokens (token_hash, kind, client_id, user_email, scopes, resource, family_id, expires_at)
       VALUES ($1, 'access', $2, $3, $4, $5, $6, $7), ($8, 'refresh', $2, $3, $4, $5, $6, $9)`,
      [
        sha256Hex(access),
        clientId,
        email,
        scopes,
        this.resource,
        family,
        new Date(now + ttl * 1000),
        sha256Hex(refresh),
        new Date(now + this.deps.cfg.OAUTH_REFRESH_TOKEN_TTL_DAYS * 86_400_000),
      ],
    );
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: ttl,
      refresh_token: refresh,
      scope: scopes.join(' '),
    };
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
  ): Promise<OAuthTokens> {
    const hash = sha256Hex(refreshToken);
    const now = this.deps.now();
    const result = await tx(this.deps.db, async (c) => {
      const row = await one<TokenRow>(
        c,
        "SELECT * FROM oauth_tokens WHERE token_hash = $1 AND kind = 'refresh' FOR UPDATE",
        [hash],
      );
      if (!row || row.client_id !== client.client_id) return { error: 'Invalid refresh token' };
      if (row.revoked_at) return { error: 'Refresh token revoked' };
      if (row.expires_at.getTime() < now.getTime()) return { error: 'Refresh token expired' };
      if (!(await this.emailAllowed(row.user_email)))
        return { error: 'This Google account is no longer allowed' };
      if (row.rotated_at) {
        if (
          now.getTime() - row.rotated_at.getTime() <= REFRESH_GRACE_MS &&
          row.replacement_ciphertext
        ) {
          return {
            tokens: JSON.parse(
              this.deps.enc.decrypt(row.replacement_ciphertext, `oauth:${hash}`),
            ) as OAuthTokens,
          };
        }
        await c.query(
          'UPDATE oauth_tokens SET revoked_at = $2 WHERE family_id = $1 AND revoked_at IS NULL',
          [row.family_id, now],
        );
        await audit(c, {
          actor: { id: client.client_id, type: 'claude', email: row.user_email },
          action: 'oauth.refresh_reuse',
          target: row.family_id,
          result: 'blocked',
          detail: { note: 'Rotated refresh token reused; token family revoked.' },
        });
        return { error: 'Refresh token already used', commit: true };
      }
      const tokens = await this.issueTokens(
        c,
        client.client_id,
        row.user_email,
        row.scopes,
        row.family_id,
      );
      await c.query(
        'UPDATE oauth_tokens SET rotated_at = $2, replacement_ciphertext = $3 WHERE token_hash = $1',
        [hash, now, this.deps.enc.encrypt(JSON.stringify(tokens), `oauth:${hash}`)],
      );
      return { tokens };
    });
    if ('error' in result) throw new InvalidGrantError(result.error!);
    return result.tokens!;
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const row = await one<TokenRow>(
      this.deps.db,
      "SELECT * FROM oauth_tokens WHERE token_hash = $1 AND kind = 'access'",
      [sha256Hex(token)],
    );
    if (!row || row.revoked_at) throw new InvalidTokenError('Invalid or revoked access token');
    if (row.expires_at.getTime() < this.deps.now().getTime())
      throw new InvalidTokenError('Access token expired');
    if (!(await this.emailAllowed(row.user_email)))
      throw new InvalidTokenError('This Google account is no longer allowed');
    return {
      token,
      clientId: row.client_id,
      scopes: row.scopes,
      expiresAt: Math.floor(row.expires_at.getTime() / 1000),
      ...(row.resource ? { resource: new URL(row.resource) } : {}),
      extra: { email: row.user_email },
    };
  }

  async revokeToken(
    client: OAuthClientInformationFull,
    request: OAuthTokenRevocationRequest,
  ): Promise<void> {
    const row = await one<TokenRow>(
      this.deps.db,
      'SELECT * FROM oauth_tokens WHERE token_hash = $1 AND client_id = $2',
      [sha256Hex(request.token), client.client_id],
    );
    if (!row) return;
    if (row.kind === 'refresh') await this.revokeFamily(row.family_id);
    else
      await this.deps.db.query('UPDATE oauth_tokens SET revoked_at = now() WHERE token_hash = $1', [
        row.token_hash,
      ]);
  }

  private async revokeFamily(family: string): Promise<void> {
    await this.deps.db.query(
      'UPDATE oauth_tokens SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL',
      [family],
    );
  }
}
