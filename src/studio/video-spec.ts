import { z } from 'zod';
import { ToolError } from '../lib/errors.js';

/**
 * make_video: the request and its timeline (design: docs/design/studio.md).
 *
 * Everything is planned in whole frames at a fixed 30 fps so the output length is exact
 * (a "15s" video is 450 frames, never 449 or 451) and the plan is a pure function of the
 * request: the same request gives the same plan, the same ffmpeg arguments and, with the
 * pinned encoder settings, the same bytes.
 */

export const FPS = 30;
export const PRESETS = { '15s': 15, '30s': 30, '60s': 60 } as const;
export type Preset = keyof typeof PRESETS;

export const ASPECTS = {
  '9:16': { width: 1080, height: 1920 },
  '4:5': { width: 1080, height: 1350 },
  '1:1': { width: 1080, height: 1080 },
  '16:9': { width: 1920, height: 1080 },
} as const;
export type Aspect = keyof typeof ASPECTS;

/** Our names → ffmpeg xfade transitions (https://ffmpeg.org/ffmpeg-filters.html#xfade). */
export const TRANSITIONS = {
  fade: 'fade',
  dissolve: 'dissolve',
  slide: 'slideleft',
  wipe: 'wipeleft',
  zoom: 'zoomin',
  circle: 'circleopen',
  none: null,
} as const;
export type Transition = keyof typeof TRANSITIONS;

export const MOTIONS = ['zoom_in', 'zoom_out', 'pan_left', 'pan_right', 'none'] as const;
export type Motion = (typeof MOTIONS)[number];

const TRANSITION_FRAMES = 15; // 0.5 s
const INTRO_FRAMES = 60; // 2 s
const OUTRO_FRAMES = 75; // 2.5 s
export const MIN_SCENE_FRAMES = 45; // 1.5 s: room for a transition at each end plus a moment to look
const MAX_SCENE_FRAMES = 20 * FPS;

const text = (max: number) => z.string().trim().min(1).max(max);

export const SceneSchema = z
  .object({
    media_id: z.string().uuid(),
    caption: text(150).optional().describe('Burnt-in caption for this scene (≤ 150 characters).'),
    duration_s: z
      .number()
      .min(MIN_SCENE_FRAMES / FPS)
      .max(MAX_SCENE_FRAMES / FPS)
      .optional()
      .describe('Seconds on screen. Omit to share the preset length evenly.'),
    motion: z
      .enum(MOTIONS)
      .optional()
      .describe('Ken Burns move for photos; default alternates zoom in/out and pans.'),
    clip_start_s: z
      .number()
      .min(0)
      .max(3600)
      .optional()
      .describe('For video clips: where in the clip to start.'),
  })
  .strict();

export const MakeVideoSpecSchema = z
  .object({
    preset: z.enum(['15s', '30s', '60s']).default('15s'),
    aspect: z.enum(['9:16', '4:5', '1:1', '16:9']).default('9:16'),
    scenes: z.array(SceneSchema).min(1).max(20),
    intro: z
      .union([
        z.literal(false),
        z.object({ title: text(80), subtitle: text(120).optional() }).strict(),
      ])
      .optional()
      .describe('Title card. Default: the brand name. false: no intro.'),
    outro: z
      .union([
        z.literal(false),
        z.object({ text: text(120), contact: text(120).optional() }).strict(),
      ])
      .optional()
      .describe('Closing card. Default: the brand CTA and phone/website. false: no outro.'),
    transition: z
      .enum(['fade', 'dissolve', 'slide', 'wipe', 'zoom', 'circle', 'none'])
      .default('fade'),
    watermark: z.boolean().default(true).describe('Brand logo in a corner (needs a logo).'),
    music: z
      .object({
        asset_id: z
          .string()
          .uuid()
          .describe('A music brand asset (upload_brand_asset kind=music).'),
        volume: z.number().min(0.05).max(1).default(0.6),
        duck: z
          .boolean()
          .default(true)
          .describe('Lower the music while a clip has sound (sidechain compression).'),
      })
      .strict()
      .optional(),
    keep_clip_audio: z.boolean().default(true),
    draft: z
      .boolean()
      .default(false)
      .describe('Half resolution and a faster encoder: a quick preview, not for posting.'),
  })
  .strict();
