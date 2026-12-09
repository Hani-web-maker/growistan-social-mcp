import type { Caller, Deps } from '../context.js';
import { AdapterError, type MetricsSnapshot, type PublishedRef } from '../adapters/types.js';
import { many, one, type AccountRow } from '../db/repo.js';
import { asActor, withScope } from '../db/scope.js';
import { ToolError } from '../lib/errors.js';
import { videoRulesForPost } from '../rules/validate.js';
import { accessToken } from './accounts.js';
import { loadPost, type TargetRow } from './posts.js';

/**
 * Post metrics (#16). The worker reads each published target at 1 h, 24 h and 7 d after it
 * went live and stores one row per window; get_metrics shows them (and can read live values).
 * A platform without metrics gets one `not_supported` row with the reason, never retried.
 * Design: docs/design/metrics-delete.md
 */

export const WINDOWS = ['1h', '24h', '7d'] as const;
export type MetricsWindow = (typeof WINDOWS)[number];
const WORKER = 'system:worker';

interface SnapshotRow {
  target_id: string;
  window_label: string;
  status: 'ok' | 'error' | 'not_supported';
  metrics: MetricsSnapshot | Record<string, never>;
  error: string | null;
  captured_at: Date;
  due_at: Date | null;
}

/** The kind/format a published target was posted as (metric names differ by kind). */
async function refFor(deps: Deps, t: TargetRow): Promise<PublishedRef> {
  const ids = t.content.media_ids;
  if (!ids.length) return { remoteId: t.remote_id!, kind: 'text' };
  const first = await one<{ kind: 'image' | 'video' }>(
    deps.db,
    'SELECT kind FROM media WHERE id = $1 AND brand_id = $2',
    [ids[0], t.brand_id],
  );
  if (first?.kind !== 'video') return { remoteId: t.remote_id!, kind: 'image' };
  const format = videoRulesForPost(t.platform, t.content.format, ids.length).format;
  return { remoteId: t.remote_id!, kind: 'video', format };
}

type Reading =
  | { status: 'ok'; metrics: MetricsSnapshot }
  | { status: 'not_supported'; reason: string; docUrl: string }
  | { status: 'error'; message: string };

async function read(deps: Deps, t: TargetRow): Promise<Reading> {
  const adapter = deps.adapters.get(t.platform);
  if (!adapter)
    return { status: 'error', message: `Publishing to ${t.platform} is disabled on this server.` };
  const cap = adapter.capabilities.metrics;
  if (!cap.supported || !adapter.getMetrics)
    return {
      status: 'not_supported',
      reason: cap.supported ? 'No metrics reader.' : cap.reason,
      docUrl: cap.supported ? '' : cap.docUrl,
    };
  const account = await one<AccountRow>(
    deps.db,
    'SELECT * FROM accounts WHERE brand_id = $1 AND id = $2',
    [t.brand_id, t.account_id],
  );
  if (!account || account.status !== 'active')
    return { status: 'error', message: `The ${t.platform} account needs to be reconnected.` };
  try {
    const metrics = await adapter.getMetrics(
      {
        id: account.id,
        remoteId: account.remote_id,
        token: await accessToken(deps, account),
        meta: account.meta,
      },
      await refFor(deps, t),
    );
    return { status: 'ok', metrics };
  } catch (err) {
    if (err instanceof AdapterError || err instanceof ToolError)
      return { status: 'error', message: err.message };
    throw err;
  }
}

/** Worker: read the metrics windows that are due. Returns how many were handled. */
export async function collectDueMetrics(deps: Deps, limit = 20): Promise<number> {
  const due = await many<{
    target_id: string;
    brand_id: string;
    window_label: MetricsWindow;
    due_at: Date;
  }>(deps.db, 'SELECT * FROM worker_metrics_due($1, $2)', [deps.now(), limit]);
  for (const d of due) await readAndStore(deps, d.brand_id, d.target_id, d.window_label, d.due_at);
  return due.length;
}

/**
 * Metrics backfill (#36): published posts older than the 30-day reading window that never got a
 * 7-day reading get one 'lifetime' reading (current totals). Runs hourly in small batches so it
 * never competes with publishing or the platforms' rate limits.
 */
export async function backfillMetrics(deps: Deps, limit = 20): Promise<number> {
  const due = await many<{ target_id: string; brand_id: string }>(
    deps.db,
    'SELECT * FROM worker_metrics_backfill_due($1, $2)',
    [deps.now(), limit],
  );
  for (const d of due) await readAndStore(deps, d.brand_id, d.target_id, 'lifetime', null);
  return due.length;
}

