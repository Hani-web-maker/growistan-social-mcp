import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { asActor } from '../db/scope.js';
import type { Caller, Deps } from '../context.js';
import type { DbClient } from '../db/pool.js';
import { audit, listAccounts, many, one } from '../db/repo.js';
import { DriveClient } from '../connect/google.js';
import { sha256Hex } from '../lib/crypto.js';
import { ToolError } from '../lib/errors.js';
import { imageRendition, probe } from '../media/process.js';
import { dHash } from '../media/phash.js';
import { safeFetch } from '../media/safe-fetch.js';
import { RULES_VERSION, rulesFor } from '../rules/platforms.js';
import { validateForPlatform, videoRulesForPost } from '../rules/validate.js';
import { accessToken } from './accounts.js';
import { requireBrand } from './brands.js';

export const MediaSourceSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('url'), url: z.string().url().max(4000) }),
  z.object({
    type: z.literal('base64'),
    data: z.string().max(15_000_000).describe('Base64 file content (≤ ~10 MB).'),
    filename: z.string().max(200).optional(),
  }),
  z.object({ type: z.literal('drive_file'), file_id: z.string().regex(/^[A-Za-z0-9_-]{10,200}$/) }),
  z.object({
    type: z.literal('drive_folder'),
    folder_id: z
      .string()
      .regex(/^[A-Za-z0-9_-]{10,200}$/)
      .optional(),
    path: z
      .string()
      .max(500)
      .optional()
      .describe('Folder path from My Drive root, e.g. "Social/Photos".'),
    pick: z.enum(['latest', 'all']).default('latest'),
    limit: z.number().int().min(1).max(20).default(1),
  }),
]);
export type MediaSource = z.infer<typeof MediaSourceSchema>;

export interface MediaRow {
  id: string;
  brand_id: string;
  kind: 'image' | 'video';
  mime: string;
  width: number;
  height: number;
  duration_ms: number | null;
  bytes: string;
  sha256: string;
  storage_key: string;
  source: Record<string, unknown>;
  filename: string | null;
  tags: string[];
  alt_text: string | null;
  /** Perceptual hash of an image (media/phash.ts); null for video and not-yet-backfilled rows. */
  phash: string | null;
  created_at: Date;
}

export interface RenditionRow {
  id: string;
  media_id: string;
  brand_id: string;
  platform: string;
  variant: string;
  rules_version: string;
  status: 'pending' | 'ready' | 'failed';
  public_url: string | null;
  storage_key: string | null;
  mime: string | null;
  width: number | null;
  height: number | null;
  bytes: string | null;
  duration_ms: number | null;
  sha256: string | null;
  cover_url: string | null;
  cover_key: string | null;
  error_code: string | null;
  error_message: string | null;
  attempts: number;
  changes: string[];
  created_at: Date;
  updated_at: Date;
}

export type ReadyRendition = RenditionRow & {
  status: 'ready';
  public_url: string;
  storage_key: string;
  mime: string;
  width: number;
  height: number;
  bytes: string;
};

export function mediaView(m: MediaRow): Record<string, unknown> {
  return {
    media_id: m.id,
    kind: m.kind,
    mime: m.mime,
    width: m.width,
    height: m.height,
    aspect_ratio: Math.round((m.width / m.height) * 100) / 100,
    ...(m.duration_ms ? { duration_s: Math.round(m.duration_ms / 100) / 10 } : {}),
    bytes: Number(m.bytes),
    filename: m.filename,
    tags: m.tags,
    created_at: m.created_at.toISOString(),
  };
}

export async function driveFor(deps: Deps, brandId: string): Promise<DriveClient> {
  const acc = (await listAccounts(deps.db, brandId)).find(
    (a) => a.platform === 'google_drive' && a.status === 'active',
  );
  if (!acc) {
    throw new ToolError(
      'drive_not_connected',
      'This brand has no Google Drive connected.',
      'Call get_connect_link with platform="google_drive" and open the link with the Drive owner account.',
    );
  }
  return new DriveClient(await accessToken(deps, acc), deps.fetchFn);
}

