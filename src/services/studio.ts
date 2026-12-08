import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { Caller, Deps } from '../context.js';
import { audit, many, one, type BrandRow } from '../db/repo.js';
import { asActor } from '../db/scope.js';
import { sha256Hex, stableStringify } from '../lib/crypto.js';
import { ToolError } from '../lib/errors.js';
import sharp from 'sharp';
import { probe } from '../media/process.js';
import { renderPages } from '../studio/graphics.js';
import {
  pages,
  SIZES,
  TEMPLATE_FIELDS,
  TEMPLATE_HELP,
  TEMPLATE_NAMES,
  TEMPLATE_PHOTOS,
  type TemplateName,
} from '../studio/templates.js';
import {
  AUDIO_MIME,
  audioFormatOf,
  MUSIC_MAX_MS,
  MUSIC_MIN_MS,
  probeAudio,
} from '../studio/audio.js';
import { paletteFor } from '../studio/color.js';
import { MakeVideoSpecSchema, planVideo, type SceneMedia } from '../studio/video-spec.js';
import { requireBrand, requireWritable } from './brands.js';
import {
  driveFor,
  MediaSourceSchema,
  mediaView,
  readSource,
  requireMedia,
  storeOne,
  type MediaRow,
} from './media.js';

/**
 * The media studio's tool side (design: docs/design/studio.md): brand assets, and queueing
 * the long jobs (make_video, Drive folder import) that the worker runs (src/worker/studio.ts).
 */

/** Bumped when the renderer changes what it draws: old results are then not reused. */
export const VIDEO_ENGINE = 'video-1';
const MAX_PENDING_JOBS = 5;
const MUSIC_MAX_BYTES = 50 * 1024 * 1024;
const LOGO_MAX_BYTES = 10 * 1024 * 1024;

// ---------------- brand assets ----------------

export const LicenceSchema = z
  .object({
    note: z
      .string()
      .trim()
      .min(10)
      .max(1000)
      .describe(
        'Where the music comes from and why we may use it, e.g. "Licensed from Artlist, standard licence, order 12345".',
      ),
    licensor: z.string().trim().max(200).optional(),
    source_url: z.string().url().max(1000).optional(),
    expires_on: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .describe('Last day the licence is valid (YYYY-MM-DD), if it expires.'),
  })
  .strict();
export type Licence = z.infer<typeof LicenceSchema>;

const SingleSourceSchema = z.union([
  MediaSourceSchema.options[0],
  MediaSourceSchema.options[1],
  MediaSourceSchema.options[2],
]);

export const UploadBrandAssetInput = z.object({
  brand: z.string().min(1).max(100),
  kind: z.enum(['music', 'logo']),
  name: z.string().trim().min(1).max(200),
  source: SingleSourceSchema,
  licence: LicenceSchema.optional().describe('Required for music.'),
});

export interface AssetRow {
  id: string;
  brand_id: string;
  kind: 'music' | 'logo';
  name: string;
  mime: string;
  bytes: string;
  sha256: string;
  storage_key: string;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  licence: Licence | null;
  created_by: string;
  created_at: Date;
  retired_at: Date | null;
}

export function assetView(a: AssetRow, today?: string): Record<string, unknown> {
  return {
    asset_id: a.id,
    kind: a.kind,
    name: a.name,
    mime: a.mime,
    bytes: Number(a.bytes),
    ...(a.width ? { width: a.width, height: a.height } : {}),
    ...(a.duration_ms ? { duration_s: Math.round(a.duration_ms / 100) / 10 } : {}),
    ...(a.licence ? { licence: a.licence } : {}),
    ...(today && licenceExpired(a.licence, today) ? { licence_expired: true } : {}),
    retired: Boolean(a.retired_at),
    created_at: a.created_at.toISOString(),
  };
}

function licenceExpired(l: Licence | null, today: string): boolean {
  return Boolean(l?.expires_on && l.expires_on < today);
}

