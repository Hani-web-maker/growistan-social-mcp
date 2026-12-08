import type pg from 'pg';
import type { Actor } from '../domain.js';
import type { Db, DbClient } from './pool.js';
import { inOneTransaction } from './scope.js';

/**
 * Small, explicit SQL helpers. Tenant isolation rule: every function that touches a
 * brand-owned table takes `brandId` and puts it in the WHERE clause. There is no
 * "get by id" for brand-owned rows that ignores the brand.
 */

export interface BrandRow {
  id: string;
  slug: string;
  name: string;
  profile: Record<string, unknown>;
  brand_kit: Record<string, unknown>;
  timezone: string;
  posting_slots: Array<{ days: number[]; time: string }>;
  policy: Record<string, unknown>;
  paused: boolean;
  paused_reason: string | null;
  paused_by: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface AccountRow {
  id: string;
  brand_id: string;
  platform: string;
  remote_id: string;
  display_name: string;
  username: string | null;
  status: 'active' | 'needs_reconnect' | 'disabled';
  token_ciphertext: string | null;
  token_expires_at: Date | null;
  refresh_ciphertext: string | null;
  expiry_warned_at: Date | null;
  refresh_expires_at: Date | null;
  scopes: string[];
  meta: Record<string, unknown>;
  last_error: string | null;
  last_error_at: Date | null;
  last_published_at: Date | null;
  last_checked_at: Date | null;
  connected_at: Date;
}

export async function one<T extends pg.QueryResultRow>(
  c: DbClient,
  sql: string,
  params: unknown[] = [],
): Promise<T | undefined> {
  return (await c.query<T>(sql, params)).rows[0];
}

export async function many<T extends pg.QueryResultRow>(
  c: DbClient,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  return (await c.query<T>(sql, params)).rows;
}

// ---------- brands ----------

export function listBrands(c: DbClient, brandIds: string[] | 'all'): Promise<BrandRow[]> {
  if (brandIds === 'all') return many<BrandRow>(c, 'SELECT * FROM brands ORDER BY name');
  return many<BrandRow>(c, 'SELECT * FROM brands WHERE id = ANY($1::uuid[]) ORDER BY name', [
    brandIds,
  ]);
}

/** Look a brand up by uuid or slug. */
export function findBrand(c: DbClient, ref: string): Promise<BrandRow | undefined> {
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref);
  return isUuid
    ? one<BrandRow>(c, 'SELECT * FROM brands WHERE id = $1', [ref])
    : one<BrandRow>(c, 'SELECT * FROM brands WHERE slug = $1', [ref.toLowerCase()]);
}

// ---------- accounts ----------

export function listAccounts(c: DbClient, brandId: string): Promise<AccountRow[]> {
  return many<AccountRow>(
    c,
    'SELECT * FROM accounts WHERE brand_id = $1 ORDER BY platform, display_name',
    [brandId],
  );
}

export function getAccount(
  c: DbClient,
  brandId: string,
  accountId: string,
): Promise<AccountRow | undefined> {
  return one<AccountRow>(c, 'SELECT * FROM accounts WHERE brand_id = $1 AND id = $2', [
    brandId,
    accountId,
  ]);
}

export async function markAccountError(
  c: DbClient,
  brandId: string,
  accountId: string,
  message: string,
  needsReconnect: boolean,
): Promise<void> {
  await c.query(
    `UPDATE accounts SET last_error = $3, last_error_at = now(), updated_at = now(),
       status = CASE WHEN $4 THEN 'needs_reconnect' ELSE status END
     WHERE brand_id = $1 AND id = $2`,
    [brandId, accountId, message.slice(0, 1000), needsReconnect],
  );
}

// ---------- settings / kill switch ----------

export async function getGlobalKill(
  c: DbClient,
  envKill: boolean,
): Promise<{ on: boolean; by?: string; reason?: string }> {
  if (envKill)
    return { on: true, by: 'env:GLOBAL_KILL_SWITCH', reason: 'Set in the server environment.' };
  const row = await one<{ value: { on: boolean; reason?: string }; updated_by: string }>(
    c,
    "SELECT value, updated_by FROM settings WHERE key = 'global_kill_switch'",
  );
  if (!row?.value.on) return { on: false };
  return {
    on: true,
    by: row.updated_by,
    ...(row.value.reason ? { reason: row.value.reason } : {}),
  };
}

