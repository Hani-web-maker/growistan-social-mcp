import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';

/**
 * Who the database should think is asking. Postgres row-level security (migration 002) reads
 * these values from session settings; see docs/design/rls.md.
 *
 * - `user`: an approver's email, `system:worker` or `system:link`.
 * - `brandId`: narrows every query to one brand. The worker and link pages always set it;
 *   tool calls set it once the brand is resolved (requireBrand → narrowTo).
 * - `link`: `connect:<uuid>` / `approval:<uuid>`, for pages opened through a one-time link.
 *
 * Code outside any scope runs with empty settings, so RLS returns no tenant rows at all
 * (fail closed). OAuth, sessions and other non-tenant tables are unaffected.
 */
export interface DbScope {
  user: string;
  brandId?: string | null;
  link?: string | null;
  /**
   * When set, every query in this scope runs on this one client, inside its open transaction
   * (see `inOneTransaction`); nested `tx()` calls become savepoints.
   */
  pinned?: pg.PoolClient;
}

const als = new AsyncLocalStorage<DbScope>();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Run `fn` with a database scope. A nested call replaces the scope for its own duration. */
export function withScope<T>(scope: DbScope, fn: () => Promise<T>): Promise<T> {
  return als.run({ ...scope }, fn);
}

export function currentScope(): DbScope | undefined {
  return als.getStore();
}

/**
 * Narrow the current scope to one brand (after the caller's access to it was checked).
 * Connections checked out afterwards see only that brand. Throws if called outside a scope or
 * to switch an already-narrowed scope to a different brand: one tool call, one brand.
 */
export function narrowTo(brandId: string): void {
  const s = als.getStore();
  if (!s) throw new Error('narrowTo called outside a database scope');
  if (!UUID.test(brandId)) throw new Error('narrowTo needs a brand uuid');
  if (s.brandId && s.brandId !== brandId) {
    throw new Error('This call is already scoped to another brand.');
  }
  s.brandId = brandId;
}

type ScopedClient = pg.PoolClient & { gsmScopeKey?: string; gsmGuarded?: boolean };

/** A view of the pinned client whose release() does nothing (the owner releases it). */
function borrowed(client: pg.PoolClient): pg.PoolClient {
  return new Proxy(client, {
    get(target, prop) {
      if (prop === 'release') return () => undefined;
      const v: unknown = Reflect.get(target, prop, target);
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

/**
 * Run `fn` with every query of the current scope on one client inside one transaction:
 * either all of its database effects commit together, or none do. Used by the idempotency
 * layer so that a tool's writes and its idempotency record are atomic (issue #19).
 */
export async function inOneTransaction<T>(
  db: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const outer = als.getStore();
  if (outer?.pinned) return fn(borrowed(outer.pinned));
  const client = await db.connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    const out = await als.run({ ...(outer ?? { user: '' }), pinned: client }, () =>
      fn(borrowed(client)),
    );
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch((e: Error) => {
      broken = e; // the connection is gone: do not return it to the pool
    });
    throw err;
  } finally {
    client.release(broken);
  }
}

function scopeKey(s: DbScope | undefined): string {
  return s ? `${s.user}\u0000${s.brandId ?? ''}\u0000${s.link ?? ''}` : '\u0000\u0000';
}

async function apply(client: ScopedClient, s: DbScope | undefined): Promise<void> {
  const key = scopeKey(s);
  if (client.gsmScopeKey === key) return;
  // is_local = false: the setting lives for the session (survives BEGIN/COMMIT on this client);
  // every checkout re-applies it, so a value can never leak to the next borrower.
  await client.query(
    "SELECT set_config('app.user', $1, false), set_config('app.brand_id', $2, false), set_config('app.link', $3, false)",
    [s?.user ?? '', s?.brandId ?? '', s?.link ?? ''],
  );
  client.gsmScopeKey = key;
}

/**
 * A pg.Pool that applies the current scope to each client it hands out, including the clients
 * `pool.query()` borrows internally. A failure to apply the scope destroys the client.
 */
export class TenantPool extends pg.Pool {
  override connect(): Promise<pg.PoolClient>;
  override connect(
    callback: (
      err: Error | undefined,
      client: pg.PoolClient | undefined,
      done: (release?: unknown) => void,
    ) => void,
  ): void;
  override connect(
    callback?: (
      err: Error | undefined,
      client: pg.PoolClient | undefined,
      done: (release?: unknown) => void,
    ) => void,
  ): Promise<pg.PoolClient> | void {
    const scope = als.getStore();
    const snapshot = scope ? { ...scope } : undefined;
    if (scope?.pinned) {
      const pinned = scope.pinned as ScopedClient;
      // Re-apply: the scope may have been narrowed since the transaction began.
      const p = apply(pinned, snapshot).then(() => borrowed(pinned));
      if (!callback) return p;
      p.then(
        (c) => callback(undefined, c, () => undefined),
        (err: Error) => callback(err, undefined, () => undefined),
      );
      return;
    }
    const p = super.connect().then(async (client: ScopedClient) => {
      if (!client.gsmGuarded) {
        // A checked-out client whose server connection dies emits 'error'; the failing query
        // already rejects, so the event itself must not crash the process.
        client.on('error', () => undefined);
        client.gsmGuarded = true;
      }
      try {
        await apply(client, snapshot);
      } catch (err) {
        client.gsmScopeKey = undefined;
        client.release(err as Error);
        throw err;
      }
      return client;
    });
    if (!callback) return p;
    p.then(
      (c) => callback(undefined, c, (release?: unknown) => c.release(release as Error | boolean)),
      (err: Error) => callback(err, undefined, () => undefined),
    );
  }
}

/** The principal string RLS sees for a person or Claude acting for a person. */
export function principalOf(actor: { id: string; email?: string | undefined }): string {
  return (actor.email || actor.id).trim().toLowerCase();
}

/**
 * Run a service entry point as `actor`. Reuses the surrounding scope when it is already the
 * same principal (so a brand narrowing done earlier in the same tool call still applies).
 */
export function asActor<T>(
  actor: { id: string; email?: string | undefined },
  fn: () => Promise<T>,
): Promise<T> {
  const user = principalOf(actor);
  if (currentScope()?.user === user) return fn();
  return withScope({ user }, fn);
}