function today(deps: Pick<Deps, 'now'>): string {
  return deps.now().toISOString().slice(0, 10);
}

export async function uploadBrandAsset(
  deps: Deps,
  caller: Caller,
  input: z.infer<typeof UploadBrandAssetInput>,
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, input.brand);
    await requireWritable(deps, brand.id);
    if (input.kind === 'music') {
      if (!input.licence) {
        throw new ToolError(
          'licence_required',
          'Music needs a licence note: we only use music the brand is allowed to use.',
          'Pass licence: {note: "where it is from and the licence", licensor, source_url, expires_on}.',
        );
      }
      if (licenceExpired(input.licence, today(deps))) {
        throw new ToolError(
          'licence_expired',
          `The licence expired on ${input.licence.expires_on}.`,
          'Renew the licence, or use other music.',
        );
      }
    }
    const max = input.kind === 'music' ? MUSIC_MAX_BYTES : LOGO_MAX_BYTES;
    const file = await readSource(deps, brand.id, input.source, max);
    if (file.body.length === 0)
      throw new ToolError('empty_file', 'The file is empty.', 'Check the source.');

    let mime: string;
    let width: number | null = null;
    let height: number | null = null;
    let durationMs: number | null = null;
    if (input.kind === 'music') {
      const fmt = audioFormatOf(file.body.subarray(0, 16));
      if (!fmt) {
        throw new ToolError(
          'unsupported_media',
          'This is not an audio file we can use.',
          'Upload an MP3, M4A/AAC, WAV, OGG or FLAC file.',
        );
      }
      const dir = await mkdtemp(join(deps.cfg.VIDEO_TMP_DIR ?? tmpdir(), 'gsm-audio-'));
      try {
        await writeFile(join(dir, 'in'), file.body, { mode: 0o600 });
        const p = await probeAudio(dir, 'in', fmt);
        if (p.durationMs < MUSIC_MIN_MS || p.durationMs > MUSIC_MAX_MS) {
          throw new ToolError(
            'music_length',
            `The music is ${Math.round(p.durationMs / 1000)}s; use 5 s to 15 min.`,
            'Upload a track between 5 seconds and 15 minutes.',
          );
        }
        durationMs = p.durationMs;
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
      mime = AUDIO_MIME[fmt];
    } else {
      const p = await probe(file.body);
      if (p.kind !== 'image') {
        throw new ToolError(
          'unsupported_media',
          'A logo must be an image.',
          'Upload a PNG (transparent background is best) or JPEG.',
        );
      }
      mime = p.mime;
      width = p.width;
      height = p.height;
    }

    const hash = sha256Hex(file.body);
    const id = randomUUID();
    const key = `brands/${brand.id}/assets/${id}`;
    await deps.storage.putPrivate(key, file.body, mime);
    // The same file again: keep the stored copy, take the new name and licence, un-retire it.
    const row = (await one<AssetRow>(
      deps.db,
      `INSERT INTO brand_assets (id, brand_id, kind, name, mime, bytes, sha256, storage_key, width, height, duration_ms, licence, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       ON CONFLICT ON CONSTRAINT brand_assets_unique DO UPDATE
         SET name = EXCLUDED.name, licence = EXCLUDED.licence, retired_at = NULL
       RETURNING *`,
      [
        id,
        brand.id,
        input.kind,
        input.name,
        mime,
        file.body.length,
        hash,
        key,
        width,
        height,
        durationMs,
        input.licence ? JSON.stringify(input.licence) : null,
        caller.actor.email ?? caller.actor.id,
      ],
    ))!;
    if (row.storage_key !== key) await deps.storage.deletePrivate(key);
    await audit(deps.db, {
      brandId: brand.id,
      actor: caller.actor,
      action: 'asset.upload',
      target: row.id,
      result: 'ok',
      detail: { kind: input.kind, name: input.name, licence: input.licence ?? null },
    });
    return { asset: assetView(row, today(deps)), deduplicated: row.storage_key !== key };
  });
}

