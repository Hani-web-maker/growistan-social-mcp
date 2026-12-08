import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { ToolError } from '../lib/errors.js';
import type { VideoRules } from '../rules/platforms.js';
import { runSandboxed, SandboxError, type SandboxLimits } from './sandbox.js';

/**
 * Video transcoding for platform renditions (design: docs/design/video.md).
 *
 * Every published video is re-encoded to one conservative profile that all supported
 * platforms accept: MP4, H.264 High, yuv420p, constant frame rate, closed GOPs of 2 s,
 * AAC-LC 48 kHz stereo, moov atom first (+faststart). Audio is loudness-normalised to
 * -14 LUFS integrated, -1.5 dBTP (EBU R128 measurement via ffmpeg loudnorm); -14 LUFS is our
 * choice because the major platforms normalise playback near that level.
 *
 * The output is deterministic for a given input, rules and ffmpeg build (bit-exact flags,
 * metadata stripped, fixed GOP, average-bitrate mode without VBV, which is the x264 rate
 * control that stays repeatable with several threads), which the tests prove by hash.
 */

export interface VideoProbe {
  width: number;
  height: number;
  durationMs: number;
  fps: number;
  hasAudio: boolean;
  videoCodec: string;
  container: string;
}

export interface VideoPlan {
  crop: { w: number; h: number } | null;
  width: number;
  height: number;
  fps: number;
  videoKbps: number;
  audioKbps: number;
  sampleRate: number;
  hasAudio: boolean;
  changes: string[];
}

/** Largest long side we ever output: higher costs size and time without visible gain in feeds. */
export const OUTPUT_LONG_SIDE_CAP = 1920;
/** Bits per pixel per frame used to pick a bitrate before size caps apply. */
const BITS_PER_PIXEL = 0.1;
/** Small frames still get at least this much (text and edges stay clean). */
const MIN_QUALITY_KBPS = 600;
/** Never encode below this: the result would be unwatchable. */
const MIN_VIDEO_KBPS = 250;
/** Container overhead + rate-control slack when fitting under a byte limit. */
const SIZE_SAFETY = 0.9;
/** Ratio tolerance: 1080x1920 and 1078x1918 are both "9:16". */
const RATIO_TOLERANCE = 0.01;

export const LOUDNESS = { integrated: -14, truePeak: -1.5, range: 11 } as const;

const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2);

export function ratioOk(ratio: number, min: number, max: number): boolean {
  return ratio >= min * (1 - RATIO_TOLERANCE) && ratio <= max * (1 + RATIO_TOLERANCE);
}

