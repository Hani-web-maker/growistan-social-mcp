import { randomUUID } from 'node:crypto';
import { withScope } from '../db/scope.js';
import type { Deps } from '../context.js';
import { platformAccess } from '../rules/access.js';
import {
  audit,
  getGlobalKill,
  markAccountError,
  one,
  type AccountRow,
  type BrandRow,
} from '../db/repo.js';
import {
  AdapterError,
  type PublishMediaItem,
  type PublishRequest,
  type PublishResult,
  type PublishContent,
} from '../adapters/types.js';
import type { Actor } from '../domain.js';
import type { Alerter } from '../lib/alerts.js';
import { ToolError } from '../lib/errors.js';
import { accessToken } from '../services/accounts.js';
import { ensureRendition, RenditionPending, requireMedia, variantFor } from '../services/media.js';
import { videoRulesForPost } from '../rules/validate.js';
import { refreshPostStatus, type TargetRow } from '../services/posts.js';

/**
 * Publishes due targets exactly once.
 *
 * - Claim: `FOR UPDATE SKIP LOCKED` + a lease (owner, until). Two workers never hold the same row.
 * - Fencing: every write checks `lease_owner = me`; a worker whose lease expired cannot overwrite.
 * - Crash recovery: an expired lease on a `publishing` row goes through adapter.reconcile, which
 *   uses the checkpoint saved before the irreversible call. Unknown outcome → needs_review.
 * - Retries: 2, 10, 30 minutes for temporary errors; none for auth/permission/content errors.
 * - Lateness: never start publishing more than 6 hours after the scheduled time (→ missed).
 *   A publish already under way (its checkpoint shows progress, e.g. a video uploaded and
 *   processing) is finished instead: the adapters bound their own processing time.
 * - Every checkpoint save also extends the lease, so a long chunked upload keeps its row.
 * - Videos: a rendition still converting defers the target (no attempt used); the conversion
 *   was queued when the post was created.
 */

/** A video rendition still converting: look again after this long. */
export const RENDITION_RECHECK_MS = 30_000;

export const RETRY_DELAYS_MS = [2 * 60_000, 10 * 60_000, 30 * 60_000];
export const MISSED_AFTER_MS = 6 * 3_600_000;
export const LEASE_MS = 10 * 60_000;
/** The RLS principal of the worker; with gsm_worker it only ever sees one brand at a time. */
export const WORKER_PRINCIPAL = 'system:worker';

/** Per-target fields handed to adapters when set (privacy, interactions and call_to_action are per platform). */
const OPTIONAL_CONTENT = [
  'title',
  'link',
  'first_comment',
  'alt_text',
  'privacy',
  'interactions',
  'call_to_action',
] as const;

/** The listed keys of `o` that hold a value (empty strings and nulls are left out). */
function present<K extends string>(o: Partial<Record<K, unknown>>, keys: readonly K[]) {
  return Object.fromEntries(keys.filter((k) => o[k]).map((k) => [k, o[k]]));
}
const PAUSE_RECHECK_MS = 60_000;

class LeaseLost extends Error {}

/**
 * The irreversible call has been made (or a post exists): from here on the attempt must be
 * finished, never started again, so the lateness rule no longer applies.
 */
export function committed(cp: Record<string, unknown>): boolean {
  return Boolean(cp.publish_call_at || cp.finished_at || cp.post_id || cp.post_urn || cp.media_id);
}

/**
 * The irreversible call was sent but its answer never arrived (a 5xx, a timeout, a lost
 * response, or a failed target retried by hand). Sending it again could post twice, so the
 * platform is asked first. Facebook videos are excluded: their finish call is safe to resend
 * (finishOnce treats "already published" as success).
 */
export function sentButUnconfirmed(cp: Record<string, unknown>): boolean {
  return (
    Boolean(cp.publish_call_at) &&
    !cp.finished_at &&
    !cp.post_id &&
    !cp.post_urn &&
    !cp.media_id &&
    !cp.video_id
  );
}

export class Publisher {
  readonly workerId = `worker:${randomUUID().slice(0, 8)}`;
  private readonly actor: Actor = { id: 'system:publisher', type: 'system' };

  constructor(
    private readonly deps: Deps,
    private readonly alert: Alerter,
  ) {}

  /** One scheduling pass. Returns how many targets were handled. */
  async tick(limit = this.deps.cfg.WORKER_CONCURRENCY): Promise<number> {
    let handled = await this.recoverExpired(limit);
    const claimed = await this.claim(limit);
    await Promise.all(claimed.map((t) => this.process(t)));
    handled += claimed.length;
    return handled;
  }