export async function listBrandAssets(
  deps: Deps,
  caller: Caller,
  input: {
    brand: string;
    kind?: 'music' | 'logo' | undefined;
    include_retired?: boolean | undefined;
  },
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, input.brand);
    const rows = await many<AssetRow>(
      deps.db,
      `SELECT * FROM brand_assets WHERE brand_id = $1 AND ($2::text IS NULL OR kind = $2)
         AND ($3 OR retired_at IS NULL) ORDER BY created_at DESC LIMIT 200`,
      [brand.id, input.kind ?? null, input.include_retired ?? false],
    );
    return { assets: rows.map((r) => assetView(r, today(deps))) };
  });
}

export async function retireBrandAsset(
  deps: Deps,
  caller: Caller,
  input: { brand: string; asset_id: string },
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, input.brand);
    await requireWritable(deps, brand.id);
    const row = await one<AssetRow>(
      deps.db,
      'UPDATE brand_assets SET retired_at = coalesce(retired_at, now()) WHERE brand_id = $1 AND id = $2 RETURNING *',
      [brand.id, input.asset_id],
    );
    if (!row)
      throw new ToolError(
        'asset_not_found',
        'No such asset for this brand.',
        'list_brand_assets shows them.',
      );
    await audit(deps.db, {
      brandId: brand.id,
      actor: caller.actor,
      action: 'asset.retire',
      target: row.id,
      result: 'ok',
    });
    return { asset: assetView(row, today(deps)) };
  });
}

/** The brand's logo: the newest logo asset, else the brand kit's logo_media_id. */
async function findLogo(
  deps: Deps,
  brand: BrandRow,
): Promise<{ source: 'asset' | 'media'; id: string; storage_key: string } | null> {
  const a = await one<AssetRow>(
    deps.db,
    `SELECT * FROM brand_assets WHERE brand_id = $1 AND kind = 'logo' AND retired_at IS NULL
      ORDER BY created_at DESC LIMIT 1`,
    [brand.id],
  );
  if (a) return { source: 'asset', id: a.id, storage_key: a.storage_key };
  const kitLogo = (brand.brand_kit as { logo_media_id?: string }).logo_media_id;
  if (kitLogo) {
    const m = await one<MediaRow>(
      deps.db,
      "SELECT * FROM media WHERE brand_id = $1 AND id = $2 AND kind = 'image'",
      [brand.id, kitLogo],
    );
    if (m) return { source: 'media', id: m.id, storage_key: m.storage_key };
  }
  return null;
}

// ---------------- jobs ----------------

export interface JobRow {
  id: string;
  brand_id: string;
  kind: 'make_video' | 'drive_import';
  spec: Record<string, unknown>;
  spec_hash: string;
  status: 'pending' | 'ready' | 'failed';
  progress: Record<string, unknown>;
  result: Record<string, unknown> | null;
  media_id: string | null;
  error_code: string | null;
  error_message: string | null;
  attempts: number;
  lease_owner: string | null;
  lease_until: Date | null;
  created_by: string;
  created_at: Date;
  updated_at: Date;
  finished_at: Date | null;
}

export function jobView(j: JobRow, media?: MediaRow | null): Record<string, unknown> {
  const base = {
    job_id: j.id,
    kind: j.kind,
    status: j.status === 'pending' ? (j.lease_owner ? 'working' : 'queued') : j.status,
    created_at: j.created_at.toISOString(),
    ...(Object.keys(j.progress).length ? { progress: j.progress } : {}),
  };
  if (j.status === 'failed') {
    return {
      ...base,
      code: j.error_code,
      message: j.error_message,
      fix:
        j.kind === 'make_video'
          ? 'Fix what the message says and call make_video again.'
          : 'Fix what the message says and call import_drive_folder again.',
    };
  }
  if (j.status === 'pending') {
    return {
      ...base,
      ...(j.error_message ? { last_error: j.error_message } : {}),
      message:
        j.kind === 'make_video'
          ? 'Rendering in the background; call get_studio_job in a minute.'
          : 'Importing in the background; call get_studio_job to follow it.',
    };
  }
  return {
    ...base,
    finished_at: j.finished_at?.toISOString(),
    ...(j.result ? { result: j.result } : {}),
    ...(media ? { media: mediaView(media) } : {}),
    ...(j.kind === 'make_video'
      ? { next: 'Use media.media_id in create_post (prepare_media shows each platform version).' }
      : {}),
  };
}

