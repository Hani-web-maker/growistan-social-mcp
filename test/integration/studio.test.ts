/**
 * Media studio on real Postgres under RLS (runtime roles): brand assets with music licences,
 * make_video jobs rendered by the worker, Drive folder import at scale, least-used selection.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Caller } from '../../src/context.js';
import { ToolError } from '../../src/lib/errors.js';
import { setPolicy, upsertBrand } from '../../src/services/brands.js';
import { eraseBrand } from '../../src/services/erasure.js';
import { importMedia, listMedia } from '../../src/services/media.js';
import { createPost } from '../../src/services/posts.js';
import {
  getStudioJob,
  importDriveFolder,
  listBrandAssets,
  makeVideo,
  retireBrandAsset,
  uploadBrandAsset,
} from '../../src/services/studio.js';
import { StudioWorker } from '../../src/worker/studio.js';
import { tx } from '../../src/db/pool.js';
import { upsertAccount } from '../../src/services/accounts.js';
import {
  asAdmin,
  claude,
  human,
  jpeg,
  makeDeps,
  png,
  seedAccount,
  type TestDeps,
} from '../helpers.js';

const FIX = join(import.meta.dirname, '..', 'fixtures');
let deps: TestDeps;
let brandId: string;
let music: Buffer;
let clip: Buffer;
const drive = new Map<string, Buffer>();
const downloads: string[] = [];

const json = (v: unknown, status = 200) =>
  new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });

/** A Drive with Social/Projects (two pages + a subfolder). */
async function fetchFn(input: string | URL | Request): Promise<Response> {
  const url = new URL(String(input));
  const p = url.pathname;
  const q = url.searchParams.get('q') ?? '';
  if (url.host !== 'www.googleapis.com') throw new Error(`unexpected ${url}`);
  if (p === '/drive/v3/files') {
    if (q.includes("'root' in parents") && q.includes("name = 'Social'"))
      return json({ files: [{ id: 'f_social_000001', name: 'Social' }] });
    if (q.includes("'f_social_000001' in parents") && q.includes("name = 'Projects'"))
      return json({ files: [{ id: 'f_projects_0001', name: 'Projects' }] });
    if (q.includes("'f_projects_0001' in parents")) {
      expect(url.searchParams.get('orderBy')).toBe('modifiedTime');
      if (!url.searchParams.get('pageToken'))
        return json({
          nextPageToken: 'page2',
          files: [
            { id: 'file_a_0000001', name: 'IMG_1001 site-visit.jpg', mimeType: 'image/jpeg' },
            { id: 'file_b_0000001', name: 'tiles.png', mimeType: 'image/png' },
            {
              id: 'f_kitchen_00001',
              name: 'Kitchen Refit',
              mimeType: 'application/vnd.google-apps.folder',
            },
          ],
        });
      return json({
        files: [
          { id: 'file_c_0000001', name: 'copy of site-visit.jpg', mimeType: 'image/jpeg' },
          { id: 'file_bad_000001', name: 'broken.jpg', mimeType: 'image/jpeg' },
          { id: 'file_v_0000001', name: 'walkthrough.mp4', mimeType: 'video/mp4' },
        ],
      });
    }
    if (q.includes("'f_kitchen_00001' in parents"))
      return json({
        files: [{ id: 'file_d_0000001', name: 'before demolition.jpg', mimeType: 'image/jpeg' }],
      });
    return json({ files: [] });
  }
  const id = p.split('/').pop()!;
  if (url.searchParams.get('alt') === 'media') {
    downloads.push(id);
    const body = drive.get(id);
    return body ? new Response(new Uint8Array(body)) : json({ error: { message: 'gone' } }, 404);
  }
  return json({ id, name: `${id}.bin`, mimeType: 'application/octet-stream' });
}

async function code(p: Promise<unknown>): Promise<string> {
  const e = await p.then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(ToolError);
  return (e as ToolError).code;
}

const b64 = (b: Buffer) => ({ type: 'base64' as const, data: b.toString('base64') });
const LICENCE = {
  note: 'Composed for Growistan by our in-house team; all rights held.',
  licensor: 'Growistan Ventures',
};

