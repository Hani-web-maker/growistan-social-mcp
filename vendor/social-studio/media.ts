import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import type { Media } from './types';

const MAX_BYTES = 20 * 1024 * 1024;
/** Instagram feed images must be between 4:5 (0.8) and 1.91:1. */
const IG_MIN_RATIO = 0.8;
const IG_MAX_RATIO = 1.91;

export const MEDIA_FILE_RE = /^[a-f0-9]{32}(-ig)?\.jpg$/;

/**
 * Normalise any uploaded image to JPEG (Instagram accepts JPEG only), max 2048 px,
 * and make an Instagram-safe crop when the aspect ratio is outside 4:5 … 1.91:1.
 */
export async function ingestImage(
  input: Buffer,
  dataDir: string,
  now = new Date(),
): Promise<Media> {
  if (input.byteLength > MAX_BYTES) throw new Error('Image is larger than 20 MB.');
  const base = randomBytes(16).toString('hex');

  const { data, info } = await sharp(input, { failOn: 'error' })
    .rotate()
    .resize({ width: 2048, height: 2048, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 88, mozjpeg: true })
    .toBuffer({ resolveWithObject: true });

  const file = `${base}.jpg`;
  writeFileSync(join(dataDir, 'media', file), data);

  let igFile = file;
  const ratio = info.width / info.height;
  if (ratio < IG_MIN_RATIO || ratio > IG_MAX_RATIO) {
    const target = ratio < IG_MIN_RATIO ? IG_MIN_RATIO : IG_MAX_RATIO;
    const width = ratio < IG_MIN_RATIO ? info.width : Math.round(info.height * target);
    const height = ratio < IG_MIN_RATIO ? Math.round(info.width / target) : info.height;
    const ig = await sharp(data)
      .resize({ width, height, fit: 'cover', position: 'attention' })
      .jpeg({ quality: 88, mozjpeg: true })
      .toBuffer();
    igFile = `${base}-ig.jpg`;
    writeFileSync(join(dataDir, 'media', igFile), ig);
  }

  return {
    id: base,
    file,
    igFile,
    width: info.width,
    height: info.height,
    createdAt: now.toISOString(),
  };
}

/** Download an image from a URL (for "image URL" posts and the JSON API). */
export async function fetchImage(url: string, fetchFn: typeof fetch = fetch): Promise<Buffer> {
  const u = new URL(url);
  if (u.protocol !== 'https:' && u.protocol !== 'http:')
    throw new Error('Image URL must be http(s).');
  const res = await fetchFn(u, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Could not download image (HTTP ${res.status}).`);
  const type = res.headers.get('content-type') ?? '';
  if (type && !type.startsWith('image/')) throw new Error(`URL is not an image (${type}).`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength > MAX_BYTES) throw new Error('Image is larger than 20 MB.');
  return buf;
}

export function publicMediaUrl(
  publicBaseUrl: string | undefined,
  file: string,
): string | undefined {
  return publicBaseUrl ? `${publicBaseUrl}/media/${file}` : undefined;
}