/**
 * Queue a job, or return the live one for the same request. A finished video whose media was
 * deleted since is not reused.
 */
async function queueJob(
  deps: Deps,
  caller: Caller,
  brandId: string,
  kind: JobRow['kind'],
  spec: Record<string, unknown>,
): Promise<{ job: JobRow; reused: boolean }> {
  const hash = sha256Hex(stableStringify(spec));
  const live = async () =>
    one<JobRow>(
      deps.db,
      `SELECT * FROM studio_jobs WHERE brand_id = $1 AND kind = $2 AND spec_hash = $3
         AND (status = 'pending' OR (kind = 'make_video' AND status = 'ready'))`,
      [brandId, kind, hash],
    );
  const found = await live();
  if (found && !(found.status === 'ready' && !found.media_id)) return { job: found, reused: true };
  if (found) {
    await deps.db.query(
      `UPDATE studio_jobs SET status = 'failed', error_code = 'media_deleted',
              error_message = 'The video was deleted from the library.', updated_at = now()
        WHERE id = $1`,
      [found.id],
    );
  }
  const pending = await deps.db.query<{ n: string }>(
    "SELECT count(*) AS n FROM studio_jobs WHERE brand_id = $1 AND status = 'pending'",
    [brandId],
  );
  if (Number(pending.rows[0]!.n) >= MAX_PENDING_JOBS) {
    throw new ToolError(
      'too_many_jobs',
      `This brand already has ${MAX_PENDING_JOBS} studio jobs waiting.`,
      'Wait for them to finish (get_studio_job), then try again.',
    );
  }
  const inserted = await one<JobRow>(
    deps.db,
    `INSERT INTO studio_jobs (brand_id, kind, spec, spec_hash, created_by)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (brand_id, kind, spec_hash)
       WHERE status = 'pending' OR (kind = 'make_video' AND status = 'ready') DO NOTHING
     RETURNING *`,
    [brandId, kind, JSON.stringify(spec), hash, caller.actor.email ?? caller.actor.id],
  );
  if (!inserted) return { job: (await live())!, reused: true }; // the same request, a moment ago
  await deps.db.query("SELECT pg_notify('gsm_due', '')");
  return { job: inserted, reused: false };
}

// ---------------- make_video ----------------

export const MakeVideoInput = MakeVideoSpecSchema.extend({
  brand: z.string().min(1).max(100),
  dry_run: z.boolean().optional(),
});

/** What the worker needs, fixed at request time (and hashed: same request, same job). */
export interface VideoJobSpec {
  engine: string;
  spec: z.infer<typeof MakeVideoSpecSchema>;
  media: Array<SceneMedia & { storage_key: string }>;
  cards: {
    intro?: { title: string; subtitle?: string };
    outro?: { text: string; contact?: string };
  };
  colors: Record<string, string>;
  logo: { source: 'asset' | 'media'; id: string; storage_key: string } | null;
  music: { asset_id: string; storage_key: string; name: string; licence: Licence } | null;
}