async function readAndStore(
  deps: Deps,
  brandId: string,
  targetId: string,
  window: MetricsWindow | 'lifetime',
  dueAt: Date | null,
): Promise<void> {
  await withScope({ user: WORKER, brandId }, async () => {
    const t = await one<TargetRow>(
      deps.db,
      "SELECT * FROM post_targets WHERE id = $1 AND brand_id = $2 AND status = 'published'",
      [targetId, brandId],
    );
    if (!t) return;
    const r = await read(deps, t);
    const metrics =
      r.status === 'ok'
        ? r.metrics
        : r.status === 'not_supported'
          ? { reason: r.reason, doc_url: r.docUrl }
          : {};
    const conflict =
      window === 'lifetime'
        ? `ON CONFLICT (target_id) WHERE target_id IS NOT NULL AND window_label = 'lifetime'`
        : `ON CONFLICT (target_id, window_label)
             WHERE target_id IS NOT NULL AND window_label IN ('1h', '24h', '7d')`;
    await deps.db.query(
      `INSERT INTO metrics_snapshots (brand_id, target_id, account_id, captured_at, window_label, metrics, status, error, due_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ${conflict}
       DO UPDATE SET captured_at = EXCLUDED.captured_at, metrics = EXCLUDED.metrics,
                     status = EXCLUDED.status, error = EXCLUDED.error,
                     attempts = metrics_snapshots.attempts + 1`,
      [
        t.brand_id,
        t.id,
        t.account_id,
        deps.now(),
        window,
        JSON.stringify(metrics),
        r.status,
        r.status === 'error' ? r.message.slice(0, 1000) : null,
        dueAt,
      ],
    );
  });
}

function snapshotView(s: SnapshotRow | undefined): Record<string, unknown> | null {
  if (!s) return null;
  if (s.status === 'error')
    return { status: 'error', error: s.error, at: s.captured_at.toISOString() };
  const { raw, ...fields } = s.metrics as MetricsSnapshot;
  return {
    ...fields,
    raw,
    captured_at: s.captured_at.toISOString(),
    ...(s.due_at && s.captured_at.getTime() - s.due_at.getTime() > 3_600_000
      ? { late_by_minutes: Math.round((s.captured_at.getTime() - s.due_at.getTime()) / 60_000) }
      : {}),
  };
}

/** get_metrics: stored readings per window for each published target, optionally live now. */
export async function getPostMetrics(
  deps: Deps,
  caller: Caller,
  input: { post_id: string; live?: boolean | undefined },
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const { post, targets } = await loadPost(deps, deps.db, caller.brandAccess, input.post_id);
    const snaps = await many<SnapshotRow>(
      deps.db,
      `SELECT target_id, window_label, status, metrics, error, captured_at, due_at
         FROM metrics_snapshots WHERE brand_id = $1 AND target_id = ANY($2::uuid[])`,
      [post.brand_id, targets.map((t) => t.id)],
    );
    const out: Record<string, unknown>[] = [];
    for (const t of targets) {
      if (t.status !== 'published' && t.status !== 'deleted') {
        out.push({ platform: t.platform, status: t.status, metrics: null, note: 'Not published.' });
        continue;
      }
      const adapter = deps.adapters.get(t.platform);
      const cap = adapter?.capabilities.metrics;
      if (cap && !cap.supported) {
        out.push({
          platform: t.platform,
          status: t.status,
          url: t.remote_url,
          error: {
            code: 'not_supported_by_platform',
            message: cap.reason,
            doc_url: cap.docUrl,
          },
        });
        continue;
      }
      const mine = snaps.filter((s) => s.target_id === t.id);
      const windows: Record<string, unknown> = Object.fromEntries(
        WINDOWS.map((w) => [w, snapshotView(mine.find((s) => s.window_label === w))]),
      );
      const lifetime = mine.find((s) => s.window_label === 'lifetime');
      if (lifetime) windows.lifetime = snapshotView(lifetime);
      const entry: Record<string, unknown> = {
        platform: t.platform,
        status: t.status,
        url: t.remote_url,
        published_at: t.published_at?.toISOString() ?? null,
        windows,
      };
      if (input.live && t.status === 'published') {
        const r = await read(deps, t);
        entry.live =
          r.status === 'ok'
            ? { ...r.metrics, read_at: deps.now().toISOString() }
            : r.status === 'error'
              ? { error: r.message }
              : null;
      }
      out.push(entry);
    }
    return { post_id: post.id, targets: out };
  });
}
