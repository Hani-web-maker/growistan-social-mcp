import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { asActor } from '../db/scope.js';
import type { Caller, Deps } from '../context.js';
import { tx } from '../db/pool.js';
import { audit, getAccount, listAccounts, one, type AccountRow } from '../db/repo.js';
import { CONNECT_PLATFORMS, type ConnectPlatform } from '../domain.js';
import { randomToken, sha256Hex } from '../lib/crypto.js';
import { ToolError } from '../lib/errors.js';
import { GoogleAuthError, GoogleClient } from '../connect/google.js';
import type { OAuthProvider } from '../connect/oauth.js';
import { buildProviders, type Providers } from '../connect/providers.js';
import { AdapterError } from '../adapters/types.js';
import { requireBrand } from './brands.js';
import { registerToken } from '../lib/secrets.js';
import { requireLiveApi } from '../rules/access.js';

export const CONNECT_LINK_TTL_HOURS = 24;

const aad = (accountId: string, kind: 'access' | 'refresh') => `account:${accountId}:${kind}`;

export interface NewAccount {
  brandId: string;
  platform: string;
  remoteId: string;
  displayName: string;
  username?: string | null;
  token: string;
  tokenExpiresAt?: Date | null;
  refreshToken?: string | null;
  refreshExpiresAt?: Date | null;
  scopes?: string[];
  meta?: Record<string, unknown>;
}

/** Insert or refresh a connected account; tokens are encrypted and bound to the row id. */
export async function upsertAccount(
  c: pg.PoolClient,
  deps: Deps,
  a: NewAccount,
): Promise<AccountRow> {
  const row = await one<AccountRow>(
    c,
    `INSERT INTO accounts (id, brand_id, platform, remote_id, display_name, username, scopes, meta)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (brand_id, platform, remote_id) DO UPDATE SET
       display_name = EXCLUDED.display_name, username = EXCLUDED.username,
       scopes = EXCLUDED.scopes, meta = accounts.meta || EXCLUDED.meta,
       status = 'active', last_error = NULL, last_error_at = NULL,
       connected_at = now(), updated_at = now()
     RETURNING *`,
    [
      randomUUID(),
      a.brandId,
      a.platform,
      a.remoteId,
      a.displayName,
      a.username ?? null,
      a.scopes ?? [],
      JSON.stringify(a.meta ?? {}),
    ],
  );
  const id = row!.id;
  const updated = await one<AccountRow>(
    c,
    `UPDATE accounts SET token_ciphertext = $2, token_expires_at = $3,
       refresh_ciphertext = COALESCE($4, refresh_ciphertext), refresh_expires_at = COALESCE($5, refresh_expires_at)
     WHERE id = $1 RETURNING *`,
    [
      id,
      sealToken(deps, a.token, aad(id, 'access')),
      a.tokenExpiresAt ?? null,
      a.refreshToken ? sealToken(deps, a.refreshToken, aad(id, 'refresh')) : null,
      a.refreshExpiresAt ?? null,
    ],
  );
  return updated!;
}

const providerCache = new WeakMap<object, Providers>();

/** Connect providers of the Milestone C platforms (connect/providers.ts), one set per config. */
export function providersFor(deps: Pick<Deps, 'cfg' | 'fetchFn' | 'now'>): Providers {
  let p = providerCache.get(deps.cfg);
  if (!p) {
    p = buildProviders(deps.cfg, deps.fetchFn, deps.now);
    providerCache.set(deps.cfg, p);
  }
  return p;
}

const DEFAULT_REFRESH_BEFORE_MS = 5 * 60_000;

/**
 * Refresh a token that is near expiry. Accounts connected by one sign-in (several boards,
 * locations or pages) share the grant, recorded as `meta.grant`; they are locked together and all
 * get the new tokens, because a rotating refresh token used for one would break the others. The
 * lock also stops two workers from refreshing the same grant at once.
 */