export async function makeVideo(
  deps: Deps,
  caller: Caller,
  input: z.infer<typeof MakeVideoInput>,
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, input.brand);
    await requireWritable(deps, brand.id);
    // Only the video's own fields form the spec (and its hash): not the brand, dry_run or the
    // idempotency key the MCP layer adds.
    const {
      brand: _b,
      dry_run: dryRun,
      idempotency_key: _k,
      ...rest
    } = input as typeof input & { idempotency_key?: string };
    void _b;
    void _k;
    const spec = MakeVideoSpecSchema.parse(rest);
    const notes: string[] = [];

    const ids = [...new Set(spec.scenes.map((s) => s.media_id))];
    const rows = await requireMedia(deps, brand.id, ids);
    const media = new Map<string, SceneMedia & { storage_key: string }>();
    for (const m of rows) {
      const details = (m as MediaRow & { probe?: Record<string, unknown> }).probe ?? {};
      media.set(m.id, {
        id: m.id,
        kind: m.kind,
        width: m.width,
        height: m.height,
        durationMs: m.duration_ms,
        hasAudio: m.kind === 'video' && details.has_audio === true,
        storage_key: m.storage_key,
      });
    }

    let music: VideoJobSpec['music'] = null;
    if (spec.music) {
      const a = await one<AssetRow>(
        deps.db,
        "SELECT * FROM brand_assets WHERE brand_id = $1 AND id = $2 AND kind = 'music'",
        [brand.id, spec.music.asset_id],
      );
      if (!a || a.retired_at) {
        throw new ToolError(
          'asset_not_found',
          'That music is not in this brand’s assets (or was retired).',
          'list_brand_assets kind="music" shows the music you can use.',
        );
      }
      // Belt and braces: the table refuses music without a note; an expired licence is ours to catch.
      if (!a.licence?.note) {
        throw new ToolError(
          'licence_required',
          'This music has no licence note.',
          'Upload it again with a licence.',
        );
      }
      if (licenceExpired(a.licence, today(deps))) {
        throw new ToolError(
          'licence_expired',
          `The licence for "${a.name}" expired on ${a.licence.expires_on}.`,
          'Renew it (upload_brand_asset again with the new licence) or choose other music.',
        );
      }
      music = { asset_id: a.id, storage_key: a.storage_key, name: a.name, licence: a.licence };
    }

    const logo =
      spec.watermark || spec.intro !== false || spec.outro !== false
        ? await findLogo(deps, brand)
        : null;
    if (spec.watermark && !logo)
      notes.push('No logo for this brand, so no watermark (upload_brand_asset kind="logo").');

    const kit = brand.brand_kit as { cta?: string; colors?: Record<string, string> };
    const profile = brand.profile as { phone?: string; website?: string };
    const cards: VideoJobSpec['cards'] = {};
    if (spec.intro !== false) cards.intro = spec.intro ?? { title: brand.name };
    if (spec.outro !== false) {
      const contact = [
        profile.phone,
        profile.website?.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, ''),
      ]
        .filter(Boolean)
        .join(' · ');
      cards.outro = spec.outro ?? {
        text: kit.cta?.slice(0, 120) || 'Get in touch',
        ...(contact ? { contact: contact.slice(0, 120) } : {}),
      };
    }

    const plan = planVideo(spec, media, {
      intro: Boolean(cards.intro),
      outro: Boolean(cards.outro),
      watermark: spec.watermark && Boolean(logo),
      music: Boolean(music),
    });
    const palette = paletteFor(kit.colors ?? {});
    notes.push(...plan.notes, ...palette.notes);

    const jobSpec: VideoJobSpec = {
      engine: VIDEO_ENGINE,
      spec,
      media: [...media.values()],
      cards,
      colors: kit.colors ?? {},
      logo,
      music,
    };
    const summary = {
      duration_s: plan.totalFrames / plan.fps,
      width: plan.width,
      height: plan.height,
      scenes: plan.scenes.map((s) => ({
        role: s.role,
        ...(s.mediaId ? { media_id: s.mediaId } : {}),
        seconds: Math.round((s.frames / plan.fps) * 100) / 100,
        ...(s.kind === 'image' ? { motion: s.motion } : {}),
        ...(s.caption ? { caption: s.caption } : {}),
      })),
      watermark: Boolean(plan.watermark),
      music: music ? { name: music.name, licence: music.licence.note } : null,
      ...(notes.length ? { notes } : {}),
    };
    if (dryRun) return { dry_run: true, plan: summary };

    const { job, reused } = await queueJob(
      deps,
      caller,
      brand.id,
      'make_video',
      jobSpec as unknown as Record<string, unknown>,
    );
    if (!reused) {
      await audit(deps.db, {
        brandId: brand.id,
        actor: caller.actor,
        action: 'studio.make_video',
        target: job.id,
        result: 'ok',
        detail: {
          preset: spec.preset,
          aspect: spec.aspect,
          scenes: spec.scenes.length,
          music: music?.asset_id ?? null,
        },
      });
    }
    const out = await jobOut(deps, job);
    return { ...out, plan: summary, ...(reused ? { reused: true } : {}) };
  });
}