/** Decide crop, scale, frame rate and bitrates for one platform format. Pure; unit-tested. */
export function planVideo(src: VideoProbe, rules: VideoRules): VideoPlan {
  const changes: string[] = [];
  const durationS = src.durationMs / 1000;
  if (durationS > rules.max_duration_s.value + 0.5) {
    throw new ToolError(
      'video_too_long',
      `The video is ${durationS.toFixed(1)} s; ${rules.label} allows at most ${rules.max_duration_s.value} s.`,
      'Trim the video, or pick another format (per_platform.<platform>.format).',
    );
  }
  if (durationS < rules.min_duration_s.value - 0.05) {
    throw new ToolError(
      'video_too_short',
      `The video is ${durationS.toFixed(1)} s; ${rules.label} needs at least ${rules.min_duration_s.value} s.`,
      'Use a longer clip.',
    );
  }

  let w = src.width;
  let h = src.height;
  let crop: VideoPlan['crop'] = null;
  if (!ratioOk(w / h, rules.min_ratio.value, rules.max_ratio.value)) {
    const r = rules.recommended_ratio;
    const cw = w / h > r ? even(h * r) : even(w);
    const ch = w / h > r ? even(h) : even(w / r);
    crop = { w: cw, h: ch };
    changes.push(`centre-cropped ${w}x${h} to ${cw}x${ch} (${ratioText(r)})`);
    w = cw;
    h = ch;
  }

  const maxLong = Math.min(rules.max_long_side.value, OUTPUT_LONG_SIDE_CAP);
  let scale = Math.min(1, maxLong / Math.max(w, h));
  const minShort = rules.min_short_side?.value;
  if (minShort && Math.min(w, h) * scale < minShort) scale = minShort / Math.min(w, h);
  // After a crop the frame is the target ratio: derive the second side from that ratio, so
  // rounding of the crop does not drift the output off it (540x960, not 540x962).
  const ratio = crop ? rules.recommended_ratio : w / h;
  let width: number;
  let height: number;
  if (scale === 1) {
    width = w;
    height = h;
  } else if (ratio <= 1) {
    width = even(w * scale);
    height = even(width / ratio);
  } else {
    height = even(h * scale);
    width = even(height * ratio);
  }
  if (width !== w || height !== h) changes.push(`scaled to ${width}x${height}`);

  const srcFps = src.fps > 0 && Number.isFinite(src.fps) ? src.fps : 30;
  const fps =
    Math.round(Math.min(Math.max(srcFps, rules.min_fps.value), rules.max_fps.value) * 1000) / 1000;
  if (Math.abs(fps - srcFps) > 0.01) changes.push(`frame rate ${round2(srcFps)} → ${fps} fps`);

  const audioKbps = src.hasAudio ? rules.audio_bitrate_kbps.value : 0;
  const quality = Math.max(
    MIN_QUALITY_KBPS,
    Math.round((width * height * fps * BITS_PER_PIXEL) / 1000),
  );
  const sizeBudget =
    Math.floor((rules.max_bytes.value * 8 * SIZE_SAFETY) / Math.max(durationS, 1) / 1000) -
    audioKbps;
  const videoKbps = Math.min(quality, rules.max_bitrate_kbps.value, sizeBudget);
  if (videoKbps < MIN_VIDEO_KBPS) {
    throw new ToolError(
      'cannot_compress',
      `The video is too long to fit ${rules.label}'s ${Math.round(rules.max_bytes.value / 1048576)} MB limit at a watchable quality.`,
      'Trim the video.',
    );
  }
  changes.push(
    `re-encoded to H.264/AAC MP4 at ${videoKbps} kbps${src.hasAudio ? `, audio normalised to ${LOUDNESS.integrated} LUFS` : ''}, metadata stripped`,
  );
  return {
    crop,
    width,
    height,
    fps,
    videoKbps,
    audioKbps,
    sampleRate: rules.audio_sample_rate.value,
    hasAudio: src.hasAudio,
    changes,
  };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

function ratioText(r: number): string {
  const known: Array<[number, string]> = [
    [9 / 16, '9:16'],
    [4 / 5, '4:5'],
    [1, '1:1'],
    [16 / 9, '16:9'],
    [1.91, '1.91:1'],
  ];
  return known.find(([v]) => Math.abs(v - r) < 0.005)?.[1] ?? `${round2(r)}:1`;
}

// ---------------- ffmpeg / ffprobe ----------------

export interface VideoJobLimits {
  timeoutMs: number;
  threads: number;
  memoryBytes: number;
  maxOutputBytes: number;
}

export const DEFAULT_VIDEO_LIMITS: VideoJobLimits = {
  timeoutMs: 25 * 60_000,
  threads: Math.max(1, Math.min(4, availableParallelism() - 1)),
  memoryBytes: 4 * 1024 ** 3,
  maxOutputBytes: 2 * 1024 ** 3,
};

/** The demuxer to force, from magic bytes. Anything else is refused (no playlist/concat/image2 tricks). */
export async function demuxerFor(path: string): Promise<'mov' | 'matroska'> {
  const fh = await open(path, 'r');
  try {
    const head = Buffer.alloc(12);
    await fh.read(head, 0, 12, 0);
    if (head.subarray(4, 8).toString('latin1') === 'ftyp') return 'mov';
    if (head.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return 'matroska';
  } finally {
    await fh.close();
  }
  throw new ToolError(
    'unsupported_media',
    'The file is not an MP4/MOV or WebM/MKV video.',
    'Export it as MP4 (H.264/AAC) and import again.',
  );
}

/** Input options that keep ffmpeg on the one local file it was given. */
function inputArgs(fmt: 'mov' | 'matroska', file: string): string[] {
  return [
    '-protocol_whitelist',
    'file',
    ...(fmt === 'mov' ? ['-enable_drefs', '0'] : []),
    '-f',
    fmt,
    '-i',
    file,
  ];
}

function limitsFor(dir: string, l: VideoJobLimits, timeoutMs = l.timeoutMs): SandboxLimits {
  return {
    cwd: dir,
    timeoutMs,
    cpuSeconds: Math.ceil((timeoutMs / 1000) * l.threads),
    memoryBytes: l.memoryBytes,
    maxFileBytes: l.maxOutputBytes,
  };
}

export async function probeVideoFile(
  dir: string,
  file: string,
  limits: VideoJobLimits = DEFAULT_VIDEO_LIMITS,
): Promise<VideoProbe> {
  const fmt = await demuxerFor(file);
  let stdout: string;
  try {
    ({ stdout } = await runSandboxed(
      'ffprobe',
      [
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_streams',
        '-show_format',
        ...inputArgs(fmt, file).slice(0, -2),
        file,
      ],
      limitsFor(dir, limits, 60_000),
    ));
  } catch (err) {
    throw unreadable(err);
  }
  const info = JSON.parse(stdout) as {
    streams?: Array<Record<string, unknown>>;
    format?: { duration?: string; format_name?: string };
  };
  const v = info.streams?.find((s) => s.codec_type === 'video');
  if (!v) throw unreadable(new Error('no video stream'));
  const sideRot = (v.side_data_list as Array<{ rotation?: number }> | undefined)?.find(
    (d) => d.rotation !== undefined,
  )?.rotation;
  const rot = Number(sideRot ?? (v.tags as Record<string, string> | undefined)?.rotate ?? 0);
  const swap = Math.abs(rot) % 180 === 90;
  const w = Number(v.width);
  const h = Number(v.height);
  const [num, den] = String(v.avg_frame_rate ?? '0/1')
    .split('/')
    .map(Number) as [number, number];
  const durationMs = Math.round(Number(info.format?.duration ?? v.duration ?? 0) * 1000);
  if (!w || !h || !durationMs) throw unreadable(new Error('missing size or duration'));
  return {
    width: swap ? h : w,
    height: swap ? w : h,
    durationMs,
    fps: den ? num / den : 0,
    hasAudio: Boolean(info.streams?.some((s) => s.codec_type === 'audio')),
    videoCodec: String(v.codec_name ?? 'unknown'),
    container: String(info.format?.format_name ?? fmt),
  };
}

function unreadable(err: unknown): ToolError {
  const why = err instanceof SandboxError ? err.reason : 'failed';
  return new ToolError(
    'unsupported_media',
    `The video could not be read (${why}).`,
    'Export it again as MP4 (H.264/AAC) and import it.',
  );
}

/** Build the ffmpeg argument list for a plan (exported for tests). */
export function transcodeArgs(
  fmt: 'mov' | 'matroska',
  input: string,
  output: string,
  plan: VideoPlan,
  threads: number,
): string[] {
  const gop = Math.max(1, Math.round(plan.fps * 2));
  const vf = [
    ...(plan.crop ? [`crop=${plan.crop.w}:${plan.crop.h}`] : []),
    `scale=${plan.width}:${plan.height}:flags=lanczos`,
    `fps=${plan.fps}`,
    'format=yuv420p',
    'setsar=1',
  ].join(',');
  const audio = plan.hasAudio
    ? [
        '-map',
        '0:a:0',
        '-af',
        `loudnorm=I=${LOUDNESS.integrated}:TP=${LOUDNESS.truePeak}:LRA=${LOUDNESS.range},aresample=${plan.sampleRate}`,
        '-c:a',
        'aac',
        '-b:a',
        `${plan.audioKbps}k`,
        '-ar',
        String(plan.sampleRate),
        '-ac',
        '2',
        '-flags:a',
        '+bitexact',
      ]
    : ['-an'];
  return [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    ...inputArgs(fmt, input),
    '-map',
    '0:v:0',
    '-vf',
    vf,
    '-c:v',
    'libx264',
    '-preset',
    'medium',
    '-profile:v',
    'high',
    '-level:v',
    '4.2',
    // Average bitrate without VBV: x264's VBV rate control is not repeatable with frame
    // threads (measured), and determinism is a requirement. The size budget in planVideo
    // already includes slack, and the output size is checked after encoding.
    '-b:v',
    `${plan.videoKbps}k`,
    '-g',
    String(gop),
    '-keyint_min',
    String(gop),
    '-sc_threshold',
    '0',
    '-flags:v',
    '+cgop+bitexact',
    '-threads',
    String(threads),
    ...audio,
    '-map_metadata',
    '-1',
    '-map_chapters',
    '-1',
    '-fflags',
    '+bitexact',
    '-movflags',
    '+faststart',
    '-f',
    'mp4',
    output,
  ];
}

export interface VideoOutput {
  path: string;
  bytes: number;
  sha256: string;
  probe: VideoProbe;
  plan: VideoPlan;
}

/** Transcode `input` (in the job dir) for one platform format. */
export async function transcodeVideo(
  dir: string,
  input: string,
  rules: VideoRules,
  limits: VideoJobLimits = DEFAULT_VIDEO_LIMITS,
): Promise<VideoOutput> {
  const fmt = await demuxerFor(input);
  const src = await probeVideoFile(dir, input, limits);
  const plan = planVideo(src, rules);
  const out = join(dir, 'out.mp4');
  try {
    await runSandboxed(
      'ffmpeg',
      transcodeArgs(fmt, input, out, plan, limits.threads),
      limitsFor(dir, limits),
    );
  } catch (err) {
    const reason = err instanceof SandboxError ? err.reason : 'failed';
    throw new ToolError(
      reason === 'timeout' ? 'video_processing_timeout' : 'video_processing_failed',
      reason === 'timeout'
        ? 'The video took too long to convert.'
        : `The video could not be converted (${(err as Error).message}).`,
      'Export a shorter or standard MP4 (H.264/AAC) and import it again.',
    );
  }
  const bytes = (await stat(out)).size;
  if (bytes > rules.max_bytes.value) {
    throw new ToolError(
      'cannot_compress',
      `The converted video is ${Math.round(bytes / 1048576)} MB, over ${rules.label}'s limit.`,
      'Trim the video.',
    );
  }
  const probe = await probeVideoFile(dir, out, limits);
  return { path: out, bytes, sha256: await sha256File(out), probe, plan };
}

/** Extract a JPEG cover frame at `atMs` (clamped into the video) from a transcoded file. */
export async function extractCover(
  dir: string,
  video: string,
  durationMs: number,
  atMs: number | undefined,
  limits: VideoJobLimits = DEFAULT_VIDEO_LIMITS,
): Promise<string> {
  const at = Math.max(0, Math.min(atMs ?? Math.min(1000, durationMs / 2), durationMs - 100));
  const out = join(dir, 'cover.jpg');
  try {
    await runSandboxed(
      'ffmpeg',
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-ss',
        (at / 1000).toFixed(3),
        ...inputArgs('mov', video),
        '-frames:v',
        '1',
        '-q:v',
        '3',
        '-fflags',
        '+bitexact',
        '-flags:v',
        '+bitexact',
        '-f',
        'image2',
        '-c:v',
        'mjpeg',
        out,
      ],
      limitsFor(dir, limits, 60_000),
    );
  } catch (err) {
    throw new ToolError(
      'video_processing_failed',
      `Could not extract a cover frame (${(err as Error).message}).`,
      'Try another cover time.',
    );
  }
  return out;
}

export async function sha256File(path: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest('hex');
}