  private async claim(limit: number): Promise<TargetRow[]> {
    const now = this.deps.now();
    // SECURITY DEFINER entry point: the worker role cannot read other brands' rows directly.
    const r = await this.deps.db.query<TargetRow>(
      'SELECT * FROM worker_claim_due($1, $2, $3, $4)',
      [this.workerId, now, limit, new Date(now.getTime() + LEASE_MS)],
    );
    return r.rows;
  }

  private async update(t: TargetRow, sql: string, params: unknown[]): Promise<void> {
    const r = await this.deps.db.query(
      `UPDATE post_targets SET ${sql}, updated_at = now() WHERE id = $1 AND lease_owner = $2`,
      [t.id, this.workerId, ...params],
    );
    if (r.rowCount === 0) throw new LeaseLost();
  }

  private async mediaItems(t: TargetRow): Promise<PublishMediaItem[]> {
    const media = await requireMedia(this.deps, t.brand_id, t.content.media_ids);
    const items: PublishMediaItem[] = [];
    const storage = this.deps.storage;
    for (const m of media) {
      const variant = variantFor(m, t.platform, t.content.format, media.length);
      let r;
      try {
        r = await ensureRendition(this.deps, m, t.platform, variant);
      } catch (err) {
        if (err instanceof RenditionPending)
          throw new AdapterError('defer', err.message, err.fix, RENDITION_RECHECK_MS, err.code);
        throw err;
      }
      const key = r.storage_key;
      const coverKey = r.cover_key;
      items.push({
        mediaId: m.id,
        kind: m.kind,
        url: r.public_url,
        mime: r.mime,
        width: r.width,
        height: r.height,
        bytes: Number(r.bytes),
        ...(r.duration_ms ? { durationMs: r.duration_ms } : {}),
        ...(r.cover_url ? { coverUrl: r.cover_url } : {}),
        load: () => storage.getPublic(key),
        readRange: (start, end) => storage.getPublicRange(key, start, end),
        ...(coverKey ? { loadCover: () => storage.getPublic(coverKey) } : {}),
      });
    }
    return items;
  }

  private async request(t: TargetRow, account: AccountRow): Promise<PublishRequest> {
    const items = await this.mediaItems(t);
    const checkpoint = { ...t.checkpoint };
    return {
      account: {
        id: account.id,
        remoteId: account.remote_id,
        token: await accessToken(this.deps, account),
        meta: account.meta,
      },
      content: {
        caption: t.content.caption,
        ...(present(t.content, OPTIONAL_CONTENT) as Partial<PublishContent>),
        ...(items[0]?.kind === 'video'
          ? { format: videoRulesForPost(t.platform, t.content.format, items.length).format }
          : {}),
      },
      media: items,
      checkpoint,
      attemptStartedAt: t.attempt_started_at ?? this.deps.now(),
      saveCheckpoint: async (patch) => {
        Object.assign(checkpoint, patch);
        await this.update(t, 'checkpoint = checkpoint || $3::jsonb, lease_until = $4', [
          JSON.stringify(patch),
          new Date(this.deps.now().getTime() + LEASE_MS),
        ]);
      },
    };
  }

  /** Publish one claimed target, inside that target's brand scope (RLS sees only that brand). */
  process(t: TargetRow): Promise<void> {
    return withScope({ user: WORKER_PRINCIPAL, brandId: t.brand_id }, () => this.processScoped(t));
  }

