import type pg from 'pg';
import { currentScope, TenantPool } from './scope.js';

export type Db = pg.Pool;
export type DbClient = pg.PoolClient | pg.Pool;

export function createPool(databaseUrl: string): Db {
  const pool = new TenantPool({
    connectionString: databaseUrl,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 30_000,
    application_name: 'growistan-social-mcp',
  });
  // An idle client that loses its connection is removed by pg; without a listener the
  // 'error' event would crash the process. bootstrap() adds a logging listener too.
  pool.on('error', () => undefined);
  return pool;
}

let savepoints = 0;

/**
 * Run `fn` in a transaction; rolls back on any thrown error. Inside `inOneTransaction` it is a
 * savepoint on the pinned client instead, so the outer transaction stays in charge.
 */
export async function tx<T>(db: Db, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const pinned = currentScope()?.pinned;
  if (pinned) {
    const sp = `gsm_sp_${(savepoints = (savepoints + 1) % 1_000_000)}`;
    const client = await db.connect();
    await client.query(`SAVEPOINT ${sp}`);
    try {
      const out = await fn(client);
      await client.query(`RELEASE SAVEPOINT ${sp}`);
      return out;
    } catch (err) {
      await client.query(`ROLLBACK TO SAVEPOINT ${sp}`).catch(() => undefined);
      throw err;
    }
  }
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