async function photo(color: string, w = 1200, h = 900): Promise<string> {
  const r = await importMedia(deps, claude, {
    brand: 'studio',
    source: b64(await jpeg(w, h, color)),
  });
  return (r.media as Array<{ media_id: string }>)[0]!.media_id;
}

beforeAll(async () => {
  deps = await makeDeps({
    fetchFn: fetchFn as never,
    env: { VIDEO_THREADS: '2', VIDEO_CONCURRENCY: '1' },
  });
  deps.clock.now = new Date('2026-12-07T09:00:00Z');
  music = await readFile(join(FIX, 'audio', 'tone-8s.mp3'));
  clip = await readFile(join(FIX, 'video', 'landscape-4s.mp4'));
  const r = await upsertBrand(deps, claude, {
    slug: 'studio',
    name: 'Studio Builders',
    timezone: 'Asia/Karachi',
    profile: { phone: '0300 1234567', website: 'https://www.studio.example/' },
    brand_kit: { cta: 'Book a free survey', colors: { primary: '#0B6E4F', text: '#FFFFFF' } },
  });
  brandId = (r.brand as { brand_id: string }).brand_id;
  await setPolicy(deps, human, brandId, { autonomy: 'full_auto', min_minutes_between_posts: 0 });
  await seedAccount(deps, brandId, 'mock', 'mock-1');
  await asAdmin(() =>
    tx(deps.db, (c) =>
      upsertAccount(c, deps, {
        brandId,
        platform: 'google_drive',
        remoteId: 'drive-user',
        displayName: 'Drive',
        token: 'tok-google_drive',
        refreshToken: 'refresh-drive',
        tokenExpiresAt: new Date('2030-01-01T00:00:00Z'),
      }),
    ),
  );
  drive.set('file_a_0000001', await jpeg(1600, 1200, '#884422'));
  drive.set('file_b_0000001', await png(800, 800));
  drive.set('file_c_0000001', drive.get('file_a_0000001')!); // same bytes, another name
  drive.set('file_bad_000001', Buffer.from('not an image at all'));
  drive.set('file_v_0000001', await readFile(join(FIX, 'video', 'portrait-4s-silent.mp4')));
  drive.set('file_d_0000001', await jpeg(900, 1600, '#224488'));
});
afterAll(async () => deps.close());
beforeEach(() => {
  downloads.length = 0;
});