export type MakeVideoSpec = z.infer<typeof MakeVideoSpecSchema>;

/** What the planner needs to know about each scene's media. */
export interface SceneMedia {
  id: string;
  kind: 'image' | 'video';
  width: number;
  height: number;
  durationMs: number | null;
  hasAudio: boolean;
}

export interface PlannedScene {
  index: number;
  role: 'intro' | 'scene' | 'outro';
  frames: number;
  /** For role=scene. */
  mediaId?: string;
  kind: 'image' | 'video' | 'card';
  motion: Motion;
  caption?: string;
  clipStartS?: number;
  /** Frames of the clip that exist; the rest holds the last frame. */
  clipFrames?: number;
  clipAudio: boolean;
}

export interface VideoPlan {
  width: number;
  height: number;
  fps: number;
  totalFrames: number;
  transition: Transition;
  transitionFrames: number;
  scenes: PlannedScene[];
  /** Frame range [start, end) where the watermark shows (the content, not the cards). */
  watermark: { from: number; to: number } | null;
  music: { volume: number; duck: boolean } | null;
  draft: boolean;
  notes: string[];
}

const DEFAULT_MOTIONS: Motion[] = ['zoom_in', 'pan_right', 'zoom_out', 'pan_left'];

function even(n: number): number {
  return Math.round(n / 2) * 2;
}

/**
 * Plan the timeline: frames per item so that the items, overlapped by the transitions, add up
 * to exactly the preset length.
 */