async function refreshShared(
  deps: Deps,
  account: AccountRow,
  provider: OAuthProvider,
  before: number,
): Promise<string> {
  const grant = typeof account.meta.grant === 'string' ? account.meta.grant : null;
  const outcome = await tx(deps.db, async (c) => {
    const rows = (
      await c.query<AccountRow>(
        grant
          ? `SELECT * FROM accounts WHERE brand_id = $1 AND platform = $2 AND meta->>'grant' = $3
              ORDER BY id FOR UPDATE`
          : 'SELECT * FROM accounts WHERE brand_id = $1 AND id = $2 FOR UPDATE',
        grant ? [account.brand_id, account.platform, grant] : [account.brand_id, account.id],
      )
    ).rows;
    const cur = rows.find((r) => r.id === account.id) ?? rows[0];
    if (!cur?.token_ciphertext) return { reconnect: 'The account has no token.' } as const;
    // Another worker refreshed while we waited for the lock.
    if (cur.token_expires_at && cur.token_expires_at.getTime() - deps.now().getTime() > before) {
      return { token: openToken(deps, cur.token_ciphertext, aad(cur.id, 'access')) } as const;
    }
    const refresh = cur.refresh_ciphertext
      ? openToken(deps, cur.refresh_ciphertext, aad(cur.id, 'refresh'))
      : null;
    const access = openToken(deps, cur.token_ciphertext, aad(cur.id, 'access'));
    let t;
    try {
      t = await provider.refresh!(refresh, access);
    } catch (err) {
      if (err instanceof AdapterError && err.needsReconnect) {
        await c.query(
          `UPDATE accounts SET status = 'needs_reconnect', last_error = $2, last_error_at = now(), updated_at = now()
            WHERE id = ANY($1::uuid[])`,
          [rows.map((r) => r.id), err.message],
        );
        return { reconnect: err.message } as const;
      }
      throw err;
    }
    for (const r of rows) {
      await c.query(
        `UPDATE accounts SET token_ciphertext = $2, token_expires_at = $3,
                refresh_ciphertext = COALESCE($4, refresh_ciphertext),
                refresh_expires_at = COALESCE($5, refresh_expires_at),
                last_error = NULL, updated_at = now()
          WHERE id = $1`,
        [
          r.id,
          sealToken(deps, t.accessToken, aad(r.id, 'access')),
          t.expiresAt,
          t.refreshToken ? sealToken(deps, t.refreshToken, aad(r.id, 'refresh')) : null,
          t.refreshExpiresAt ?? null,
        ],
      );
    }
    return { token: t.accessToken } as const;
  });
  if ('reconnect' in outcome) {
    throw new AdapterError(
      'auth',
      `${provider.label} access ended: ${outcome.reconnect}`,
      `Reconnect it with get_connect_link (platform "${provider.platform}") and send the link to the account owner.`,
    );
  }
  return outcome.token;
}

/** Decrypted access token for publishing. Google tokens are refreshed when close to expiry. */
export async function accessToken(deps: Deps, account: AccountRow): Promise<string> {
  if (!account.token_ciphertext) {
    throw new ToolError(
      'account_no_token',
      `${account.platform} account "${account.display_name}" has no token.`,
      'Reconnect it with get_connect_link.',
    );
  }
  if (account.platform === 'google_drive') {
    const fresh =
      account.token_expires_at &&
      account.token_expires_at.getTime() - deps.now().getTime() > 120_000;
    if (!fresh) return refreshGoogle(deps, account);
  }
  const provider = providersFor(deps).get(account.platform);
  if (provider?.refresh && account.token_expires_at) {
    const before = provider.refreshBeforeMs ?? DEFAULT_REFRESH_BEFORE_MS;
    if (account.token_expires_at.getTime() - deps.now().getTime() <= before) {
      return refreshShared(deps, account, provider, before);
    }
  }
  return openToken(deps, account.token_ciphertext, aad(account.id, 'access'));
}