async function jobOut(deps: Deps, job: JobRow): Promise<Record<string, unknown>> {
  const media = job.media_id
    ? await one<MediaRow>(deps.db, 'SELECT * FROM media WHERE brand_id = $1 AND id = $2', [
        job.brand_id,
        job.media_id,
      ])
    : null;
  return jobView(job, media);
}

// ---------------- Drive folder import ----------------

export const ImportDriveFolderInput = z.object({
  brand: z.string().min(1).max(100),
  path: z
    .string()
    .max(500)
    .optional()
    .describe('Folder path from My Drive root, e.g. "Social/Photos".'),
  folder_id: z
    .string()
    .regex(/^[A-Za-z0-9_-]{10,200}$/)
    .optional(),
  recursive: z
    .boolean()
    .default(true)
    .describe('Also import subfolders (their names become tags).'),
  max_files: z.number().int().min(1).max(1000).default(500),
  tags: z.array(z.string().max(50)).max(10).default([]).describe('Tags for every imported file.'),
  auto_tags: z
    .boolean()
    .default(true)
    .describe('Tag by folder names, file-name words, kind and shape.'),
});

export interface DriveImportSpec {
  folder_id: string;
  label: string;
  recursive: boolean;
  max_files: number;
  tags: string[];
  auto_tags: boolean;
}

export async function importDriveFolder(
  deps: Deps,
  caller: Caller,
  input: z.infer<typeof ImportDriveFolderInput>,
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, input.brand);
    await requireWritable(deps, brand.id);
    if (!input.folder_id && !input.path) {
      throw new ToolError(
        'missing_folder',
        'Pass path or folder_id.',
        'e.g. path: "Social/Photos".',
      );
    }
    const drive = await driveFor(deps, brand.id);
    // Resolve now, so a wrong path fails in the call, not in the background.
    const folderId = input.folder_id ?? (await drive.resolveFolderPath(input.path!));
    const spec: DriveImportSpec = {
      folder_id: folderId,
      label: input.path ?? folderId,
      recursive: input.recursive,
      max_files: input.max_files,
      tags: input.tags,
      auto_tags: input.auto_tags,
    };
    const { job, reused } = await queueJob(
      deps,
      caller,
      brand.id,
      'drive_import',
      spec as unknown as Record<string, unknown>,
    );
    if (!reused) {
      await audit(deps.db, {
        brandId: brand.id,
        actor: caller.actor,
        action: 'studio.drive_import',
        target: job.id,
        result: 'ok',
        detail: { folder: spec.label, recursive: spec.recursive, max_files: spec.max_files },
      });
    }
    return { ...(await jobOut(deps, job)), ...(reused ? { reused: true } : {}) };
  });
}

export async function getStudioJob(
  deps: Deps,
  caller: Caller,
  input: { brand: string; job_id: string },
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, input.brand);
    const job = await one<JobRow>(
      deps.db,
      'SELECT * FROM studio_jobs WHERE brand_id = $1 AND id = $2',
      [brand.id, input.job_id],
    );
    if (!job)
      throw new ToolError(
        'job_not_found',
        'No such studio job for this brand.',
        'Check the job_id.',
      );
    return jobOut(deps, job);
  });
}