export interface Incoming {
  body: Buffer;
  source: Record<string, unknown>;
  filename?: string;
}

export type SingleSource = Exclude<MediaSource, { type: 'drive_folder' }>;

/** Read one file from a URL (SSRF-safe fetch), base64, or a Drive file. */
export async function readSource(
  deps: Deps,
  brandId: string,
  src: SingleSource,
  maxBytes: number,
): Promise<Incoming> {
  if (src.type === 'url') {
    const d = await safeFetch(src.url, { maxBytes });
    return {
      body: d.body,
      source: { type: 'url', url: d.finalUrl },
      filename: new URL(d.finalUrl).pathname.split('/').pop() || undefined,
    };
  }
  if (src.type === 'base64') {
    const clean = src.data.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean))
      throw new ToolError(
        'invalid_base64',
        'data is not valid base64.',
        'Send the raw base64 of the file (a data: URL prefix is fine).',
      );
    const body = Buffer.from(clean, 'base64');
    if (body.length > maxBytes)
      throw new ToolError(
        'media_too_large',
        `The file is larger than ${Math.floor(maxBytes / 1048576)} MB.`,
        'Use a smaller file.',
      );
    return {
      body,
      source: { type: 'base64' },
      ...(src.filename ? { filename: src.filename } : {}),
    };
  }
  const drive = await driveFor(deps, brandId);
  const meta = await drive.getFile(src.file_id);
  return {
    body: await drive.download(src.file_id, maxBytes),
    source: { type: 'drive_file', file_id: src.file_id, name: meta.name },
    filename: meta.name,
  };
}

export async function importMedia(
  deps: Deps,
  caller: Caller,
  input: { brand: string; source: MediaSource; tags?: string[]; alt_text?: string },
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, input.brand);
    const maxBytes = Math.max(deps.cfg.MEDIA_MAX_IMAGE_BYTES, deps.cfg.MEDIA_MAX_VIDEO_BYTES);
    const incoming: Incoming[] = [];
    const src = input.source;

    if (src.type !== 'drive_folder') {
      incoming.push(await readSource(deps, brand.id, src, maxBytes));
    } else {
      if (!src.folder_id && !src.path)
        throw new ToolError(
          'missing_folder',
          'drive_folder needs folder_id or path.',
          'Pass path: "Social/Photos" or the folder_id.',
        );
      const drive = await driveFor(deps, brand.id);
      const folderId = src.folder_id ?? (await drive.resolveFolderPath(src.path!));
      const files = await drive.listMedia(folderId, src.pick === 'latest' ? src.limit : 20);
      if (files.length === 0)
        throw new ToolError(
          'drive_folder_empty',
          'No images or videos in that Drive folder.',
          'Upload media to the folder first.',
        );
      for (const f of files.slice(0, src.pick === 'latest' ? src.limit : 20)) {
        incoming.push({
          body: await drive.download(f.id, maxBytes),
          source: {
            type: 'drive_file',
            file_id: f.id,
            name: f.name,
            folder_id: folderId,
            created_time: f.createdTime,
          },
          filename: f.name,
        });
      }
    }

    const out: Record<string, unknown>[] = [];
    for (const item of incoming)
      out.push(await storeOne(deps, caller, brand.id, item, input.tags ?? [], input.alt_text));
    return { brand_id: brand.id, media: out };
  });
}