  private async processScoped(t: TargetRow): Promise<void> {
    const log = this.deps.log.child({ target: t.id, platform: t.platform });
    try {
      const now = this.deps.now();
      if (
        !committed(t.checkpoint) &&
        t.scheduled_at &&
        now.getTime() - t.scheduled_at.getTime() > MISSED_AFTER_MS
      ) {
        await this.finishFailed(
          t,
          'missed',
          'missed',
          'Not published: it was more than 6 hours past the scheduled time.',
          'Create a new post, or call retry_post to publish it now.',
        );
        return;
      }
      const brand = (await one<BrandRow>(this.deps.db, 'SELECT * FROM brands WHERE id = $1', [
        t.brand_id,
      ]))!;
      const kill = await getGlobalKill(this.deps.db, this.deps.cfg.GLOBAL_KILL_SWITCH);
      if (kill.on || brand.paused) {
        await this.update(
          t,
          "status = 'scheduled', lease_owner = NULL, lease_until = NULL, next_attempt_at = $3",
          [new Date(now.getTime() + PAUSE_RECHECK_MS)],
        );
        return;
      }
      const account = await one<AccountRow>(
        this.deps.db,
        'SELECT * FROM accounts WHERE brand_id = $1 AND id = $2',
        [t.brand_id, t.account_id],
      );
      if (!account || account.status !== 'active') {
        await this.finishFailed(
          t,
          'failed',
          'account_needs_reconnect',
          `The ${t.platform} account needs to be reconnected.`,
          `get_connect_link for ${t.platform}, then retry_post.`,
        );
        return;
      }
      const access = platformAccess(this.deps.cfg, t.platform);
      if (access.access === 'awaiting_api_approval') {
        await this.finishFailed(
          t,
          'failed',
          'awaiting_api_approval',
          `${t.platform} is waiting for the platform's API approval (${access.issue_url}).`,
          `Once an admin sets ${access.go_live} on the server, retry_post.`,
        );
        return;
      }
      const adapter = access.access === 'disabled' ? undefined : this.deps.adapters.get(t.platform);
      if (!adapter) {
        await this.finishFailed(
          t,
          'failed',
          'platform_disabled',
          `Publishing to ${t.platform} is disabled on this server.`,
          'Contact an admin.',
        );
        return;
      }
      const req = await this.request(t, account);
      if (sentButUnconfirmed(req.checkpoint)) {
        const outcome = await adapter.reconcile(req);
        if (outcome.state === 'published') {
          await this.finishPublished(t, account, outcome.result, req.checkpoint);
          log.warn('an earlier attempt had published it; not sending again');
          return;
        }
        if (outcome.state === 'unknown') {
          await this.finishFailed(
            t,
            'needs_review',
            'outcome_unknown',
            `An earlier attempt may have published this. ${outcome.reason}`,
            'Check the platform. If the post is not there, call retry_post with confirm_not_published: true.',
          );
          return;
        }
        // Definitely not live: safe to send again.
        await req.saveCheckpoint({ publish_call_at: null });
      }
      const result = await adapter.publish(req);
      await this.finishPublished(t, account, result, req.checkpoint);
      log.info({ url: result.url }, 'published');
    } catch (err) {
      if (err instanceof LeaseLost) {
        log.warn('lease lost; another worker owns this target now');
        return;
      }
      await this.handleError(t, err).catch((e: unknown) =>
        log.error({ err: e }, 'could not record publish error'),
      );
    }
  }

  private async finishPublished(
    t: TargetRow,
    account: AccountRow,
    result: PublishResult,
    checkpoint: Record<string, unknown>,
  ): Promise<void> {
    const now = this.deps.now();
    const cp = { ...checkpoint, ...(result.warnings?.length ? { warnings: result.warnings } : {}) };
    await this.update(
      t,
      "status = 'published', remote_id = $3, remote_url = $4, published_at = $5, lease_owner = NULL, lease_until = NULL, next_attempt_at = NULL, error_code = NULL, error_message = NULL, error_fix = NULL, checkpoint = $6",
      [result.remoteId, result.url ?? null, now, JSON.stringify(cp)],
    );
    await this.deps.db.query(
      'UPDATE accounts SET last_published_at = $2, updated_at = now() WHERE id = $1',
      [account.id, now],
    );
    await refreshPostStatus(this.deps.db, t.brand_id, t.post_id);
    await audit(this.deps.db, {
      brandId: t.brand_id,
      actor: this.actor,
      action: 'post.publish',
      target: t.id,
      result: 'ok',
      detail: {
        platform: t.platform,
        remote_id: result.remoteId,
        url: result.url,
        warnings: result.warnings,
      },
    });
  }

  private async finishFailed(
    t: TargetRow,
    status: 'failed' | 'missed' | 'needs_review',
    code: string,
    message: string,
    fix: string,
  ): Promise<void> {
    await this.update(
      t,
      'status = $3, error_code = $4, error_message = $5, error_fix = $6, lease_owner = NULL, lease_until = NULL, next_attempt_at = NULL',
      [status, code, message.slice(0, 2000), fix.slice(0, 1000)],
    );
    await refreshPostStatus(this.deps.db, t.brand_id, t.post_id);
    await audit(this.deps.db, {
      brandId: t.brand_id,
      actor: this.actor,
      action: 'post.publish',
      target: t.id,
      result: 'error',
      detail: { platform: t.platform, status, code, message },
    });
    await this.alert(
      `${t.platform} post ${status}`,
      `${message}\nFix: ${fix}\nTarget ${t.id} (post ${t.post_id}).`,
      { target: t.id },
    );
  }