export function planVideo(
  spec: MakeVideoSpec,
  media: Map<string, SceneMedia>,
  opts: { intro: boolean; outro: boolean; watermark: boolean; music: boolean },
): VideoPlan {
  const size = ASPECTS[spec.aspect];
  const width = spec.draft ? even(size.width / 2) : size.width;
  const height = spec.draft ? even(size.height / 2) : size.height;
  const totalFrames = PRESETS[spec.preset] * FPS;
  const x = TRANSITIONS[spec.transition] ? TRANSITION_FRAMES : 0;
  const notes: string[] = [];

  type Item = Omit<PlannedScene, 'index' | 'frames'> & { fixed?: number };
  const items: Item[] = [];
  if (opts.intro)
    items.push({
      role: 'intro',
      kind: 'card',
      motion: 'zoom_in',
      clipAudio: false,
      fixed: INTRO_FRAMES,
    });
  spec.scenes.forEach((s, i) => {
    const m = media.get(s.media_id);
    if (!m) throw new Error(`media ${s.media_id} not loaded`);
    const item: Item = {
      role: 'scene',
      mediaId: m.id,
      kind: m.kind,
      motion:
        m.kind === 'image' ? (s.motion ?? DEFAULT_MOTIONS[i % DEFAULT_MOTIONS.length]!) : 'none',
      clipAudio: m.kind === 'video' && m.hasAudio && spec.keep_clip_audio,
      ...(s.caption ? { caption: s.caption } : {}),
      ...(s.duration_s !== undefined ? { fixed: Math.round(s.duration_s * FPS) } : {}),
    };
    if (m.kind === 'video') {
      const start = s.clip_start_s ?? 0;
      const available = Math.floor(((m.durationMs ?? 0) / 1000 - start) * FPS);
      if (available < FPS / 2) {
        throw new ToolError(
          'clip_too_short',
          `Scene ${i + 1}: the clip has less than half a second after ${start}s.`,
          'Use an earlier clip_start_s or another clip.',
        );
      }
      item.clipStartS = start;
      item.clipFrames = available;
    }
    items.push(item);
  });
  if (opts.outro)
    items.push({
      role: 'outro',
      kind: 'card',
      motion: 'none',
      clipAudio: false,
      fixed: OUTRO_FRAMES,
    });

  // Frames to fill: the items' frames minus one transition per join must equal totalFrames.
  const budget = totalFrames + (items.length - 1) * x;
  let flexible = items.filter((it) => it.role === 'scene' && it.fixed === undefined);
  if (flexible.length === 0) {
    const last = [...items].reverse().find((it) => it.role === 'scene')!;
    const before = last.fixed!;
    delete last.fixed;
    flexible = [last];
    const fixedSum = items.reduce((n, it) => n + (it.fixed ?? 0), 0);
    if (budget - fixedSum !== before) {
      notes.push(
        `The scene durations did not add up to ${spec.preset}; the last scene was set to ${((budget - fixedSum) / FPS).toFixed(1)}s.`,
      );
    }
  }
  const fixedSum = items.reduce((n, it) => n + (it.fixed ?? 0), 0);
  const left = budget - fixedSum;
  const each = Math.floor(left / flexible.length);
  if (each < MIN_SCENE_FRAMES) {
    const room = Math.floor(
      (budget - items.reduce((n, it) => n + (it.role !== 'scene' ? (it.fixed ?? 0) : 0), 0)) /
        MIN_SCENE_FRAMES,
    );
    throw new ToolError(
      'too_many_scenes',
      `${spec.scenes.length} scenes do not fit in ${spec.preset} (each needs at least ${MIN_SCENE_FRAMES / FPS}s).`,
      `Use at most ${Math.max(1, room)} scenes, shorten fixed durations, or choose a longer preset.`,
    );
  }
  if (each > MAX_SCENE_FRAMES) {
    throw new ToolError(
      'too_few_scenes',
      `${spec.scenes.length} scene(s) would each run ${(each / FPS).toFixed(0)}s in ${spec.preset}; the longest is ${MAX_SCENE_FRAMES / FPS}s.`,
      `Add scenes or choose a shorter preset.`,
    );
  }
  let extra = left - each * flexible.length;
  const scenes: PlannedScene[] = items.map((it, index) => {
    let frames = it.fixed;
    if (frames === undefined) {
      frames = each + (extra > 0 ? 1 : 0);
      if (extra > 0) extra -= 1;
    }
    const { fixed: _fixed, ...rest } = it;
    void _fixed;
    if (rest.kind === 'video' && rest.clipFrames !== undefined && rest.clipFrames < frames) {
      notes.push(
        `Scene ${index + (opts.intro ? 0 : 1)}: the clip is ${(rest.clipFrames / FPS).toFixed(1)}s, shorter than its ${(frames / FPS).toFixed(1)}s slot; its last frame is held.`,
      );
    }
    return { ...rest, index, frames };
  });

  // Watermark over the content only: from the end of the intro's transition to the start of the outro's.
  let watermark: VideoPlan['watermark'] = null;
  if (opts.watermark) {
    const starts = startFrames(scenes, x);
    const from = opts.intro ? starts[1]! + x : 0;
    const to = opts.outro ? starts[scenes.length - 1]! : totalFrames;
    watermark = { from, to };
  }

  return {
    width,
    height,
    fps: FPS,
    totalFrames,
    transition: spec.transition,
    transitionFrames: x,
    scenes,
    watermark,
    music: opts.music && spec.music ? { volume: spec.music.volume, duck: spec.music.duck } : null,
    draft: spec.draft,
    notes,
  };
}

/** The frame at which each item starts in the output (items overlap by the transition). */
export function startFrames(scenes: Array<{ frames: number }>, transitionFrames: number): number[] {
  const out: number[] = [];
  let at = 0;
  for (const s of scenes) {
    out.push(at);
    at += s.frames - transitionFrames;
  }
  return out;
}