export async function storeOne(
  deps: Deps,
  caller: Caller,
  brandId: string,
  item: Incoming,
  tags: string[],
  alt?: string,
  /** Tags worked out from the probed file (Drive import's auto-tags); replace `tags`. */
  tagsFor?: (m: { kind: 'image' | 'video'; width: number; height: number }) => string[],
): Promise<Record<string, unknown>> {
  if (item.body.length === 0)
    throw new ToolError('empty_file', 'The file is empty.', 'Check the source.');
  const p = await probe(item.body);
  const limit =
    p.kind === 'image' ? deps.cfg.MEDIA_MAX_IMAGE_BYTES : deps.cfg.MEDIA_MAX_VIDEO_BYTES;
  if (item.body.length > limit)
    throw new ToolError(
      'media_too_large',
      `This ${p.kind} is larger than ${Math.floor(limit / 1048576)} MB.`,
      'Use a smaller file.',
    );
  const hash = sha256Hex(item.body);
  const existing = await one<MediaRow>(
    deps.db,
    'SELECT * FROM media WHERE brand_id = $1 AND sha256 = $2',
    [brandId, hash],
  );
  if (existing) return { ...mediaView(existing), deduplicated: true };

  const id = randomUUID();
  const key = `brands/${brandId}/originals/${id}`;
  const phash = p.kind === 'image' ? await dHash(item.body) : null;
  await deps.storage.putPrivate(key, item.body, p.mime);
  const row = await one<MediaRow>(
    deps.db,
    `INSERT INTO media (id, brand_id, kind, mime, width, height, duration_ms, bytes, sha256, storage_key, source, filename, tags, alt_text, probe, phash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
     ON CONFLICT (brand_id, sha256) DO UPDATE SET tags = media.tags RETURNING *`,
    [
      id,
      brandId,
      p.kind,
      p.mime,
      p.width,
      p.height,
      p.durationMs ?? null,
      item.body.length,
      hash,
      key,
      JSON.stringify(item.source),
      item.filename ?? null,
      tagsFor ? tagsFor({ kind: p.kind, width: p.width, height: p.height }) : tags,
      alt ?? null,
      JSON.stringify(p.details),
      phash,
    ],
  );
  await audit(deps.db, {
    brandId,
    actor: caller.actor,
    action: 'media.import',
    target: row!.id,
    result: 'ok',
    detail: { source: item.source.type, kind: p.kind, bytes: item.body.length },
  });
  return mediaView(row!);
}

/**
 * The library. order "least_used" puts never-used media first, then the least and longest-ago
 * used, so posts do not keep repeating the same photo (#34). A "use" is a post that was not
 * cancelled or rejected.
 */
export async function listMedia(
  deps: Deps,
  caller: Caller,
  input: {
    brand: string;
    tag?: string | undefined;
    unused?: boolean | undefined;
    kind?: 'image' | 'video' | undefined;
    order?: 'newest' | 'least_used' | undefined;
    cursor?: string | undefined;
    limit?: number | undefined;
  },
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, input.brand);
    const limit = Math.min(input.limit ?? 20, 50);
    const leastUsed = input.order === 'least_used';
    let before: Date | null = null;
    let offset = 0;
    if (input.cursor) {
      const raw = Buffer.from(input.cursor, 'base64url').toString();
      if (leastUsed) offset = /^o:\d{1,6}$/.test(raw) ? Number(raw.slice(2)) : NaN;
      else before = new Date(raw);
      if (Number.isNaN(offset) || (before && Number.isNaN(before.getTime()))) {
        throw new ToolError(
          'invalid_cursor',
          'The cursor is not valid for this listing.',
          'Start again without a cursor.',
        );
      }
    }
    const rows = await many<MediaRow & { times_used: string; last_used_at: Date | null }>(
      deps.db,
      `SELECT m.*, coalesce(u.n, 0) AS times_used, u.last_at AS last_used_at
         FROM media m
         LEFT JOIN LATERAL (
           SELECT count(*) AS n, max(coalesce(p.scheduled_at, p.created_at)) AS last_at FROM posts p
            WHERE p.brand_id = m.brand_id AND m.id = ANY(p.media_ids)
              AND p.status NOT IN ('cancelled','rejected')) u ON true
        WHERE m.brand_id = $1
          AND ($2::text IS NULL OR $2 = ANY(m.tags))
          AND ($3::text IS NULL OR m.kind = $3)
          AND ($4::timestamptz IS NULL OR m.created_at < $4)
          AND (NOT $5 OR coalesce(u.n, 0) = 0)
        ORDER BY ${leastUsed ? 'coalesce(u.n, 0), u.last_at NULLS FIRST, m.created_at DESC, m.id' : 'm.created_at DESC'}
        LIMIT $6 OFFSET $7`,
      [
        brand.id,
        input.tag ?? null,
        input.kind ?? null,
        before,
        input.unused ?? false,
        limit + 1,
        offset,
      ],
    );
    const page = rows.slice(0, limit);
    const more = rows.length > limit;
    return {
      media: page.map((m) => ({
        ...mediaView(m),
        times_used: Number(m.times_used),
        last_used_at: m.last_used_at ? m.last_used_at.toISOString() : null,
      })),
      next_cursor: !more
        ? null
        : leastUsed
          ? Buffer.from(`o:${offset + limit}`).toString('base64url')
          : Buffer.from(page[page.length - 1]!.created_at.toISOString()).toString('base64url'),
    };
  });
}

