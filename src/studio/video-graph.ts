import { LOUDNESS } from '../media/video.js';
import type { AudioFormat } from './audio.js';
import { startFrames, TRANSITIONS, type Motion, type VideoPlan } from './video-spec.js';

/**
 * The ffmpeg command for a make_video plan (pure: tested without running ffmpeg).
 *
 * Inputs are only files in the job directory, each opened with a forced demuxer and
 * `-protocol_whitelist file`: stills and text plates are PNGs we made with sharp (image2,
 * pattern matching off), clips are the brand's originals (mov/matroska, chosen from magic
 * bytes, external references off), music is the licensed asset (format from magic bytes).
 *
 * Determinism: filters run single-threaded, x264 uses sliced threads (frame threads are not
 * repeatable: measured, see docs/design/studio.md), and every bitexact flag is set.
 */

export const STILL_SCALE = 1.5;
export const SAMPLE_RATE = 48_000;
const SAMPLES_PER_FRAME = SAMPLE_RATE / 30;

export interface GraphFiles {
  /** One per plan scene: a still PNG (images and cards) or a clip with its demuxer. */
  scenes: Array<{ file: string; fmt?: 'mov' | 'matroska' }>;
  /** Caption plates by scene index, with their size in pixels. */
  captions: Map<number, { file: string; width: number; height: number }>;
  watermark?: { file: string; width: number; height: number };
  music?: { file: string; fmt: AudioFormat };
}

export interface EncodeOptions {
  threads: number;
}

const sec = (frames: number) => (frames / 30).toFixed(6);

function still(file: string): string[] {
  return ['-protocol_whitelist', 'file', '-f', 'image2', '-pattern_type', 'none', '-i', file];
}

/**
 * A PNG held for `frames` frames. The repeat happens inside the filter graph (`loop`), which
 * makes frames only when the overlay asks for them: a looping *input* would decode ahead of
 * the slow Ken Burns streams and queue gigabytes of frames (measured: out of memory).
 */
function heldStill(idx: number, frames: number): string {
  return `[${idx}:v]format=rgba,loop=loop=${Math.max(0, frames - 1)}:size=1:start=0,setpts=N/30/TB`;
}

/** zoompan expressions for a Ken Burns move over `frames` frames; p goes 0 → 1. */
export function motionExpr(motion: Motion, frames: number): { z: string; x: string; y: string } {
  const p = `(on/${Math.max(1, frames - 1)})`;
  const cx = 'iw/2-(iw/zoom/2)';
  const cy = 'ih/2-(ih/zoom/2)';
  switch (motion) {
    case 'zoom_in':
      return { z: `1+0.12*${p}`, x: cx, y: cy };
    case 'zoom_out':
      return { z: `1.12-0.12*${p}`, x: cx, y: cy };
    case 'pan_right':
      return { z: '1.12', x: `(iw-iw/zoom)*${p}`, y: cy };
    case 'pan_left':
      return { z: '1.12', x: `(iw-iw/zoom)*(1-${p})`, y: cy };
    case 'none':
      return { z: '1', x: '0', y: '0' };
  }
}

/** Where a caption plate goes: centred, in the lower third, above the platforms' own UI. */
export function captionPosition(
  plan: Pick<VideoPlan, 'width' | 'height'>,
  plate: { width: number; height: number },
): { x: number; y: number } {
  const portrait = plan.height > plan.width;
  const centre = plan.height * (portrait ? 0.7 : 0.78);
  const bottom = plan.height * (portrait ? 0.86 : 0.92);
  const y = Math.max(
    0,
    Math.min(Math.round(centre - plate.height / 2), Math.round(bottom - plate.height)),
  );
  return { x: Math.round((plan.width - plate.width) / 2), y };
}

export function watermarkPosition(
  plan: Pick<VideoPlan, 'width' | 'height'>,
  mark: { width: number; height: number },
): { x: number; y: number } {
  const margin = Math.round(Math.min(plan.width, plan.height) * 0.04);
  return { x: plan.width - mark.width - margin, y: margin };
}