async function refreshGoogle(deps: Deps, account: AccountRow): Promise<string> {
  if (!account.refresh_ciphertext || !deps.cfg.GOOGLE_CLIENT_ID || !deps.cfg.GOOGLE_CLIENT_SECRET) {
    throw new ToolError(
      'drive_reconnect',
      'Google Drive needs to be reconnected.',
      'get_connect_link with platform="google_drive".',
    );
  }
  const refresh = openToken(deps, account.refresh_ciphertext, aad(account.id, 'refresh'));
  const g = new GoogleClient(
    deps.cfg.GOOGLE_CLIENT_ID,
    deps.cfg.GOOGLE_CLIENT_SECRET,
    deps.fetchFn,
  );
  try {
    const t = await g.refresh(refresh);
    const expires = new Date(deps.now().getTime() + t.expires_in * 1000);
    await deps.db.query(
      'UPDATE accounts SET token_ciphertext = $2, token_expires_at = $3, last_error = NULL, updated_at = now() WHERE id = $1',
      [account.id, sealToken(deps, t.access_token, aad(account.id, 'access')), expires],
    );
    return t.access_token;
  } catch (err) {
    if (err instanceof GoogleAuthError && err.revoked) {
      await deps.db.query(
        "UPDATE accounts SET status = 'needs_reconnect', last_error = $2, last_error_at = now() WHERE id = $1",
        [account.id, err.message],
      );
      throw new ToolError(
        'drive_reconnect',
        'Google Drive access was revoked or expired.',
        'get_connect_link with platform="google_drive", then try again.',
      );
    }
    throw err;
  }
}

/** Platforms whose access tokens this server refreshes by itself. */
const AUTO_REFRESH = new Set([
  'google_drive',
  'gbp',
  'youtube',
  'tiktok',
  'pinterest',
  'threads',
  'x',
]);

export function selfRefreshing(platform: string): boolean {
  return AUTO_REFRESH.has(platform);
}

/** Renew a refresh token this many days before it would lapse (Pinterest: 60-day window). */
export const RENEW_BEFORE_DAYS = 14;

/**
 * Daily upkeep for self-refreshing accounts, so a quiet account never loses access: refresh
 * when the access token is due (Threads: last week of 60 days) or the refresh token is within
 * RENEW_BEFORE_DAYS of lapsing. Returns whether it refreshed. Throws AdapterError('auth') when
 * the platform refused, after marking the account(s) needs_reconnect.
 */
export async function renewIfAging(deps: Deps, a: AccountRow): Promise<boolean> {
  const provider = providersFor(deps).get(a.platform);
  if (!provider?.refresh) return false;
  const now = deps.now().getTime();
  const before = provider.refreshBeforeMs ?? DEFAULT_REFRESH_BEFORE_MS;
  const accessDue = a.token_expires_at !== null && a.token_expires_at.getTime() - now <= before;
  const refreshAging =
    a.refresh_expires_at !== null &&
    a.refresh_expires_at.getTime() - now <= RENEW_BEFORE_DAYS * 86_400_000;
  if (!accessDue && !refreshAging) return false;
  await refreshShared(deps, a, provider, refreshAging ? Number.POSITIVE_INFINITY : before);
  return true;
}

export function accountHealth(a: AccountRow, now: Date): Record<string, unknown> {
  const warnings: string[] = [];
  let tokenDaysLeft: number | null = null;
  // Refreshable tokens renew themselves: what can run out is the refresh token (if it expires).
  const expiresAt = AUTO_REFRESH.has(a.platform) ? a.refresh_expires_at : a.token_expires_at;
  if (expiresAt) {
    tokenDaysLeft = Math.floor((expiresAt.getTime() - now.getTime()) / 86_400_000);
    if (tokenDaysLeft < 0) warnings.push('Token has expired: reconnect.');
    else if (tokenDaysLeft <= 14)
      warnings.push(`Token expires in ${tokenDaysLeft} days: reconnect before then.`);
  }
  if (a.status === 'needs_reconnect')
    warnings.push('Needs reconnect: call get_connect_link and send the link to the account owner.');
  return {
    account_id: a.id,
    platform: a.platform,
    name: a.display_name,
    username: a.username,
    status: a.status,
    healthy: a.status === 'active' && (tokenDaysLeft === null || tokenDaysLeft >= 0),
    token_expires_in_days: tokenDaysLeft,
    last_published_at: a.last_published_at?.toISOString() ?? null,
    last_error: a.last_error,
    last_error_at: a.last_error_at?.toISOString() ?? null,
    ...(warnings.length ? { warnings } : {}),
  };
}

