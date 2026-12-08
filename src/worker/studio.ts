import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller, Deps } from '../context.js';
import { FOLDER_MIME, type DriveFile } from '../connect/google.js';
import { tx } from '../db/pool.js';
import { audit, one } from '../db/repo.js';
import { withScope } from '../db/scope.js';
import { ToolError } from '../lib/errors.js';
import type { VideoJobLimits } from '../media/video.js';
import { audioFormatOf } from '../studio/audio.js';
import { paletteFor } from '../studio/color.js';
import { autoTags, mergeTags } from '../studio/tags.js';
import { renderVideo } from '../studio/video-render.js';
import { planVideo } from '../studio/video-spec.js';
import { driveFor, storeOne, type MediaRow } from '../services/media.js';
import type { DriveImportSpec, JobRow, VideoJobSpec } from '../services/studio.js';
import { WORKER_PRINCIPAL } from './publisher.js';

/**
 * Runs studio jobs (design: docs/design/studio.md): make_video renders and Drive folder
 * imports. Same rules as video renditions: claimed with a lease, every write fenced on
 * lease_owner, content problems fail the job at once with the reason, infrastructure problems
 * release it for a retry, and after MAX_ATTEMPTS claims it fails for good.
 */

export const MAX_ATTEMPTS = 3;
const RETRY_AFTER_MS = 2 * 60_000;
/** Drive import extends its lease as it goes; a stuck import is retried after this. */
const IMPORT_LEASE_MS = 10 * 60_000;
const MAX_FOLDERS = 200;
/** Google Docs, Sheets, Slides, Forms, shortcuts: Drive's own types, not downloadable files. */
const GOOGLE_NATIVE = 'application/vnd.google-apps.';

class LeaseLost extends Error {}

const STUDIO_CALLER: Caller = {
  actor: { id: 'system:studio', type: 'system' },
  brandAccess: 'all',
};

export class StudioWorker {
  readonly workerId = `studio:${randomUUID().slice(0, 8)}`;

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

  /** Claim and run up to VIDEO_CONCURRENCY jobs. Returns how many were handled. */
  async tick(): Promise<number> {
    const now = this.deps.now();
    const lease = new Date(
      now.getTime() + Math.max(this.deps.cfg.VIDEO_TIMEOUT_MS + 5 * 60_000, IMPORT_LEASE_MS),
    );
    const r = await this.deps.db.query<JobRow>(
      'SELECT * FROM worker_claim_studio_jobs($1, $2, $3, $4, $5)',
      [this.workerId, now, this.deps.cfg.VIDEO_CONCURRENCY, lease, MAX_ATTEMPTS],
    );
    await Promise.all(
      r.rows.map((job) =>
        withScope({ user: WORKER_PRINCIPAL, brandId: job.brand_id }, () => this.run(job)),
      ),
    );
    return r.rows.length;
  }