export async function setGlobalKill(
  c: DbClient,
  on: boolean,
  by: string,
  reason?: string,
): Promise<void> {
  await c.query(
    `INSERT INTO settings (key, value, updated_by) VALUES ('global_kill_switch', $1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [JSON.stringify({ on, reason: reason ?? null }), by],
  );
}

// ---------- audit ----------

export interface AuditEntry {
  brandId?: string | null;
  actor: Actor;
  action: string;
  target?: string | null;
  result: 'ok' | 'blocked' | 'error' | 'dry_run';
  detail?: Record<string, unknown>;
  before?: unknown;
  after?: unknown;
}

export async function audit(c: DbClient, e: AuditEntry): Promise<void> {
  await c.query(
    `INSERT INTO audit_log (brand_id, actor, actor_type, action, target, result, detail, before, after, request_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      e.brandId ?? null,
      e.actor.email ? `${e.actor.id} (${e.actor.email})` : e.actor.id,
      e.actor.type,
      e.action,
      e.target ?? null,
      e.result,
      JSON.stringify(e.detail ?? {}),
      e.before === undefined ? null : JSON.stringify(e.before),
      e.after === undefined ? null : JSON.stringify(e.after),
      e.actor.requestId ?? null,
    ],
  );
}

export interface AuditRow {
  id: string;
  at: Date;
  brand_id: string | null;
  actor: string;
  actor_type: string;
  action: string;
  target: string | null;
  result: string;
  detail: Record<string, unknown>;
}

export function listAudit(
  c: DbClient,
  brandId: string | null,
  since: Date,
  until: Date,
  beforeId: number | null,
  limit: number,
): Promise<AuditRow[]> {
  return many<AuditRow>(
    c,
    `SELECT id, at, brand_id, actor, actor_type, action, target, result, detail FROM audit_log
     WHERE ($1::uuid IS NULL OR brand_id = $1) AND at >= $2 AND at < $3 AND ($4::bigint IS NULL OR id < $4)
     ORDER BY id DESC LIMIT $5`,
    [brandId, since, until, beforeId, limit],
  );
}

// ---------- idempotency (generic, for write tools other than create_post) ----------

/**
 * Run `fn` at most once per (scope, key). The key row, every database write `fn` makes (through
 * any connection in this async context) and the stored response commit in ONE transaction, so a
 * crash at any point leaves either nothing or everything (issue #19). A replay with the same
 * request returns the stored response; a different request is an error. Concurrent duplicates
 * serialise on the primary key: the second waits for the first transaction, then replays.
 *
 * Effects outside the database (object storage) must be idempotent by themselves: media and
 * renditions are keyed by content hash, so a re-run after a crash rewrites the same objects.
 */
export async function withIdempotency<T>(
  db: Db,
  scope: string,
  key: string | undefined,
  requestHash: string,
  fn: (c: pg.PoolClient) => Promise<T>,
): Promise<{ result: T; replayed: boolean }> {
  return inOneTransaction(db, async (client) => {
    if (key) {
      const ins = await client.query(
        `INSERT INTO idempotency_keys (scope, key, request_hash) VALUES ($1, $2, $3)
         ON CONFLICT (scope, key) DO NOTHING RETURNING key`,
        [scope, key, requestHash],
      );
      if (ins.rowCount === 0) {
        const prev = await one<{ request_hash: string; response: T | null }>(
          client,
          'SELECT request_hash, response FROM idempotency_keys WHERE scope = $1 AND key = $2',
          [scope, key],
        );
        if (!prev || prev.request_hash !== requestHash) {
          throw new IdempotencyConflict(key);
        }
        return { result: prev.response as T, replayed: true };
      }
    }
    const result = await fn(client);
    if (key) {
      await client.query(
        'UPDATE idempotency_keys SET response = $3 WHERE scope = $1 AND key = $2',
        [scope, key, JSON.stringify(result)],
      );
    }
    return { result, replayed: false };
  });
}

export class IdempotencyConflict extends Error {
  constructor(readonly key: string) {
    super(`idempotency_key "${key}" was already used for a different request.`);
  }
}