describe('brand assets', () => {
  it('refuses music without a licence, or with an expired one; the database refuses it too', async () => {
    expect(
      await code(
        uploadBrandAsset(deps, claude, {
          brand: 'studio',
          kind: 'music',
          name: 'Tune',
          source: b64(music),
        }),
      ),
    ).toBe('licence_required');
    expect(
      await code(
        uploadBrandAsset(deps, claude, {
          brand: 'studio',
          kind: 'music',
          name: 'Tune',
          source: b64(music),
          licence: { note: 'Old stock licence ok', expires_on: '2026-01-01' },
        }),
      ),
    ).toBe('licence_expired');
    await expect(
      deps.owner.query(
        `INSERT INTO brand_assets (brand_id, kind, name, mime, bytes, sha256, storage_key, created_by)
         VALUES ($1, 'music', 'x', 'audio/mpeg', 1, 'h', 'k', 'test')`,
        [brandId],
      ),
    ).rejects.toThrow(/brand_assets_music_licence/);
  });

  it('stores licensed music with its length, and a second upload of the same file updates the licence', async () => {
    const a = await uploadBrandAsset(deps, claude, {
      brand: 'studio',
      kind: 'music',
      name: 'Tune',
      source: b64(music),
      licence: LICENCE,
    });
    expect(a.asset).toMatchObject({
      kind: 'music',
      mime: 'audio/mpeg',
      licence: LICENCE,
      retired: false,
    });
    expect((a.asset as { duration_s: number }).duration_s).toBeCloseTo(8, 0);
    const again = await uploadBrandAsset(deps, claude, {
      brand: 'studio',
      kind: 'music',
      name: 'Tune v2',
      source: b64(music),
      licence: { ...LICENCE, expires_on: '2027-12-31' },
    });
    expect(again.deduplicated).toBe(true);
    expect((again.asset as { asset_id: string }).asset_id).toBe(
      (a.asset as { asset_id: string }).asset_id,
    );
    const keys = await deps.owner.query(
      "SELECT storage_key FROM brand_assets WHERE kind = 'music'",
    );
    expect(keys.rowCount).toBe(1);
    expect(deps.storage.priv.has(keys.rows[0].storage_key)).toBe(true);
    expect([...deps.storage.priv.keys()].filter((k) => k.includes('/assets/'))).toHaveLength(1);
    const log = await deps.owner.query(
      "SELECT detail FROM audit_log WHERE action = 'asset.upload' ORDER BY id DESC LIMIT 1",
    );
    expect(log.rows[0].detail.licence.note).toBe(LICENCE.note);
  });

  it('rejects files that are not what the kind says, and too-short music', async () => {
    expect(
      await code(
        uploadBrandAsset(deps, claude, {
          brand: 'studio',
          kind: 'music',
          name: 'x',
          source: b64(await jpeg()),
          licence: LICENCE,
        }),
      ),
    ).toBe('unsupported_media');
    expect(
      await code(
        uploadBrandAsset(deps, claude, {
          brand: 'studio',
          kind: 'music',
          name: 'x',
          source: b64(clip),
          licence: LICENCE,
        }),
      ),
    ).toBe('not_audio');
    expect(
      await code(
        uploadBrandAsset(deps, claude, {
          brand: 'studio',
          kind: 'logo',
          name: 'x',
          source: b64(music),
        }),
      ),
    ).toBe('unsupported_media');
    expect(
      await code(
        uploadBrandAsset(deps, claude, {
          brand: 'studio',
          kind: 'logo',
          name: 'x',
          source: b64(clip),
        }),
      ),
    ).toBe('unsupported_media');
  });

  it('stores a logo and lists assets by kind', async () => {
    const l = await uploadBrandAsset(deps, claude, {
      brand: 'studio',
      kind: 'logo',
      name: 'Logo',
      source: b64(await png(600, 300)),
    });
    expect(l.asset).toMatchObject({ kind: 'logo', width: 600, height: 300 });
    const list = await listBrandAssets(deps, claude, { brand: 'studio', kind: 'logo' });
    expect((list.assets as unknown[]).length).toBe(1);
  });
});