export function buildRenderArgs(
  plan: VideoPlan,
  files: GraphFiles,
  output: string,
  enc: EncodeOptions,
): string[] {
  if (files.scenes.length !== plan.scenes.length) throw new Error('one file per scene');
  const inputs: string[] = [];
  let n = 0;
  const graph: string[] = [];
  const W = plan.width;
  const H = plan.height;
  const x = plan.transitionFrames;
  const starts = startFrames(plan.scenes, x);
  const totalSamples = plan.totalFrames * SAMPLES_PER_FRAME;

  // ---- video, one labelled stream per scene ----
  const audioInputs = new Map<number, number>();
  plan.scenes.forEach((s, i) => {
    const f = files.scenes[i]!;
    const idx = n++;
    if (s.kind === 'video') {
      const take = Math.min(s.clipFrames ?? s.frames, s.frames);
      inputs.push(
        '-protocol_whitelist',
        'file',
        ...(f.fmt === 'mov' ? ['-enable_drefs', '0'] : []),
        '-ss',
        (s.clipStartS ?? 0).toFixed(3),
        '-t',
        sec(take),
        '-f',
        f.fmt ?? 'mov',
        '-i',
        f.file,
      );
      graph.push(
        `[${idx}:v]scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${W}:${H},fps=30,setsar=1,format=yuv420p,` +
          `tpad=stop_mode=clone:stop=${s.frames},trim=end_frame=${s.frames},setpts=PTS-STARTPTS[s${i}]`,
      );
      if (s.clipAudio) audioInputs.set(i, idx);
    } else {
      inputs.push(...still(f.file));
      const m = motionExpr(s.motion, s.frames);
      graph.push(
        `[${idx}:v]format=yuv420p,zoompan=z='${m.z}':x='${m.x}':y='${m.y}':d=${s.frames}:s=${W}x${H}:fps=30,` +
          `setsar=1,trim=end_frame=${s.frames},setpts=PTS-STARTPTS[s${i}]`,
      );
    }
    const cap = files.captions.get(i);
    if (cap) {
      const c = n++;
      inputs.push(...still(cap.file));
      const pos = captionPosition(plan, cap);
      const fadeIn = sec(i === 0 ? 6 : x + 3);
      const fadeOut = sec(Math.max(s.frames - x - 9, x + 12));
      graph.push(
        `${heldStill(c, s.frames)},fade=t=in:st=${fadeIn}:d=0.25:alpha=1,fade=t=out:st=${fadeOut}:d=0.25:alpha=1[c${i}]`,
        `[s${i}][c${i}]overlay=x=${pos.x}:y=${pos.y}:eof_action=pass,format=yuv420p[t${i}]`,
      );
    } else {
      graph.push(`[s${i}]null[t${i}]`);
    }
  });

  // ---- join the scenes ----
  const xf = TRANSITIONS[plan.transition];
  if (plan.scenes.length === 1) {
    graph.push('[t0]null[joined]');
  } else if (!xf) {
    graph.push(
      `${plan.scenes.map((_, i) => `[t${i}]`).join('')}concat=n=${plan.scenes.length}:v=1:a=0[joined]`,
    );
  } else {
    let prev = 't0';
    for (let i = 1; i < plan.scenes.length; i++) {
      const out = i === plan.scenes.length - 1 ? 'joined' : `j${i}`;
      graph.push(
        `[${prev}][t${i}]xfade=transition=${xf}:duration=${sec(x)}:offset=${sec(starts[i]!)}[${out}]`,
      );
      prev = out;
    }
  }

  // ---- watermark, then pin the exact frame count ----
  let video = 'joined';
  if (files.watermark && plan.watermark) {
    const w = n++;
    inputs.push(...still(files.watermark.file));
    const pos = watermarkPosition(plan, files.watermark);
    graph.push(
      `${heldStill(w, plan.totalFrames)}[mark]`,
      `[${video}][mark]overlay=x=${pos.x}:y=${pos.y}:eof_action=pass:` +
        `enable='between(n,${plan.watermark.from},${plan.watermark.to - 1})',format=yuv420p[wm]`,
    );
    video = 'wm';
  }
  graph.push(
    `[${video}]tpad=stop_mode=clone:stop=2,trim=end_frame=${plan.totalFrames},setpts=PTS-STARTPTS[vout]`,
  );

  // ---- audio ----
  const fmt = 'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo';
  let voice: string | null = null;
  if (audioInputs.size > 0) {
    plan.scenes.forEach((s, i) => {
      const samples = s.frames * SAMPLES_PER_FRAME;
      const a = audioInputs.get(i);
      graph.push(
        a !== undefined
          ? `[${a}:a]aresample=${SAMPLE_RATE},${fmt},apad,atrim=end_sample=${samples},asetpts=PTS-STARTPTS[a${i}]`
          : `anullsrc=r=${SAMPLE_RATE}:cl=stereo,${fmt},atrim=end_sample=${samples}[a${i}]`,
      );
    });
    if (plan.scenes.length === 1) {
      graph.push('[a0]anull[voice]');
    } else if (!xf) {
      graph.push(
        `${plan.scenes.map((_, i) => `[a${i}]`).join('')}concat=n=${plan.scenes.length}:v=0:a=1[voice]`,
      );
    } else {
      let prev = 'a0';
      for (let i = 1; i < plan.scenes.length; i++) {
        const out = i === plan.scenes.length - 1 ? 'voice' : `y${i}`;
        graph.push(`[${prev}][a${i}]acrossfade=ns=${x * SAMPLES_PER_FRAME}:c1=tri:c2=tri[${out}]`);
        prev = out;
      }
    }
    voice = 'voice';
  }

  let mixed: string | null = voice;
  if (files.music && plan.music) {
    const m = n++;
    inputs.push(
      '-protocol_whitelist',
      'file',
      '-stream_loop',
      '-1',
      '-f',
      files.music.fmt,
      '-i',
      files.music.file,
    );
    const total = plan.totalFrames / 30;
    graph.push(
      `[${m}:a]aresample=${SAMPLE_RATE},${fmt},atrim=end_sample=${totalSamples},asetpts=PTS-STARTPTS,` +
        `volume=${plan.music.volume.toFixed(2)},afade=t=in:d=0.5,afade=t=out:st=${(total - 1.5).toFixed(3)}:d=1.5[mus]`,
    );
    if (voice && plan.music.duck) {
      // The clip sound drives a compressor on the music: the music dips while people talk.
      graph.push(
        `[${voice}]asplit=2[vk][vm]`,
        '[mus][vk]sidechaincompress=threshold=0.02:ratio=8:attack=20:release=400[duck]',
        '[duck][vm]amix=inputs=2:normalize=0:duration=first[mix]',
      );
      mixed = 'mix';
    } else if (voice) {
      graph.push(`[mus][${voice}]amix=inputs=2:normalize=0:duration=first[mix]`);
      mixed = 'mix';
    } else {
      mixed = 'mus';
    }
  }
  if (mixed) {
    graph.push(
      `[${mixed}]loudnorm=I=${LOUDNESS.integrated}:TP=${LOUDNESS.truePeak}:LRA=${LOUDNESS.range},` +
        `aresample=${SAMPLE_RATE},${fmt},apad,atrim=end_sample=${totalSamples}[aout]`,
    );
  } else {
    // Silent track: some platforms reject video without audio.
    graph.push(`anullsrc=r=${SAMPLE_RATE}:cl=stereo,${fmt},atrim=end_sample=${totalSamples}[aout]`);
  }

  return [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-filter_threads',
    '1',
    '-filter_complex_threads',
    '1',
    ...inputs,
    '-filter_complex',
    graph.join(';'),
    '-map',
    '[vout]',
    '-map',
    '[aout]',
    '-c:v',
    'libx264',
    '-preset',
    plan.draft ? 'veryfast' : 'medium',
    '-crf',
    plan.draft ? '26' : '18',
    '-profile:v',
    'high',
    '-level:v',
    '4.2',
    '-pix_fmt',
    'yuv420p',
    '-g',
    '60',
    '-keyint_min',
    '60',
    '-x264-params',
    'sliced-threads=1',
    '-threads',
    String(enc.threads),
    '-flags:v',
    '+bitexact',
    '-r',
    '30',
    '-frames:v',
    String(plan.totalFrames),
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-ar',
    String(SAMPLE_RATE),
    '-ac',
    '2',
    '-flags:a',
    '+bitexact',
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
