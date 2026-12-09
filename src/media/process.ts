import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { ToolError } from '../lib/errors.js';
import type { ImageRules } from '../rules/platforms.js';

const run = promisify(execFile);

export interface Probe {
  kind: 'image' | 'video';
  mime: string;
  width: number;
  height: number;
  durationMs?: number;
  details: Record<string, unknown>;
}

const IMAGE_MIME: Record<string, string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  heif: 'image/heif',
  avif: 'image/avif',
  tiff: 'image/tiff',
};

/** Hard ceiling on decoded pixels: stops decompression bombs. */
const MAX_INPUT_PIXELS = 100_000_000;

function looksLikeVideo(buf: Buffer): boolean {
  const box = buf.subarray(4, 8).toString('latin1');
  return box === 'ftyp' || buf.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
}

export async function probe(buf: Buffer): Promise<Probe> {
  if (buf.length < 12) throw unsupported();
  if (
    looksLikeVideo(buf) &&
    !/^(heic|heix|mif1|avif)/.test(buf.subarray(8, 12).toString('latin1'))
  ) {
    return probeVideo(buf);
  }
  try {
    const meta = await sharp(buf, {
      limitInputPixels: MAX_INPUT_PIXELS,
      failOn: 'error',
    }).metadata();
    const mime = meta.format ? IMAGE_MIME[meta.format] : undefined;
    if (!mime || !meta.width || !meta.height) throw unsupported();
    // EXIF orientations 5–8 rotate by 90°: report the dimensions people actually see.
    const swap = (meta.orientation ?? 1) >= 5;
    return {
      kind: 'image',
      mime,
      width: swap ? meta.height : meta.width,
      height: swap ? meta.width : meta.height,
      details: {
        format: meta.format,
        space: meta.space,
        hasAlpha: meta.hasAlpha,
        pages: meta.pages ?? 1,
      },
    };
  } catch (err) {
    if (err instanceof ToolError) throw err;
    if (/pixel limit/i.test((err as Error).message)) {
      throw new ToolError(
        'image_too_large',
        'The image has too many pixels (over 100 MP).',
        'Use a smaller image.',
      );
    }
    throw unsupported();
  }
}

async function probeVideo(buf: Buffer): Promise<Probe> {
  const dir = await mkdtemp(join(tmpdir(), 'gsm-probe-'));
  const file = join(dir, 'in');
  try {
    await writeFile(file, buf);
    const { stdout } = await run(
      'ffprobe',
      ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file],
      { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
    );
    const info = JSON.parse(stdout) as {
      streams?: Array<Record<string, unknown>>;
      format?: { duration?: string; format_name?: string };
    };
    const v = info.streams?.find((s) => s.codec_type === 'video');
    if (!v) throw unsupported();
    const rot = Number((v.tags as Record<string, string> | undefined)?.rotate ?? 0);
    const w = Number(v.width);
    const h = Number(v.height);
    const swap = Math.abs(rot) % 180 === 90;
    const [num, den] = String(v.avg_frame_rate ?? '0/1')
      .split('/')
      .map(Number) as [number, number];
    return {
      kind: 'video',
      mime: 'video/mp4',
      width: swap ? h : w,
      height: swap ? w : h,
      durationMs: Math.round(Number(info.format?.duration ?? 0) * 1000),
      details: {
        container: info.format?.format_name,
        video_codec: v.codec_name,
        fps: den ? Math.round((num / den) * 100) / 100 : null,
        audio_codec: info.streams?.find((s) => s.codec_type === 'audio')?.codec_name ?? null,
      },
    };
  } catch (err) {
    if (err instanceof ToolError) throw err;
    throw unsupported();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function unsupported(): ToolError {
  return new ToolError(
    'unsupported_media',
    'The file is not a supported image (JPEG, PNG, WebP, GIF, HEIF, AVIF, TIFF) or video (MP4/MOV/WebM).',
    'Export it as JPEG or MP4 and import again.',
  );
}

export interface Rendition {
  body: Buffer;
  width: number;
  height: number;
  bytes: number;
  changes: string[];
}

/**
 * Build a platform-safe JPEG: auto-orient, sRGB, white background for transparency,
 * crop into the allowed aspect-ratio band (attention-based, as in social-studio), cap the
 * width and pixel count, then step quality (and if needed size) down until it fits.
 * Metadata (including GPS) is stripped.
 */
export async function imageRendition(input: Buffer, rules: ImageRules): Promise<Rendition> {
  const changes: string[] = [];
  const base = sharp(input, { limitInputPixels: MAX_INPUT_PIXELS }).rotate().toColorspace('srgb');
  const { data: oriented, info } = await base
    .flatten({ background: '#ffffff' })
    .png()
    .toBuffer({ resolveWithObject: true });
  let w = info.width;
  let h = info.height;
  let pipeline = sharp(oriented);

  const ratio = w / h;
  const min = rules.min_ratio?.value;
  const max = rules.max_ratio?.value;
  if (min !== undefined && ratio < min) {
    const nh = Math.round(w / min);
    pipeline = pipeline.resize({
      width: w,
      height: nh,
      fit: 'cover',
      position: sharp.strategy.attention,
    });
    changes.push(`cropped ${w}x${h} to ${w}x${nh} (${min}:1)`);
    h = nh;
  } else if (max !== undefined && ratio > max) {
    const nw = Math.round(h * max);
    pipeline = pipeline.resize({
      width: nw,
      height: h,
      fit: 'cover',
      position: sharp.strategy.attention,
    });
    changes.push(`cropped ${w}x${h} to ${nw}x${h} (${max}:1)`);
    w = nw;
  }
  const cropped = await pipeline.png().toBuffer();

  let targetW = Math.min(w, rules.max_width.value);
  if (rules.max_pixels && targetW * Math.round((targetW * h) / w) > rules.max_pixels.value) {
    targetW = Math.floor(Math.sqrt((rules.max_pixels.value * w) / h));
  }
  if (targetW < w) changes.push(`resized to ${targetW}px wide`);

  for (let scale = 1; scale >= 0.4; scale -= 0.15) {
    const width = Math.max(1, Math.round(targetW * scale));
    for (const quality of [88, 82, 75, 68]) {
      const { data, info: out } = await sharp(cropped)
        .resize({ width, withoutEnlargement: true })
        .jpeg({ quality, mozjpeg: true, chromaSubsampling: '4:2:0' })
        .toBuffer({ resolveWithObject: true });
      if (data.length <= rules.max_bytes.value) {
        if (quality !== 88 || scale !== 1)
          changes.push(`compressed (quality ${quality}, ${out.width}px)`);
        changes.push('converted to JPEG, metadata stripped');
        return { body: data, width: out.width, height: out.height, bytes: data.length, changes };
      }
    }
  }
  throw new ToolError(
    'cannot_compress',
    'The image cannot be compressed under the platform size limit.',
    'Use a simpler or smaller image.',
  );
}