describe('make_video', () => {
  // Media of other brands is checked before music.
  let p1: string;
  let p2: string;
  let v1: string;
  let musicId: string;

  beforeAll(async () => {
    p1 = await photo('#AA3322');
    p2 = await photo('#2233AA', 900, 1200);
    const v = await importMedia(deps, claude, {
      brand: 'studio',
      source: { ...b64(clip), filename: 'clip.mp4' },
    });
    v1 = (v.media as Array<{ media_id: string }>)[0]!.media_id;
    const list = await listBrandAssets(deps, claude, { brand: 'studio', kind: 'music' });
    musicId = (list.assets as Array<{ asset_id: string }>)[0]!.asset_id;
  });

  const request = () => ({
    brand: 'studio',
    preset: '15s' as const,
    aspect: '9:16' as const,
    draft: true,
    transition: 'fade' as const,
    watermark: true,
    keep_clip_audio: true,
    scenes: [
      { media_id: p1, caption: 'Before' },
      { media_id: v1 },
      { media_id: p2, caption: 'After' },
    ],
    music: { asset_id: musicId, volume: 0.6, duck: true },
  });

  it('dry_run shows the timeline with default cards from the brand, and queues nothing', async () => {
    const r = await makeVideo(deps, claude, { ...request(), dry_run: true });
    const plan = r.plan as {
      duration_s: number;
      scenes: Array<{ role: string; seconds: number }>;
      music: { licence: string };
      watermark: boolean;
    };
    expect(plan.duration_s).toBe(15);
    expect(plan.scenes.map((s) => s.role)).toEqual(['intro', 'scene', 'scene', 'scene', 'outro']);
    expect(plan.music.licence).toBe(LICENCE.note);
    expect(plan.watermark).toBe(true);
    expect((await deps.owner.query('SELECT 1 FROM studio_jobs')).rowCount).toBe(0);
  });

  it('queues a job, the worker renders it into the library, and the same request reuses it', async () => {
    const r = await makeVideo(deps, claude, request());
    expect(r.status).toBe('queued');
    const jobId = r.job_id as string;
    const again = await makeVideo(deps, claude, request());
    expect(again).toMatchObject({ job_id: jobId, reused: true });

    const worker = new StudioWorker(deps.worker);
    expect(await worker.tick()).toBe(1);
    const done = await getStudioJob(deps, claude, { brand: 'studio', job_id: jobId });
    expect(done.status).toBe('ready');
    const media = done.media as {
      media_id: string;
      kind: string;
      duration_s: number;
      width: number;
      height: number;
      tags: string[];
    };
    expect(media).toMatchObject({ kind: 'video', duration_s: 15, width: 540, height: 960 });
    expect(media.tags).toEqual(['made-video', '15s', 'draft']);
    const row = await deps.owner.query('SELECT source, sha256 FROM media WHERE id = $1', [
      media.media_id,
    ]);
    expect(row.rows[0].source).toMatchObject({
      type: 'make_video',
      job_id: jobId,
      music: { licence: LICENCE },
    });
    expect((done.result as { sha256: string }).sha256).toBe(row.rows[0].sha256);
    const log = await deps.owner.query(
      "SELECT actor, detail FROM audit_log WHERE action = 'studio.video_ready'",
    );
    expect(log.rows[0].detail.music_licence).toBe(LICENCE.note);

    // Finished: the same request answers with the same video, nothing new is queued.
    const third = await makeVideo(deps, claude, request());
    expect(third).toMatchObject({ job_id: jobId, reused: true, status: 'ready' });
    expect(await worker.tick()).toBe(0);

    // The made video is ordinary library media: it can be posted.
    const post = await createPost(deps, claude, {
      brand: 'studio',
      caption: 'Before and after',
      media_ids: [media.media_id],
      targets: ['mock'],
      per_platform: {},
      when: { type: 'draft' },
    });
    expect(post.status).toBe('draft');

    // Deleted from the library: the same request renders again (same bytes, same sha256).
    const sha = row.rows[0].sha256;
    await deps.owner.query('DELETE FROM posts WHERE brand_id = $1', [brandId]);
    await deps.owner.query('DELETE FROM media WHERE id = $1', [media.media_id]);
    const redo = await makeVideo(deps, claude, request());
    expect(redo.job_id).not.toBe(jobId);
    expect(redo.status).toBe('queued');
    await worker.tick();
    const redone = await getStudioJob(deps, claude, {
      brand: 'studio',
      job_id: redo.job_id as string,
    });
    expect((redone.result as { sha256: string }).sha256).toBe(sha);
    const old = await getStudioJob(deps, claude, { brand: 'studio', job_id: jobId });
    expect(old).toMatchObject({ status: 'failed', code: 'media_deleted' });
  }, 240_000);

  it('refuses music that was retired, whose licence expired, or that belongs to another brand', async () => {
    await upsertBrand(deps, claude, { slug: 'other', name: 'Other', timezone: 'Europe/London' });
    expect(await code(makeVideo(deps, claude, { ...request(), brand: 'other' }))).toBe(
      'media_not_found',
    );
    // Expired since upload: the clock moved past expires_on (2027-12-31).
    deps.clock.now = new Date('2028-01-02T00:00:00Z');
    expect(await code(makeVideo(deps, claude, { ...request(), preset: '30s' }))).toBe(
      'licence_expired',
    );
    deps.clock.now = new Date('2026-12-07T09:00:00Z');
    await retireBrandAsset(deps, claude, { brand: 'studio', asset_id: musicId });
    expect(await code(makeVideo(deps, claude, { ...request(), preset: '30s' }))).toBe(
      'asset_not_found',
    );
    const listed = await listBrandAssets(deps, claude, {
      brand: 'studio',
      kind: 'music',
      include_retired: true,
    });
    expect((listed.assets as Array<{ retired: boolean }>)[0]!.retired).toBe(true);
    // Uploading it again un-retires it.
    await uploadBrandAsset(deps, claude, {
      brand: 'studio',
      kind: 'music',
      name: 'Tune',
      source: b64(music),
      licence: LICENCE,
    });
    expect(await code(retireBrandAsset(deps, claude, { brand: 'studio', asset_id: p1 }))).toBe(
      'asset_not_found',
    );
  });

  it('refuses media from another brand and plans that do not fit', async () => {
    await upsertBrand(deps, claude, { slug: 'other2', name: 'Other 2', timezone: 'Europe/London' });
    expect(
      await code(makeVideo(deps, claude, { ...request(), brand: 'other2', music: undefined })),
    ).toBe('media_not_found');
    // Music of this brand, photos of the other: the music is not found there.
    const o = await importMedia(deps, claude, {
      brand: 'other2',
      source: b64(await jpeg(500, 500, '#123123')),
    });
    const op = (o.media as Array<{ media_id: string }>)[0]!.media_id;
    expect(
      await code(
        makeVideo(deps, claude, {
          ...request(),
          brand: 'other2',
          scenes: [{ media_id: op }, { media_id: op }],
        }),
      ),
    ).toBe('asset_not_found');
    const many = Array.from({ length: 12 }, () => ({ media_id: p1 }));
    expect(await code(makeVideo(deps, claude, { ...request(), scenes: many }))).toBe(
      'too_many_scenes',
    );
  });

  it('fails the job with the reason when its media is deleted before the render', async () => {
    const p3 = await photo('#33AA33');
    const r = await makeVideo(deps, claude, {
      ...request(),
      music: undefined,
      scenes: [{ media_id: p3 }, { media_id: p2 }],
    });
    await deps.owner.query('DELETE FROM media WHERE id = $1', [p3]);
    await new StudioWorker(deps.worker).tick();
    const j = await getStudioJob(deps, claude, { brand: 'studio', job_id: r.job_id as string });
    expect(j).toMatchObject({ status: 'failed', code: 'media_not_found' });
    expect(j.fix).toContain('make_video');
  });

  it('caps the jobs waiting per brand', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await makeVideo(deps, claude, {
        ...request(),
        music: undefined,
        scenes: [{ media_id: p1, caption: `Take ${i}` }, { media_id: p2 }],
      });
      ids.push(r.job_id as string);
    }
    expect(
      await code(
        makeVideo(deps, claude, {
          ...request(),
          music: undefined,
          scenes: [{ media_id: p1, caption: 'One more' }, { media_id: p2 }],
        }),
      ),
    ).toBe('too_many_jobs');
    await deps.owner.query(
      "UPDATE studio_jobs SET status = 'failed', error_code = 'test' WHERE id = ANY($1::uuid[])",
      [ids],
    );
  });

  it('a viewer of the brand can see jobs but cannot make videos or upload assets', async () => {
    await deps.owner.query(
      "INSERT INTO users (email, created_by) VALUES ('viewer@example.com', 'test')",
    );
    await deps.owner.query(
      "INSERT INTO brand_members (brand_id, user_email, role, created_by) VALUES ($1, 'viewer@example.com', 'viewer', 'test')",
      [brandId],
    );
    const viewer: Caller = {
      actor: { id: 'viewer@example.com', type: 'human', email: 'viewer@example.com' },
      brandAccess: [brandId],
    };
    expect(await code(makeVideo(deps, viewer, request()))).toBe('forbidden');
    expect(
      await code(
        uploadBrandAsset(deps, viewer, {
          brand: 'studio',
          kind: 'logo',
          name: 'x',
          source: b64(await png(10, 10)),
        }),
      ),
    ).toBe('forbidden');
    const assets = await listBrandAssets(deps, viewer, { brand: 'studio' });
    expect((assets.assets as unknown[]).length).toBeGreaterThan(0);
  });

  it('another brand cannot read this brand’s jobs or assets (RLS)', async () => {
    const job = await deps.owner.query('SELECT id FROM studio_jobs WHERE brand_id = $1 LIMIT 1', [
      brandId,
    ]);
    expect(await code(getStudioJob(deps, claude, { brand: 'other', job_id: job.rows[0].id }))).toBe(
      'job_not_found',
    );
    expect((await listBrandAssets(deps, claude, { brand: 'other' })).assets).toEqual([]);
  });
});