export async function requireMedia(
  deps: Deps,
  brandId: string,
  ids: string[],
): Promise<MediaRow[]> {
  if (ids.length === 0) return [];
  const rows = await many<MediaRow>(
    deps.db,
    'SELECT * FROM media WHERE brand_id = $1 AND id = ANY($2::uuid[])',
    [brandId, ids],
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  const missing = ids.filter((i) => !byId.has(i));
  if (missing.length)
    throw new ToolError(
      'media_not_found',
      `Media not found for this brand: ${missing.join(', ')}.`,
      'Call import_media first, or list_media to find ids.',
    );
  return ids.map((i) => byId.get(i)!);
}

const RENDITION_KEY = 'media_id = $1 AND platform = $2 AND variant = $3 AND rules_version = $4';

/** The rendition variant of a media item for a post: '' for images, the video format for videos. */
export function variantFor(
  m: MediaRow,
  platform: string,
  format: string | undefined,
  mediaCount: number,
): string {
  return m.kind === 'video' ? videoRulesForPost(platform, format, mediaCount).format : '';
}

/**
 * Look up (or start) the rendition of `m` for `platform`/`variant` under the current rules.
 * Images are made inline. Videos are queued for the worker: the row is returned with status
 * 'pending' until it is ready, or 'failed' with the reason.
 */
export async function requestRendition(
  deps: Deps,
  m: MediaRow,
  platform: string,
  variant: string,
): Promise<RenditionRow> {
  const params = [m.id, platform, variant, RULES_VERSION];
  const existing = await one<RenditionRow>(
    deps.db,
    `SELECT * FROM media_renditions WHERE ${RENDITION_KEY}`,
    params,
  );
  if (existing) return existing;
  if (m.kind === 'video') {
    await queueVideoRendition(deps.db, m, platform, variant);
    return (await one<RenditionRow>(
      deps.db,
      `SELECT * FROM media_renditions WHERE ${RENDITION_KEY}`,
      params,
    ))!;
  }
  const original = await deps.storage.getPrivate(m.storage_key);
  const rules = rulesFor(platform);
  if (!rules.image) {
    throw new ToolError(
      'image_not_supported',
      `${rules.label} publishes video only.`,
      `Remove the image for ${platform}, or turn it into a video with make_video.`,
    );
  }
  const r = await imageRendition(original, rules.image);
  const key = `r/${randomUUID()}.jpg`;
  const url = await deps.storage.putPublic(key, r.body, 'image/jpeg');
  const row = await one<RenditionRow>(
    deps.db,
    `INSERT INTO media_renditions (media_id, brand_id, platform, variant, rules_version, storage_key, public_url, mime, width, height, bytes, changes)
     VALUES ($1,$2,$3,'',$4,$5,$6,'image/jpeg',$7,$8,$9,$10)
     ON CONFLICT ON CONSTRAINT media_renditions_unique DO NOTHING RETURNING *`,
    [
      m.id,
      m.brand_id,
      platform,
      RULES_VERSION,
      key,
      url,
      r.width,
      r.height,
      r.bytes,
      JSON.stringify(r.changes),
    ],
  );
  if (row) return row;
  // Another worker made it at the same moment: use theirs, drop ours.
  await deps.storage.deletePublic(key).catch(() => undefined);
  return (await one<RenditionRow>(
    deps.db,
    `SELECT * FROM media_renditions WHERE ${RENDITION_KEY}`,
    params,
  ))!;
}

/** Queue a video conversion (no-op if one exists) and wake the worker. */
export async function queueVideoRendition(
  db: DbClient,
  m: MediaRow,
  platform: string,
  variant: string,
): Promise<void> {
  const r = await db.query(
    `INSERT INTO media_renditions (media_id, brand_id, platform, variant, rules_version, status)
     VALUES ($1, $2, $3, $4, $5, 'pending') ON CONFLICT ON CONSTRAINT media_renditions_unique DO NOTHING`,
    [m.id, m.brand_id, platform, variant, RULES_VERSION],
  );
  if (r.rowCount) await db.query("SELECT pg_notify('gsm_due', '')");
}

/** Raised while a video rendition is still being made: callers retry later. */
export class RenditionPending extends ToolError {
  declare readonly fix: string;
  constructor(platform: string) {
    super(
      'media_processing',
      `The video for ${platform} is still being converted.`,
      'Nothing to do: it is checked again automatically (prepare_media shows progress).',
    );
  }
}

/** A ready rendition, or RenditionPending / the failure as a ToolError. */
export async function ensureRendition(
  deps: Deps,
  m: MediaRow,
  platform: string,
  variant = '',
): Promise<ReadyRendition> {
  const r = await requestRendition(deps, m, platform, variant);
  if (r.status === 'ready') return r as ReadyRendition;
  if (r.status === 'failed') {
    throw new ToolError(
      r.error_code ?? 'video_processing_failed',
      r.error_message ?? 'The video could not be converted.',
      'Export the video again as a standard MP4 (H.264/AAC), import it, and use the new media_id.',
    );
  }
  throw new RenditionPending(platform);
}

export function renditionView(r: RenditionRow): Record<string, unknown> {
  if (r.status === 'pending')
    return {
      status: 'processing',
      message: 'Converting the video in the background; call prepare_media again in a minute.',
    };
  if (r.status === 'failed')
    return {
      status: 'failed',
      code: r.error_code,
      message: r.error_message,
      fix: 'Export the video again as a standard MP4 (H.264/AAC), import it, and use the new media_id.',
    };
  return {
    status: 'ready',
    preview_url: r.public_url,
    width: r.width,
    height: r.height,
    bytes: Number(r.bytes),
    ...(r.duration_ms ? { duration_s: Math.round(r.duration_ms / 100) / 10 } : {}),
    ...(r.cover_url ? { cover_url: r.cover_url } : {}),
    changes: r.changes,
  };
}

export async function prepareMedia(
  deps: Deps,
  caller: Caller,
  input: { brand: string; media_id: string; platforms: string[]; format?: string | undefined },
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, input.brand);
    const [m] = await requireMedia(deps, brand.id, [input.media_id]);
    const results: Record<string, unknown>[] = [];
    for (const platform of input.platforms) {
      rulesFor(platform);
      const issues = validateForPlatform(
        platform,
        { caption: '', ...(input.format ? { format: input.format } : {}) },
        [
          {
            id: m!.id,
            kind: m!.kind,
            mime: m!.mime,
            width: m!.width,
            height: m!.height,
            bytes: Number(m!.bytes),
            durationMs: m!.duration_ms,
          },
        ],
      ).filter((i) => i.media_id || i.severity === 'error');
      const blocking = issues.filter((i) => i.severity === 'error');
      if (blocking.length) {
        results.push({
          platform,
          ok: false,
          cannot_fix: blocking.map((i) => ({ code: i.code, message: i.message, fix: i.fix })),
        });
        continue;
      }
      const variant = variantFor(m!, platform, input.format, 1);
      const r = await requestRendition(deps, m!, platform, variant);
      results.push({
        platform,
        ...(variant ? { format: variant } : {}),
        ok: r.status !== 'failed',
        ...renditionView(r),
      });
    }
    await audit(deps.db, {
      brandId: brand.id,
      actor: caller.actor,
      action: 'media.prepare',
      target: m!.id,
      result: 'ok',
      detail: { platforms: input.platforms },
    });
    return { media_id: m!.id, renditions: results };
  });
}