// ---------------- render_graphic ----------------

export const RenderGraphicInput = z.object({
  brand: z.string().min(1).max(100),
  template: z.enum(TEMPLATE_NAMES as [TemplateName, ...TemplateName[]]),
  size: z.enum(['1:1', '4:5', '9:16', '16:9']).default('4:5'),
  fields: z
    .record(z.string(), z.unknown())
    .describe('The template’s fields (see the tool description).'),
  media_ids: z
    .array(z.string().uuid())
    .max(2)
    .default([])
    .describe('Library photos for templates that take them (carousel: per slide instead).'),
  dry_run: z.boolean().optional(),
});

async function photoUri(
  deps: Deps,
  m: MediaRow,
  box: { width: number; height: number },
): Promise<string> {
  const body = await deps.storage.getPrivate(m.storage_key);
  // Re-encoded by us: Chromium only ever decodes a JPEG we made.
  const jpg = await sharp(body, { limitInputPixels: 100_000_000 })
    .rotate()
    .resize(box.width, box.height, { fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#FFFFFF' })
    .jpeg({ quality: 86, mozjpeg: true })
    .toBuffer()
    .catch(() => {
      throw new ToolError(
        'unsupported_media',
        `Photo ${m.id} (${m.mime}) could not be decoded for a graphic.`,
        'Pick another photo, or re-import this one as JPEG or PNG.',
      );
    });
  return `data:image/jpeg;base64,${jpg.toString('base64')}`;
}

function fieldError(template: string, issues: z.ZodIssue[]): ToolError {
  const list = issues.map((i) => `${i.path.join('.') || 'fields'}: ${i.message}`).join('; ');
  return new ToolError(
    'invalid_fields',
    `Fields for "${template}" are not valid: ${list}.`,
    `${template} takes: ${TEMPLATE_HELP[template as TemplateName]}.`,
  );
}

/** Alt text per image: a carousel's cover and slides each describe themselves. */
function altTexts(template: TemplateName, f: Record<string, unknown>, count: number): string[] {
  if (template !== 'carousel') return [altText(template, f)];
  const slides = f.slides as Array<Record<string, unknown>>;
  const out = f.cover ? [altText(template, f.cover as Record<string, unknown>)] : [];
  for (const s of slides) out.push(altText(template, s));
  return out.slice(0, count);
}

function altText(template: TemplateName, f: Record<string, unknown>): string {
  const parts: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === 'string') parts.push(v);
    else if (typeof v === 'number') parts.push(String(v));
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object')
      Object.entries(v).forEach(([k, x]) => k !== 'media_id' && walk(x));
  };
  walk(f);
  return `${template.replace('_', ' ')} graphic: ${parts.join(' · ')}`.slice(0, 1000);
}