describe('Drive folder import (#34)', () => {
  it('walks pages and subfolders, dedups by hash, tags, records failures, and reports totals', async () => {
    const r = await importDriveFolder(deps, claude, {
      brand: 'studio',
      path: 'Social/Projects',
      recursive: true,
      max_files: 500,
      tags: ['Client Work'],
      auto_tags: true,
    });
    expect(r.status).toBe('queued');
    const worker = new StudioWorker(deps.worker);
    expect(await worker.tick()).toBe(1);
    const j = await getStudioJob(deps, claude, { brand: 'studio', job_id: r.job_id as string });
    expect(j.status).toBe('ready');
    expect(j.result).toMatchObject({
      listed: 6,
      imported: 4,
      duplicates: 1,
      already_imported: 0,
      failed: 1,
      folders: 2,
      truncated: false,
    });
    expect((j.result as { failures: Array<{ name: string }> }).failures[0]!.name).toBe(
      'broken.jpg',
    );
    const rows = await deps.owner.query<{ filename: string; tags: string[]; kind: string }>(
      "SELECT filename, tags, kind FROM media WHERE brand_id = $1 AND source->>'import_job' = $2 ORDER BY filename",
      [brandId, r.job_id],
    );
    expect(Object.fromEntries(rows.rows.map((x) => [x.filename, x.tags]))).toEqual({
      'IMG_1001 site-visit.jpg': ['client-work', 'photo', 'landscape', 'site', 'visit'],
      'before demolition.jpg': [
        'client-work',
        'photo',
        'portrait',
        'kitchen-refit',
        'before',
        'demolition',
      ],
      'tiles.png': ['client-work', 'photo', 'square', 'tiles'],
      'walkthrough.mp4': ['client-work', 'video', 'portrait', 'walkthrough'],
    });

    // Again: everything is already there, nothing is downloaded. A finished import does not block a new one.
    downloads.length = 0;
    const again = await importDriveFolder(deps, claude, {
      brand: 'studio',
      path: 'Social/Projects',
      recursive: true,
      max_files: 500,
      tags: ['Client Work'],
      auto_tags: true,
    });
    expect(again.job_id).not.toBe(r.job_id);
    await worker.tick();
    const j2 = await getStudioJob(deps, claude, {
      brand: 'studio',
      job_id: again.job_id as string,
    });
    expect(j2.result).toMatchObject({ imported: 0, already_imported: 4, failed: 1 });
    expect(downloads).toEqual(['file_c_0000001', 'file_bad_000001']); // the duplicate and the broken file are re-checked
  });

  it('stops at max_files and says so; without recursion it skips subfolders', async () => {
    await deps.owner.query("DELETE FROM media WHERE source->>'import_job' IS NOT NULL");
    const r = await importDriveFolder(deps, claude, {
      brand: 'studio',
      path: 'Social/Projects',
      recursive: false,
      max_files: 2,
      tags: [],
      auto_tags: false,
    });
    await new StudioWorker(deps.worker).tick();
    const j = await getStudioJob(deps, claude, { brand: 'studio', job_id: r.job_id as string });
    expect(j.result).toMatchObject({ imported: 2, folders: 1, truncated: true });
    expect((j.result as { note: string }).note).toContain('max_files=2');
    const tags = await deps.owner.query("SELECT tags FROM media WHERE source->>'import_job' = $1", [
      r.job_id,
    ]);
    for (const t of tags.rows) expect(t.tags).toEqual([]);
  });

  it('fails early for a wrong path, and needs Drive connected', async () => {
    expect(
      await code(
        importDriveFolder(deps, claude, {
          brand: 'studio',
          path: 'Nope',
          recursive: true,
          max_files: 5,
          tags: [],
          auto_tags: true,
        }),
      ),
    ).toBe('drive_folder_not_found');
    expect(
      await code(
        importDriveFolder(deps, claude, {
          brand: 'studio',
          recursive: true,
          max_files: 5,
          tags: [],
          auto_tags: true,
        }),
      ),
    ).toBe('missing_folder');
    expect(
      await code(
        importDriveFolder(deps, claude, {
          brand: 'other',
          path: 'Social',
          recursive: true,
          max_files: 5,
          tags: [],
          auto_tags: true,
        }),
      ),
    ).toBe('drive_not_connected');
  });
});

