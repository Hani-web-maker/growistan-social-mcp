import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Deps } from '../context.js';
import { one } from '../db/repo.js';

/**
 * Operations (issue #43): a cross-brand snapshot of counts (no names, captions or tokens),
 * the worker heartbeat, and the readiness check. Design: docs/design/agency.md
 */

export interface OpsSnapshot {
  brands: number;
  brands_paused: number;
  targets: Record<string, number>;
  overdue: number;
  published_24h: number;
  failed_24h: number;
  accounts: Record<string, number>;
  tokens_expiring_7d: number;
  approvals_pending: number;
  approval_emails_failing: number;
  inbox_needs_reply: number;
  replies_failed: number;
  engagement_sync_errors: number;
  studio_jobs: Record<string, number>;
  worker_heartbeat: string | null;
  kill_switch: boolean | null;
  migrations: string[];
}

export async function opsSnapshot(deps: Pick<Deps, 'db' | 'now'>): Promise<OpsSnapshot> {
  const row = await one<{ s: OpsSnapshot }>(deps.db, 'SELECT ops_snapshot($1) AS s', [deps.now()]);
  return row!.s;
}

/** Seconds since the worker last finished a loop, or null if it never ran. */
export function heartbeatAge(s: OpsSnapshot, now: Date): number | null {
  if (!s.worker_heartbeat) return null;
  return Math.max(0, Math.round((now.getTime() - new Date(s.worker_heartbeat).getTime()) / 1000));
}

/** Written by the worker at the end of every loop. */
export async function beat(deps: Pick<Deps, 'db' | 'now'>): Promise<void> {
  await deps.db.query(
    `INSERT INTO settings (key, value, updated_by) VALUES ('worker_heartbeat', $1, 'system:worker')
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`,
    [JSON.stringify({ at: deps.now().toISOString() })],
  );
}

const MIGRATIONS_DIR = fileURLToPath(new URL('../db/migrations/', import.meta.url));

/** Migration files shipped with this build. */
export function shippedMigrations(dir = MIGRATIONS_DIR): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
}

/** The worker counts as stale after this long without a loop (it loops every few seconds). */
export const WORKER_STALE_S = 300;

export interface Readiness {
  ready: boolean;
  checks: Record<string, boolean>;
  pending_migrations: string[];
  worker_heartbeat_age_s: number | null;
}

/**
 * Ready to take traffic: database, storage and Redis answer and every migration in this build
 * is applied. The worker's heartbeat is reported but does not make the web app unready.
 */
export async function readiness(
  deps: Pick<Deps, 'db' | 'now' | 'storage'>,
  redisPing?: () => Promise<boolean>,
): Promise<Readiness> {
  const checks: Record<string, boolean> = {};
  let snap: OpsSnapshot | null = null;
  try {
    snap = await opsSnapshot(deps);
    checks.db = true;
  } catch {
    checks.db = false;
  }
  checks.storage = await deps.storage.healthy().catch(() => false);
  if (redisPing) checks.redis = await redisPing().catch(() => false);
  const applied = new Set(snap?.migrations ?? []);
  const pending = snap ? shippedMigrations().filter((m) => !applied.has(m)) : [];
  checks.migrations = snap !== null && pending.length === 0;
  return {
    ready: Object.values(checks).every(Boolean),
    checks,
    pending_migrations: pending,
    worker_heartbeat_age_s: snap ? heartbeatAge(snap, deps.now()) : null,
  };
}