export async function renderGraphic(
  deps: Deps,
  caller: Caller,
  input: z.infer<typeof RenderGraphicInput>,
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, input.brand);
    await requireWritable(deps, brand.id);
    const parsed = TEMPLATE_FIELDS[input.template].safeParse(input.fields);
    if (!parsed.success) throw fieldError(input.template, parsed.error.issues);
    const fields = parsed.data as Record<string, unknown>;

    const [min, max] = TEMPLATE_PHOTOS[input.template];
    if (input.media_ids.length < min || input.media_ids.length > max) {
      throw new ToolError(
        'wrong_photo_count',
        `"${input.template}" takes ${min === max ? min : `${min} to ${max}`} photo(s) in media_ids; you passed ${input.media_ids.length}.`,
        input.template === 'carousel'
          ? 'Give each slide its own media_id instead.'
          : `${input.template} takes: ${TEMPLATE_HELP[input.template]}.`,
      );
    }
    const slides = (fields.slides as Array<{ media_id?: string }> | undefined) ?? [];
    const ids = [...input.media_ids, ...slides.flatMap((s) => (s.media_id ? [s.media_id] : []))];
    const rows = await requireMedia(deps, brand.id, [...new Set(ids)]);
    const notImage = rows.find((r) => r.kind !== 'image');
    if (notImage) {
      throw new ToolError(
        'not_an_image',
        `Media ${notImage.id} is a video; graphics use photos.`,
        'Pick a photo (list_media kind="image").',
      );
    }
    const kit = brand.brand_kit as { colors?: Record<string, string> };
    const profile = brand.profile as { phone?: string; website?: string };
    const palette = paletteFor(kit.colors ?? {});
    if (input.dry_run) {
      return {
        dry_run: true,
        template: input.template,
        size: input.size,
        images: input.template === 'carousel' ? slides.length + (fields.cover ? 1 : 0) : 1,
        ...(palette.notes.length ? { notes: palette.notes } : {}),
      };
    }

    const box = SIZES[input.size];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const uri = new Map<string, string>();
    for (const id of new Set(ids)) uri.set(id, await photoUri(deps, byId.get(id)!, box));
    const logo = await findLogo(deps, brand);
    const logoUri = logo
      ? `data:image/png;base64,${(
          await sharp(await deps.storage.getPrivate(logo.storage_key))
            .resize(480, 240, { fit: 'inside', withoutEnlargement: true })
            .png()
            .toBuffer()
        ).toString('base64')}`
      : undefined;
    const contact =
      profile.website?.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '') ?? profile.phone;
    const pageFields =
      input.template === 'carousel'
        ? {
            ...fields,
            slides: (
              fields.slides as Array<{ title: string; body?: string; media_id?: string }>
            ).map((s) => ({ ...s, ...(s.media_id ? { photo: uri.get(s.media_id) } : {}) })),
          }
        : fields;
    const html = pages(input.template, pageFields, {
      size: input.size,
      palette,
      brand: {
        name: brand.name,
        ...(contact ? { contact } : {}),
        ...(logoUri ? { logo: logoUri } : {}),
      },
      photos: input.media_ids.map((id) => uri.get(id)!),
    });
    const drawn = await renderPages(html, input.size, {
      ...(deps.cfg.GRAPHICS_CHROMIUM_PATH
        ? { executablePath: deps.cfg.GRAPHICS_CHROMIUM_PATH }
        : {}),
      sandbox: deps.cfg.GRAPHICS_SANDBOX,
      timeoutMs: deps.cfg.GRAPHICS_TIMEOUT_MS,
      concurrency: deps.cfg.GRAPHICS_CONCURRENCY,
    });
    const alts = altTexts(input.template, fields, drawn.length);
    const media: Record<string, unknown>[] = [];
    for (const [i, d] of drawn.entries()) {
      media.push(
        await storeOne(
          deps,
          caller,
          brand.id,
          {
            body: d.png,
            source: {
              type: 'render_graphic',
              template: input.template,
              size: input.size,
              ...(drawn.length > 1 ? { slide: i + 1 } : {}),
            },
            filename: `${input.template}-${input.size.replace(':', 'x')}${drawn.length > 1 ? `-${i + 1}` : ''}.png`,
          },
          ['made-graphic', input.template.replace('_', '-')],
          alts[i] ?? alts[0]!,
        ),
      );
    }
    const notes = [...palette.notes];
    const shrunk = Math.min(...drawn.map((d) => d.fit));
    if (shrunk < 1) notes.push(`Text was shrunk to ${Math.round(shrunk * 100)}% to fit.`);
    if (!logo) notes.push('No logo for this brand (upload_brand_asset kind="logo").');
    await audit(deps.db, {
      brandId: brand.id,
      actor: caller.actor,
      action: 'studio.render_graphic',
      target: String(media[0]!.media_id),
      result: 'ok',
      detail: { template: input.template, size: input.size, images: media.length },
    });
    return {
      media,
      ...(notes.length ? { notes } : {}),
      next:
        drawn.length > 1
          ? 'Post the media_ids together, in this order, as a carousel.'
          : 'Use media_id in create_post.',
    };
  });
}