describe('least-used selection (#34)', () => {
  it('orders never-used media first, then the least and longest-ago used', async () => {
    await upsertBrand(deps, claude, { slug: 'pick', name: 'Pick', timezone: 'Asia/Karachi' });
    const ids: string[] = [];
    for (const c of ['#110000', '#220000', '#330000', '#440000']) {
      const r = await importMedia(deps, claude, {
        brand: 'pick',
        source: b64(await jpeg(800, 600, c)),
      });
      ids.push((r.media as Array<{ media_id: string }>)[0]!.media_id);
    }
    // Uses are posts that were not cancelled or rejected; the cancelled one does not count.
    const post = (media: string[], status = 'draft') =>
      deps.owner.query(
        `INSERT INTO posts (brand_id, status, caption, media_ids, when_spec, created_by)
         SELECT id, $2, 'x', $1::uuid[], '{}', 'test' FROM brands WHERE slug = 'pick'`,
        [media, status],
      );
    await post([ids[2]!, ids[3]!], 'cancelled');
    await post([ids[0]!, ids[1]!]);
    await post([ids[0]!]);
    const r = await listMedia(deps, claude, { brand: 'pick', order: 'least_used', limit: 2 });
    const page1 = r.media as Array<{ media_id: string; times_used: number }>;
    expect(page1.map((m) => m.times_used)).toEqual([0, 0]);
    expect(new Set(page1.map((m) => m.media_id))).toEqual(new Set([ids[2], ids[3]]));
    const r2 = await listMedia(deps, claude, {
      brand: 'pick',
      order: 'least_used',
      limit: 2,
      cursor: r.next_cursor as string,
    });
    expect(
      (r2.media as Array<{ media_id: string; times_used: number }>).map((m) => [
        m.media_id,
        m.times_used,
      ]),
    ).toEqual([
      [ids[1], 1],
      [ids[0], 2],
    ]);
    expect(r2.next_cursor).toBeNull();
    expect(
      await code(
        listMedia(deps, claude, {
          brand: 'pick',
          order: 'least_used',
          cursor: Buffer.from('2026-01-01').toString('base64url'),
        }),
      ),
    ).toBe('invalid_cursor');
    const newest = await listMedia(deps, claude, { brand: 'pick', limit: 50 });
    expect((newest.media as Array<{ times_used: number }>).length).toBe(4);
  });
});

describe('erasure covers assets', () => {
  it('deletes brand asset files with the brand', async () => {
    const keys = await deps.owner.query<{ storage_key: string }>(
      'SELECT storage_key FROM brand_assets WHERE brand_id = $1',
      [brandId],
    );
    expect(keys.rowCount).toBeGreaterThan(0);
    await eraseBrand(
      deps,
      { id: 'admin-cli:test', email: 'approver@example.com', type: 'human' },
      'studio',
      'ERASE studio',
      'test',
    );
    for (const k of keys.rows) expect(deps.storage.priv.has(k.storage_key)).toBe(false);
    expect(
      (await deps.owner.query('SELECT 1 FROM studio_jobs WHERE brand_id = $1', [brandId])).rowCount,
    ).toBe(0);
  });
});