export async function listAccountsView(
  deps: Deps,
  caller: Caller,
  brandRef: string,
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, brandRef);
    const rows = await listAccounts(deps.db, brand.id);
    return {
      brand_id: brand.id,
      accounts: rows.map((r) => accountHealth(r, deps.now())),
      ...(rows.length === 0
        ? {
            hint: `No accounts yet. Call get_connect_link for one of: ${CONNECT_PLATFORMS.join(', ')}.`,
          }
        : {}),
    };
  });
}

export function platformConfigured(deps: Deps, p: ConnectPlatform): boolean {
  const c = deps.cfg;
  const provider = providersFor(deps).get(p);
  if (provider) return provider.configured();
  if (p === 'facebook') return Boolean(c.META_APP_ID && c.META_APP_SECRET);
  if (p === 'linkedin') return Boolean(c.LINKEDIN_CLIENT_ID && c.LINKEDIN_CLIENT_SECRET);
  return Boolean(c.GOOGLE_CLIENT_ID && c.GOOGLE_CLIENT_SECRET);
}

export async function createConnectLink(
  deps: Deps,
  caller: Caller,
  brandRef: string,
  platform: string,
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, brandRef);
    const p = (platform === 'instagram' ? 'facebook' : platform) as ConnectPlatform;
    if (!CONNECT_PLATFORMS.includes(p)) {
      throw new ToolError(
        'platform_unsupported',
        `Connecting "${platform}" is not available yet.`,
        `Use one of: ${CONNECT_PLATFORMS.join(', ')} (instagram connects through facebook).`,
      );
    }
    if (!platformConfigured(deps, p)) {
      throw new ToolError(
        'platform_not_configured',
        `The server has no ${p} app credentials yet.`,
        'An admin must set them in the server .env (see docs/SETUP.md).',
      );
    }
    const access = requireLiveApi(deps.cfg, platform);
    const token = randomToken('cl_');
    const expires = new Date(deps.now().getTime() + CONNECT_LINK_TTL_HOURS * 3_600_000);
    await tx(deps.db, async (c) => {
      await c.query(
        'INSERT INTO connect_links (token_hash, brand_id, platform, created_by, expires_at) VALUES ($1, $2, $3, $4, $5)',
        [sha256Hex(token), brand.id, p, caller.actor.email ?? caller.actor.id, expires],
      );
      await audit(c, {
        brandId: brand.id,
        actor: caller.actor,
        action: 'connect.link',
        target: p,
        result: 'ok',
      });
    });
    return {
      url: `${deps.cfg.PUBLIC_BASE_URL}/connect/${token}`,
      platform: p,
      expires_at: expires.toISOString(),
      ...(access.access_notice ? { access_notice: access.access_notice } : {}),
      instructions:
        providersFor(deps).get(p)?.instructions ??
        (p === 'facebook'
          ? 'Send this link to the Page admin. They log in to Facebook, choose the Page (and its linked Instagram account), and confirm. One-time use, valid 24 h.'
          : p === 'linkedin'
            ? 'Send this link to the LinkedIn member. They sign in and allow posting. One-time use, valid 24 h.'
            : 'Open this link with the Google account that owns the Drive folder and allow read-only access. One-time use, valid 24 h.'),
    };
  });
}

export async function requireAccount(
  deps: Deps,
  brandId: string,
  accountId: string,
): Promise<AccountRow> {
  const a = await getAccount(deps.db, brandId, accountId);
  if (!a)
    throw new ToolError(
      'account_not_found',
      `Account ${accountId} is not connected to this brand.`,
      'Call list_accounts.',
    );
  return a;
}

/**
 * Platform credentials go in and out of storage only through these two, so every token this
 * process holds is known to the scrubber (src/lib/secrets.ts) and can never be echoed out.
 */
function sealToken(deps: Pick<Deps, 'enc'>, token: string, aadValue: string): string {
  registerToken(token);
  return deps.enc.encrypt(token, aadValue);
}

function openToken(deps: Pick<Deps, 'enc'>, ciphertext: string, aadValue: string): string {
  const token = deps.enc.decrypt(ciphertext, aadValue);
  registerToken(token);
  return token;
}