  private async handleError(t: TargetRow, err: unknown): Promise<void> {
    const now = this.deps.now();
    let e: AdapterError;
    if (err instanceof AdapterError) e = err;
    else if (err instanceof ToolError)
      e = new AdapterError(
        'invalid',
        err.message,
        err.fix ?? 'Fix the post and retry_post.',
        undefined,
        err.code,
      );
    else
      e = new AdapterError(
        'retryable',
        `Internal error: ${(err as Error).message}`,
        'Will retry automatically.',
      );

    if (e.kind === 'defer' || e.kind === 'rate_limited') {
      const at = new Date(now.getTime() + (e.retryAfterMs ?? 60_000));
      await this.update(
        t,
        "status = 'retry_wait', next_attempt_at = $3, error_code = $4, error_message = $5, error_fix = $6, lease_owner = NULL, lease_until = NULL",
        [at, e.code ?? e.kind, e.message, e.fix],
      );
      await refreshPostStatus(this.deps.db, t.brand_id, t.post_id);
      return;
    }
    if (e.kind === 'retryable') {
      const attempts = t.attempts + 1;
      if (attempts <= RETRY_DELAYS_MS.length) {
        const at = new Date(now.getTime() + RETRY_DELAYS_MS[attempts - 1]!);
        await this.update(
          t,
          "status = 'retry_wait', attempts = $3, next_attempt_at = $4, error_code = $5, error_message = $6, error_fix = $7, lease_owner = NULL, lease_until = NULL",
          [
            attempts,
            at,
            e.code ?? 'retryable',
            e.message,
            `Retrying automatically at ${at.toISOString()}.`,
          ],
        );
        await refreshPostStatus(this.deps.db, t.brand_id, t.post_id);
        await audit(this.deps.db, {
          brandId: t.brand_id,
          actor: this.actor,
          action: 'post.publish',
          target: t.id,
          result: 'error',
          detail: { platform: t.platform, retry_at: at, attempt: attempts, message: e.message },
        });
        return;
      }
      await this.update(t, 'attempts = $3', [attempts]);
      await this.finishFailed(
        t,
        'failed',
        e.code ?? 'retries_exhausted',
        `${e.message} (gave up after ${attempts} attempts)`,
        'Check the platform status, then retry_post.',
      );
      return;
    }
    if (e.needsReconnect) {
      await markAccountError(this.deps.db, t.brand_id, t.account_id, e.message, true);
    }
    await this.finishFailed(t, 'failed', e.code ?? e.kind, e.message, e.fix);
  }

  /** Targets whose worker died mid-publish: find out what happened before doing anything. */
  async recoverExpired(limit: number): Promise<number> {
    const now = this.deps.now();
    const r = await this.deps.db.query<TargetRow>(
      'SELECT * FROM worker_claim_expired($1, $2, $3, $4)',
      [this.workerId, now, limit, new Date(now.getTime() + LEASE_MS)],
    );
    for (const t of r.rows) {
      await withScope({ user: WORKER_PRINCIPAL, brandId: t.brand_id }, () =>
        this.reconcileScoped(t, now),
      );
    }
    return r.rows.length;
  }

  private async reconcileScoped(t: TargetRow, now: Date): Promise<void> {
    const log = this.deps.log.child({ target: t.id, platform: t.platform });
    try {
      const account = await one<AccountRow>(
        this.deps.db,
        'SELECT * FROM accounts WHERE brand_id = $1 AND id = $2',
        [t.brand_id, t.account_id],
      );
      const adapter = this.deps.adapters.get(t.platform);
      if (!account || !adapter) {
        await this.finishFailed(
          t,
          'needs_review',
          'reconcile_impossible',
          'The server stopped mid-publish and the account/platform is gone, so we cannot check.',
          'Check the platform by hand.',
        );
        return;
      }
      const outcome = await adapter.reconcile(await this.request(t, account));
      if (outcome.state === 'published') {
        await this.finishPublished(t, account, outcome.result, t.checkpoint);
      } else if (outcome.state === 'not_published') {
        await this.update(
          t,
          "status = 'retry_wait', attempts = attempts + 1, next_attempt_at = $3, lease_owner = NULL, lease_until = NULL",
          [now],
        );
        await refreshPostStatus(this.deps.db, t.brand_id, t.post_id);
      } else {
        await this.finishFailed(
          t,
          'needs_review',
          'outcome_unknown',
          `The server stopped mid-publish. ${outcome.reason}`,
          'Check the platform. If the post is not there, call retry_post with confirm_not_published: true.',
        );
      }
      log.warn({ outcome: outcome.state }, 'reconciled an interrupted publish');
    } catch (err) {
      if (err instanceof LeaseLost) return;
      log.error({ err }, 'reconcile failed; will try again');
      await this.deps.db.query(
        'UPDATE post_targets SET lease_owner = NULL, lease_until = $3 WHERE id = $1 AND lease_owner = $2',
        [t.id, this.workerId, new Date(now.getTime() + 2 * 60_000)],
      );
    }
  }
}