  private async run(job: JobRow): Promise<void> {
    const log = this.deps.log.child({ job: job.id, kind: job.kind });
    const dir = await mkdtemp(join(this.deps.cfg.VIDEO_TMP_DIR ?? tmpdir(), 'gsm-studio-'));
    const started = Date.now();
    try {
      if (job.kind === 'make_video') await this.makeVideo(job, dir);
      else await this.driveImport(job);
      log.info({ ms: Date.now() - started }, 'studio job done');
    } catch (err) {
      if (err instanceof LeaseLost) {
        log.warn('studio job lease lost');
      } else if (err instanceof ToolError) {
        await this.fail(job, err.code, err.message);
        log.warn({ code: err.code }, 'studio job failed');
      } else {
        log.error({ err }, 'studio job error; will retry');
        await this.deps.db.query(
          `UPDATE studio_jobs SET lease_owner = NULL, lease_until = $3, error_message = $4, updated_at = now()
            WHERE id = $1 AND lease_owner = $2`,
          [
            job.id,
            this.workerId,
            new Date(this.deps.now().getTime() + RETRY_AFTER_MS),
            `Temporary error, retrying: ${(err as Error).message}`.slice(0, 500),
          ],
        );
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // ---------------- make_video ----------------

  private async makeVideo(job: JobRow, dir: string): Promise<void> {
    const s = job.spec as unknown as VideoJobSpec;
    const media = new Map(s.media.map((m) => [m.id, m]));
    // The library may have changed since the request: every scene's media must still be there.
    const still = await this.deps.db.query<{ id: string }>(
      'SELECT id FROM media WHERE brand_id = $1 AND id = ANY($2::uuid[])',
      [job.brand_id, [...media.keys()]],
    );
    if (still.rowCount !== media.size) {
      throw new ToolError(
        'media_not_found',
        'A photo or clip used by this video was deleted.',
        'Call make_video again with media that exists.',
      );
    }
    const plan = planVideo(s.spec, media, {
      intro: Boolean(s.cards.intro),
      outro: Boolean(s.cards.outro),
      watermark: s.spec.watermark && Boolean(s.logo),
      music: Boolean(s.music),
    });
    const sceneFiles: Array<string | undefined> = [];
    for (const p of plan.scenes) {
      if (!p.mediaId) {
        sceneFiles.push(undefined);
        continue;
      }
      const file = join(dir, `src-${p.index}`);
      await this.deps.storage.getPrivateToFile(media.get(p.mediaId)!.storage_key, file);
      sceneFiles.push(file);
    }
    const logo = s.logo ? await this.deps.storage.getPrivate(s.logo.storage_key) : undefined;
    let music: { file: string; fmt: NonNullable<ReturnType<typeof audioFormatOf>> } | undefined;
    if (s.music) {
      // Retired, or its licence ran out, since the request (e.g. a retry hours later).
      const usable = await this.deps.db.query(
        `SELECT 1 FROM brand_assets
          WHERE id = $1 AND brand_id = $2 AND retired_at IS NULL
            AND (licence->>'expires_on' IS NULL OR licence->>'expires_on' >= $3)`,
        [s.music.asset_id, job.brand_id, this.deps.now().toISOString().slice(0, 10)],
      );
      if (usable.rowCount === 0) {
        throw new ToolError(
          'licence_expired',
          `The music "${s.music.name}" was retired or its licence ended after this video was requested.`,
          'Call make_video again with other music (list_brand_assets kind="music") or without music.',
        );
      }
      const body = await this.deps.storage.getPrivate(s.music.storage_key);
      const fmt = audioFormatOf(body.subarray(0, 16));
      if (!fmt)
        throw new ToolError(
          'unsupported_media',
          'The music file is no longer readable.',
          'Upload the music again.',
        );
      await writeFile(join(dir, 'music'), body, { mode: 0o600 });
      music = { file: 'music', fmt };
    }
    await this.progress(job, { step: 'rendering' });
    const out = await renderVideo({
      dir,
      plan,
      sceneFiles,
      cards: s.cards,
      palette: paletteFor(s.colors),
      ...(logo ? { logo } : {}),
      ...(music ? { music } : {}),
      limits: this.limits(),
      maxBytes: this.deps.cfg.MEDIA_MAX_VIDEO_BYTES,
    });

    const id = randomUUID();
    const key = `brands/${job.brand_id}/originals/${id}`;
    await this.deps.storage.putPrivateFile(key, out.path, 'video/mp4');
    let row: MediaRow;
    try {
      row = await tx(this.deps.db, async (c) => {
        // The same bytes already in the library (deterministic render): use that row.
        const m = (await one<MediaRow>(
          c,
          `INSERT INTO media (id, brand_id, kind, mime, width, height, duration_ms, bytes, sha256, storage_key, source, filename, tags, probe)
           VALUES ($1,$2,'video','video/mp4',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
           ON CONFLICT (brand_id, sha256) DO UPDATE SET tags = media.tags RETURNING *`,
          [
            id,
            job.brand_id,
            out.probe.width,
            out.probe.height,
            out.probe.durationMs,
            out.bytes,
            out.sha256,
            key,
            JSON.stringify({
              type: 'make_video',
              job_id: job.id,
              engine: s.engine,
              ...(s.music
                ? {
                    music: {
                      asset_id: s.music.asset_id,
                      name: s.music.name,
                      licence: s.music.licence,
                    },
                  }
                : {}),
            }),
            `video-${s.spec.preset}-${s.spec.aspect.replace(':', 'x')}.mp4`,
            ['made-video', s.spec.preset, ...(s.spec.draft ? ['draft'] : [])],
            JSON.stringify({ has_audio: true, codec: out.probe.videoCodec, fps: out.probe.fps }),
          ],
        ))!;
        const done = await c.query(
          `UPDATE studio_jobs SET status = 'ready', media_id = $3, result = $4, progress = '{}'::jsonb,
                  error_code = NULL, error_message = NULL, lease_owner = NULL, lease_until = NULL,
                  updated_at = now(), finished_at = now()
            WHERE id = $1 AND lease_owner = $2 AND status = 'pending'`,
          [
            job.id,
            this.workerId,
            m.id,
            JSON.stringify({
              sha256: out.sha256,
              bytes: out.bytes,
              duration_s: out.probe.durationMs / 1000,
              notes: plan.notes,
            }),
          ],
        );
        if (done.rowCount === 0) throw new LeaseLost();
        await audit(c, {
          brandId: job.brand_id,
          actor: STUDIO_CALLER.actor,
          action: 'studio.video_ready',
          target: job.id,
          result: 'ok',
          detail: {
            media_id: m.id,
            sha256: out.sha256,
            music_licence: s.music?.licence.note ?? null,
          },
        });
        return m;
      });
    } catch (err) {
      await this.deps.storage.deletePrivate(key).catch(() => undefined);
      throw err;
    }
    if (row.storage_key !== key) await this.deps.storage.deletePrivate(key).catch(() => undefined);
  }

  // ---------------- Drive import ----------------

  private async driveImport(job: JobRow): Promise<void> {
    const s = job.spec as unknown as DriveImportSpec;
    const drive = await driveFor(this.deps, job.brand_id);
    const maxBytes = Math.max(
      this.deps.cfg.MEDIA_MAX_IMAGE_BYTES,
      this.deps.cfg.MEDIA_MAX_VIDEO_BYTES,
    );
    const p = {
      listed: 0,
      imported: 0,
      duplicates: 0,
      already_imported: 0,
      not_media: 0,
      failed: 0,
      folders: 0,
      folders_skipped: 0,
    };
    const failures: Array<{ name: string; error: string }> = [];
    const queue: Array<{ id: string; path: string[] }> = [{ id: s.folder_id, path: [] }];
    let budget = s.max_files;
    let truncated = false;

    while (queue.length && budget > 0) {
      const folder = queue.shift()!;
      p.folders += 1;
      let token: string | undefined;
      do {
        const page = await drive.listFolderPage(folder.id, token);
        token = page.nextPageToken;
        const files: DriveFile[] = [];
        for (const f of page.files) {
          if (f.mimeType === FOLDER_MIME) {
            if (!s.recursive) continue;
            if (p.folders + queue.length < MAX_FOLDERS)
              queue.push({ id: f.id, path: [...folder.path, f.name] });
            else p.folders_skipped += 1;
          } else if (f.mimeType.startsWith(GOOGLE_NATIVE)) {
            // Docs, Sheets, shortcuts…: Drive cannot download them as files; not media anyway.
            p.listed += 1;
            p.not_media += 1;
          } else files.push(f);
        }
        p.listed += files.length;
        // Skip files imported before without downloading them again.
        const known = new Set(
          (
            await this.deps.db.query<{ f: string }>(
              "SELECT source->>'file_id' AS f FROM media WHERE brand_id = $1 AND source->>'file_id' = ANY($2::text[])",
              [job.brand_id, files.map((f) => f.id)],
            )
          ).rows.map((r) => r.f),
        );
        for (const f of files) {
          if (known.has(f.id)) {
            p.already_imported += 1;
            continue;
          }
          if (budget <= 0) {
            truncated = true;
            break;
          }
          budget -= 1;
          try {
            const body = await drive.download(f.id, maxBytes);
            const r = await storeOne(
              this.deps,
              STUDIO_CALLER,
              job.brand_id,
              {
                body,
                source: {
                  type: 'drive_file',
                  file_id: f.id,
                  name: f.name,
                  folder_id: folder.id,
                  import_job: job.id,
                },
                filename: f.name,
              },
              [],
              undefined,
              (m) =>
                mergeTags(
                  s.tags,
                  s.auto_tags
                    ? autoTags({
                        folders: folder.path,
                        filename: f.name,
                        kind: m.kind,
                        width: m.width,
                        height: m.height,
                      })
                    : [],
                ),
            );
            if (r.deduplicated) p.duplicates += 1;
            else p.imported += 1;
          } catch (err) {
            if (!(err instanceof ToolError) || err.code === 'drive_reconnect') throw err;
            p.failed += 1;
            if (failures.length < 50) failures.push({ name: f.name, error: err.message });
          }
          await this.progress(job, { ...p }, true);
        }
      } while (token && budget > 0);
      if (token) truncated = true; // pages left in this folder
      await this.progress(job, { ...p }, true);
    }
    if (queue.length) truncated = true; // folders left

    const notes = [
      ...(truncated ? [`Stopped at max_files=${s.max_files}; run it again to continue.`] : []),
      ...(p.folders_skipped
        ? [
            `More than ${MAX_FOLDERS} folders: ${p.folders_skipped} were not opened. Import those subfolders on their own (folder_id or path).`,
          ]
        : []),
    ];
    const result = {
      ...p,
      failures,
      truncated,
      ...(notes.length ? { note: notes.join(' ') } : {}),
    };
    const done = await this.deps.db.query(
      `UPDATE studio_jobs SET status = 'ready', result = $3, progress = '{}'::jsonb, error_message = NULL,
              lease_owner = NULL, lease_until = NULL, updated_at = now(), finished_at = now()
        WHERE id = $1 AND lease_owner = $2 AND status = 'pending'`,
      [job.id, this.workerId, JSON.stringify(result)],
    );
    if (done.rowCount === 0) throw new LeaseLost();
    await audit(this.deps.db, {
      brandId: job.brand_id,
      actor: STUDIO_CALLER.actor,
      action: 'studio.drive_import_done',
      target: job.id,
      result: 'ok',
      detail: p,
    });
  }

  /** Record progress (fenced); with `extend`, also push the lease out. */
  private async progress(
    job: JobRow,
    progress: Record<string, unknown>,
    extend = false,
  ): Promise<void> {
    const r = await this.deps.db.query(
      `UPDATE studio_jobs SET progress = $3, updated_at = now(),
              lease_until = CASE WHEN $4 THEN greatest(lease_until, $5) ELSE lease_until END
        WHERE id = $1 AND lease_owner = $2 AND status = 'pending'`,
      [
        job.id,
        this.workerId,
        JSON.stringify(progress),
        extend,
        new Date(this.deps.now().getTime() + IMPORT_LEASE_MS),
      ],
    );
    if (r.rowCount === 0) throw new LeaseLost();
  }

  private async fail(job: JobRow, code: string, message: string): Promise<void> {
    await this.deps.db.query(
      `UPDATE studio_jobs SET status = 'failed', error_code = $3, error_message = $4,
              lease_owner = NULL, lease_until = NULL, updated_at = now(), finished_at = now()
        WHERE id = $1 AND lease_owner = $2`,
      [job.id, this.workerId, code, message.slice(0, 1000)],
    );
  }
}
