import { stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { ToolError } from '../lib/errors.js';
import { runSandboxed, SandboxError, type SandboxLimits } from '../media/sandbox.js';
import {
  demuxerFor,
  probeVideoFile,
  sha256File,
  type VideoJobLimits,
  type VideoProbe,
} from '../media/video.js';
import type { AudioFormat } from './audio.js';
import type { Palette } from './color.js';
import { captionPlate, textImage } from './text.js';
import { buildRenderArgs, STILL_SCALE, type GraphFiles } from './video-graph.js';
import type { VideoPlan } from './video-spec.js';

export interface Cards {
  intro?: { title: string; subtitle?: string };
  outro?: { text: string; contact?: string };
}

export interface RenderJob {
  /** The job's private temp directory; every file ffmpeg sees is in it. */
  dir: string;
  plan: VideoPlan;
  /** Local file of each plan scene's media (undefined for cards). */
  sceneFiles: Array<string | undefined>;
  cards: Cards;
  palette: Palette;
  logo?: Buffer;
  music?: { file: string; fmt: AudioFormat };
  limits: VideoJobLimits;
  maxBytes: number;
}

export interface RenderOutput {
  path: string;
  bytes: number;
  sha256: string;
  probe: VideoProbe;
}

function sandboxLimits(dir: string, l: VideoJobLimits): SandboxLimits {
  return {
    cwd: dir,
    timeoutMs: l.timeoutMs,
    cpuSeconds: Math.ceil((l.timeoutMs / 1000) * l.threads),
    memoryBytes: l.memoryBytes,
    maxFileBytes: l.maxOutputBytes,
  };
}

/** A photo, cover-cropped (keeping the most interesting part) to the still size. */
async function stillFromImage(src: string, w: number, h: number, out: string): Promise<void> {
  await sharp(src, { limitInputPixels: 100_000_000 })
    .rotate()
    .resize(w, h, { fit: 'cover', position: sharp.strategy.attention })
    .removeAlpha()
    .png({ compressionLevel: 3 })
    .toFile(out);
}

/** A title or closing card: brand colour, logo, text; drawn at still size. */
async function card(
  w: number,
  h: number,
  palette: Palette,
  logo: Buffer | undefined,
  lines: Array<{ text: string; size: number; weight: 'Bold' | 'Medium' }>,
  out: string,
): Promise<void> {
  const unit = Math.min(w, h);
  const parts: Array<{ input: Buffer; width: number; height: number }> = [];
  if (logo) {
    const box = Math.round(unit * 0.28);
    const { data, info } = await sharp(logo)
      .resize(box, box, { fit: 'inside' })
      .png()
      .toBuffer({ resolveWithObject: true });
    parts.push({ input: data, width: info.width, height: info.height });
  }
  for (const l of lines) {
    const t = await textImage({
      text: l.text,
      width: Math.round(w * 0.84),
      maxHeight: Math.round(h * 0.3),
      sizePx: Math.round(unit * l.size),
      minSizePx: Math.round(unit * l.size * 0.45),
      color: palette.onPrimary,
      weight: l.weight,
    });
    parts.push({ input: t.png, width: t.width, height: t.height });
  }
  const gap = Math.round(unit * 0.04);
  const total = parts.reduce((s, p) => s + p.height, 0) + gap * (parts.length - 1);
  let top = Math.round((h - total) / 2);
  const layers = parts.map((p) => {
    const layer = { input: p.input, left: Math.round((w - p.width) / 2), top };
    top += p.height + gap;
    return layer;
  });
  await sharp({ create: { width: w, height: h, channels: 3, background: palette.primary } })
    .composite(layers)
    .removeAlpha()
    .png({ compressionLevel: 3 })
    .toFile(out);
}

export async function renderVideo(job: RenderJob): Promise<RenderOutput> {
  const { plan, dir, palette } = job;
  const sw = Math.round(plan.width * STILL_SCALE);
  const sh = Math.round(plan.height * STILL_SCALE);
  const unit = Math.min(plan.width, plan.height);
  const files: GraphFiles = { scenes: [], captions: new Map() };

  for (const s of plan.scenes) {
    const name = `scene-${s.index}`;
    if (s.kind === 'card') {
      const lines =
        s.role === 'intro'
          ? [
              { text: job.cards.intro!.title, size: 0.11, weight: 'Bold' as const },
              ...(job.cards.intro!.subtitle
                ? [{ text: job.cards.intro!.subtitle, size: 0.055, weight: 'Medium' as const }]
                : []),
            ]
          : [
              { text: job.cards.outro!.text, size: 0.09, weight: 'Bold' as const },
              ...(job.cards.outro!.contact
                ? [{ text: job.cards.outro!.contact, size: 0.06, weight: 'Medium' as const }]
                : []),
            ];
      await card(sw, sh, palette, job.logo, lines, join(dir, `${name}.png`));
      files.scenes.push({ file: `${name}.png` });
    } else if (s.kind === 'image') {
      await stillFromImage(job.sceneFiles[s.index]!, sw, sh, join(dir, `${name}.png`));
      files.scenes.push({ file: `${name}.png` });
    } else {
      const src = job.sceneFiles[s.index]!;
      files.scenes.push({
        file: src.startsWith(dir) ? src.slice(dir.length + 1) : src,
        fmt: await demuxerFor(src),
      });
    }
    if (s.caption) {
      const plate = await captionPlate({
        text: s.caption,
        width: Math.round(plan.width * 0.88),
        maxHeight: Math.round(plan.height * (plan.height > plan.width ? 0.24 : 0.3)),
        sizePx: Math.round(unit * 0.058),
        minSizePx: Math.round(unit * 0.034),
        color: palette.onPrimary,
        weight: 'Bold',
        boxColor: palette.primary,
        boxOpacity: 0.86,
        padding: Math.round(unit * 0.03),
        radius: Math.round(unit * 0.02),
      });
      await writeFile(join(dir, `caption-${s.index}.png`), plate.png);
      files.captions.set(s.index, {
        file: `caption-${s.index}.png`,
        width: plate.width,
        height: plate.height,
      });
    }
  }

  if (job.logo && plan.watermark) {
    const box = Math.round(unit * 0.16);
    const { data, info } = await sharp(job.logo)
      .resize(box, box, { fit: 'inside' })
      .ensureAlpha()
      // 85 % opacity: present but not shouting (alpha multiplied by a tiled 85 % pixel).
      .composite([
        {
          input: Buffer.from([255, 255, 255, 217]),
          raw: { width: 1, height: 1, channels: 4 },
          tile: true,
          blend: 'dest-in',
        },
      ])
      .png()
      .toBuffer({ resolveWithObject: true });
    await writeFile(join(dir, 'watermark.png'), data);
    files.watermark = { file: 'watermark.png', width: info.width, height: info.height };
  }
  if (job.music && plan.music) files.music = job.music;

  const out = join(dir, 'out.mp4');
  try {
    await runSandboxed(
      'ffmpeg',
      buildRenderArgs(plan, files, 'out.mp4', { threads: job.limits.threads }),
      sandboxLimits(dir, job.limits),
    );
  } catch (err) {
    const reason = err instanceof SandboxError ? err.reason : 'failed';
    throw new ToolError(
      reason === 'timeout' ? 'video_processing_timeout' : 'video_processing_failed',
      reason === 'timeout'
        ? 'The video took too long to render.'
        : `The video could not be rendered (${(err as Error).message}).`,
      reason === 'timeout'
        ? 'Use a shorter preset or fewer clips, or try draft:true first.'
        : 'Check that each clip plays, or replace it, and try again.',
    );
  }
  const bytes = (await stat(out)).size;
  if (bytes > job.maxBytes) {
    throw new ToolError(
      'video_too_large',
      `The rendered video is ${Math.round(bytes / 1048576)} MB, over the library limit.`,
      'Use a shorter preset.',
    );
  }
  const probe = await probeVideoFile(dir, out, job.limits);
  return { path: out, bytes, sha256: await sha256File(out), probe };
}
