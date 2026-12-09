import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Deps } from '../context.js';
import { one } from '../db/repo.js';
import { withScope } from '../db/scope.js';
import { ToolError } from '../lib/errors.js';
import { extractCover, transcodeVideo, type VideoJobLimits } from '../media/video.js';
import { videoRulesFor } from '../rules/platforms.js';
import type { MediaRow, RenditionRow } from '../services/media.js';
import { WORKER_PRINCIPAL } from './publisher.js';

/**
 * Makes pending video renditions (design: docs/design/video.md). Runs beside the publisher in
 * the worker process; ffmpeg runs in a child process, so publishing is never blocked.
 *
 * - Claim with a lease (worker_claim_renditions); a crashed job is picked up again when the
 *   lease ends; after MAX_ATTEMPTS claims the rendition fails for good.
 * - Content problems (unreadable file, too long, cannot fit the size limit) fail at once with
 *   the reason; infrastructure problems (storage, disk) release the lease and retry.
 * - Every write is fenced on lease_owner, so a job whose lease expired cannot overwrite.
 */

export const MAX_ATTEMPTS = 3;
const RETRY_AFTER_MS = 2 * 60_000;

export class RenditionWorker {
  readonly workerId = `video:${randomUUID().slice(0, 8)}`;

  constructor(private readonly deps: Deps) {}

  private limits(): VideoJobLimits {
    const c = this.deps.cfg;
    return {
      timeoutMs: c.VIDEO_TIMEOUT_MS,
      threads: c.VIDEO_THREADS,
      memoryBytes: c.VIDEO_MEMORY_MB * 1024 * 1024,
      maxOutputBytes: c.MEDIA_MAX_VIDEO_BYTES * 2,
    };
  }

  /** Claim and make up to VIDEO_CONCURRENCY renditions. Returns how many were handled. */
  async tick(): Promise<number> {
    const now = this.deps.now();
    const lease = new Date(now.getTime() + this.deps.cfg.VIDEO_TIMEOUT_MS + 5 * 60_000);
    const r = await this.deps.db.query<RenditionRow>(
      'SELECT * FROM worker_claim_renditions($1, $2, $3, $4, $5)',
      [this.workerId, now, this.deps.cfg.VIDEO_CONCURRENCY, lease, MAX_ATTEMPTS],
    );
    await Promise.all(
      r.rows.map((row) =>
        withScope({ user: WORKER_PRINCIPAL, brandId: row.brand_id }, () => this.make(row)),
      ),
    );
    return r.rows.length;
  }

  private async make(r: RenditionRow): Promise<void> {
    const log = this.deps.log.child({ rendition: r.id, platform: r.platform, variant: r.variant });
    const dir = await mkdtemp(join(this.deps.cfg.VIDEO_TMP_DIR ?? tmpdir(), 'gsm-video-'));
    try {
      const m = await one<MediaRow>(
        this.deps.db,
        'SELECT * FROM media WHERE id = $1 AND brand_id = $2',
        [r.media_id, r.brand_id],
      );
      if (!m) {
        await this.fail(r, 'media_not_found', 'The original media was deleted.');
        return;
      }
      const input = join(dir, 'in');
      await this.deps.storage.getPrivateToFile(m.storage_key, input);
      const limits = this.limits();
      const started = Date.now();
      const out = await transcodeVideo(dir, input, videoRulesFor(r.platform, r.variant), limits);
      const cover = await extractCover(dir, out.path, out.probe.durationMs, undefined, limits);
      const id = randomUUID();
      const key = `r/${id}.mp4`;
      const coverKey = `r/${id}-cover.jpg`;
      const url = await this.deps.storage.putPublicFile(key, out.path, 'video/mp4');
      const coverUrl = await this.deps.storage.putPublicFile(coverKey, cover, 'image/jpeg');
      const done = await this.deps.db.query(
        `UPDATE media_renditions SET status = 'ready', storage_key = $3, public_url = $4,
                mime = 'video/mp4', width = $5, height = $6, bytes = $7, duration_ms = $8,
                sha256 = $9, cover_key = $10, cover_url = $11, changes = $12,
                error_code = NULL, error_message = NULL, lease_owner = NULL, lease_until = NULL,
                updated_at = now()
          WHERE id = $1 AND lease_owner = $2 AND status = 'pending'`,
        [
          r.id,
          this.workerId,
          key,
          url,
          out.probe.width,
          out.probe.height,
          out.bytes,
          out.probe.durationMs,
          out.sha256,
          coverKey,
          coverUrl,
          JSON.stringify(out.plan.changes),
        ],
      );
      if (done.rowCount === 0) {
        // Lost the lease: someone else owns the row now. Drop our files.
        await this.deps.storage.deletePublic(key).catch(() => undefined);
        await this.deps.storage.deletePublic(coverKey).catch(() => undefined);
        log.warn('video rendition lease lost');
        return;
      }
      await this.deps.db.query("SELECT pg_notify('gsm_due', '')");
      log.info({ ms: Date.now() - started, bytes: out.bytes }, 'video rendition ready');
    } catch (err) {
      if (err instanceof ToolError) {
        await this.fail(r, err.code, err.message);
        log.warn({ code: err.code }, 'video rendition failed');
        return;
      }
      log.error({ err }, 'video rendition error; will retry');
      await this.deps.db.query(
        `UPDATE media_renditions SET lease_owner = NULL, lease_until = $3, error_message = $4, updated_at = now()
          WHERE id = $1 AND lease_owner = $2`,
        [
          r.id,
          this.workerId,
          new Date(this.deps.now().getTime() + RETRY_AFTER_MS),
          `Temporary error, retrying: ${(err as Error).message}`.slice(0, 500),
        ],
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  private async fail(r: RenditionRow, code: string, message: string): Promise<void> {
    await this.deps.db.query(
      `UPDATE media_renditions SET status = 'failed', error_code = $3, error_message = $4,
              lease_owner = NULL, lease_until = NULL, updated_at = now()
        WHERE id = $1 AND lease_owner = $2`,
      [r.id, this.workerId, code, message.slice(0, 1000)],
    );
    await this.deps.db.query("SELECT pg_notify('gsm_due', '')");
  }
}
