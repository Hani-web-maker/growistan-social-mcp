import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Db } from './pool.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('./migrations/', import.meta.url));
/** Arbitrary constant: serialises concurrent migrators (server and worker starting together). */
const LOCK_ID = 727_150_001;

export async function migrate(db: Db, dir = MIGRATIONS_DIR): Promise<string[]> {
  const client = await db.connect();
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
    await client.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const done = new Set(
      (await client.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map(
        (r) => r.name,
      ),
    );
    const files = readdirSync(dir)
      .filter((f) => /^\d{3}_.+\.sql$/.test(f))
      .sort();
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = readFileSync(`${dir}/${file}`, 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
        await client.query('COMMIT');
        applied.push(file);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`, { cause: err });
      }
    }
    return applied;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]).catch(() => undefined);
    client.release();
  }
}

export const APP_ROLE = 'gsm_app';
export const WORKER_ROLE = 'gsm_worker';

/**
 * Run as the table owner after `migrate`: give the two runtime roles their login passwords
 * (taken from their connection URLs, so each secret exists in exactly one place) and sync
 * agency admins from ALLOWED_GOOGLE_EMAILS (the environment is the source of truth for admins).
 */
export async function provisionRoles(
  owner: Db,
  opts: { appUrl: string; workerUrl?: string | undefined; admins: string[] },
): Promise<void> {
  const client = await owner.connect();
  try {
    for (const [url, role] of [
      [opts.appUrl, APP_ROLE],
      [opts.workerUrl, WORKER_ROLE],
    ] as const) {
      if (!url) continue;
      const u = new URL(url);
      const user = decodeURIComponent(u.username);
      if (user !== role) {
        throw new Error(
          `The connection URL for the ${role} role must use the user "${role}", not "${user}".`,
        );
      }
      const password = decodeURIComponent(u.password);
      if (password.length < 16)
        throw new Error(`The ${role} password must be at least 16 characters.`);
      await client.query(`ALTER ROLE ${role} LOGIN PASSWORD ${client.escapeLiteral(password)}`);
    }
    const admins = [...new Set(opts.admins.map((e) => e.trim().toLowerCase()).filter(Boolean))];
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO users (email, is_admin, created_by)
       SELECT e, true, 'env:ALLOWED_GOOGLE_EMAILS' FROM unnest($1::text[]) AS e
       ON CONFLICT (email) DO UPDATE SET is_admin = true, disabled_at = NULL`,
      [admins],
    );
    await client.query(
      'UPDATE users SET is_admin = false WHERE is_admin AND NOT (email = ANY($1::text[]))',
      [admins],
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
