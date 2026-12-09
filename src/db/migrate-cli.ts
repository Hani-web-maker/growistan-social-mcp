import pg from 'pg';
import { loadConfig } from '../config.js';
import { migrate, provisionRoles } from './migrate.js';

/**
 * One-shot, run as the database owner before the app and worker start (compose service
 * `migrate`). The long-running processes never get the owner's credentials.
 *   MIGRATE_DATABASE_URL  owner connection (required)
 *   DATABASE_URL          gsm_app connection (its password is set on the role)
 *   WORKER_DATABASE_URL   gsm_worker connection (its password is set on the role)
 */
const cfg = loadConfig();
const ownerUrl = process.env.MIGRATE_DATABASE_URL;
if (!ownerUrl) {
  process.stderr.write('MIGRATE_DATABASE_URL is required (the database owner connection).\n');
  process.exit(2);
}
const db = new pg.Pool({ connectionString: ownerUrl, max: 2 });
try {
  const applied = await migrate(db);
  await provisionRoles(db, {
    appUrl: cfg.DATABASE_URL,
    workerUrl: process.env.WORKER_DATABASE_URL,
    admins: cfg.ALLOWED_GOOGLE_EMAILS,
  });
  process.stdout.write(
    `Migrations applied: ${applied.length ? applied.join(', ') : 'none'}. Roles and admins provisioned.\n`,
  );
  await db.end();
} catch (err) {
  process.stderr.write(`${(err as Error).message}\n`);
  await db.end();
  process.exit(1);
}
