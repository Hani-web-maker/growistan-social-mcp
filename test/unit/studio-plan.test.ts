import { describe, expect, it } from 'vitest';
import { ToolError } from '../../src/lib/errors.js';
import {
  contrast,
  ffColor,
  mix,
  paletteFor,
  parseHex,
  readableOn,
  toHex,
} from '../../src/studio/color.js';
import { audioFormatOf } from '../../src/studio/audio.js';
import { autoTags, mergeTags, slugTag } from '../../src/studio/tags.js';
import {
  buildRenderArgs,
  captionPosition,
  motionExpr,
  watermarkPosition,
  type GraphFiles,
} from '../../src/studio/video-graph.js';
import {
  MakeVideoSpecSchema,
  MIN_SCENE_FRAMES,
  planVideo,
  startFrames,
  type SceneMedia,
} from '../../src/studio/video-spec.js';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const photo = (n: number): SceneMedia => ({
  id: id(n),
  kind: 'image',
  width: 3000,
  height: 2000,
  durationMs: null,
  hasAudio: false,
});
const clip = (n: number, ms = 10_000, hasAudio = true): SceneMedia => ({
  id: id(n),
  kind: 'video',
  width: 1920,
  height: 1080,
  durationMs: ms,
  hasAudio,
});
const lib = (...m: SceneMedia[]) => new Map(m.map((x) => [x.id, x]));
const ALL = { intro: true, outro: true, watermark: true, music: true };

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ToolError);
    return (e as ToolError).code;
  }
  throw new Error('did not throw');
}

describe('colour and contrast (WCAG 2.2)', () => {
  it('computes the reference contrast ratios', () => {
    expect(contrast('#FFFFFF', '#000000')).toBeCloseTo(21, 5);
    expect(contrast('#777777', '#FFFFFF')).toBeCloseTo(4.48, 2);
    expect(contrast('#123456', '#123456')).toBe(1);
  });
  it('keeps a readable brand text colour and replaces an unreadable one', () => {
    expect(readableOn('#1E3A5F', '#FFFFFF')).toEqual({ color: '#FFFFFF', fallback: false });
    expect(readableOn('#FFEB3B', '#FFFFFF')).toEqual({ color: '#111111', fallback: true });
    expect(readableOn('#0B1F3A', undefined)).toEqual({ color: '#FFFFFF', fallback: false });
  });
  it('reports every replacement in the palette notes', () => {
    const p = paletteFor({ primary: '#FFEB3B', text: '#FFFFFF', background: '#000000' });
    expect(p.onPrimary).toBe('#111111');
    expect(p.onBackground).toBe('#FFFFFF');
    expect(p.notes).toHaveLength(2); // primary and accent (default #F4A259) fail; background passes
    expect(p.notes[0]).toContain('#FFFFFF');
  });
  it('parses and prints colours', () => {
    expect(parseHex('#0a0B0c')).toEqual([10, 11, 12]);
    expect(toHex([10, 11, 12])).toBe('#0A0B0C');
    expect(ffColor('#abcdef')).toBe('0xABCDEF');
    expect(mix('#000000', '#FFFFFF', 0.5)).toBe('#808080');
    expect(() => parseHex('red')).toThrow();
  });
});

describe('planVideo', () => {
  it('fills every preset to the exact frame, whatever the scene count', () => {
    for (const preset of ['15s', '30s', '60s'] as const) {
      for (let n = 1; n <= 6; n++) {
        const scenes = Array.from({ length: n }, (_, i) => ({ media_id: id(i + 1) }));
        const spec = MakeVideoSpecSchema.parse({ preset, scenes });
        const media = lib(...scenes.map((_, i) => photo(i + 1)));
        for (const opts of [ALL, { ...ALL, intro: false, outro: false }]) {
          let plan;
          try {
            plan = planVideo(spec, media, opts);
          } catch (e) {
            // Too few photos to fill a long preset (each scene ≤ 20 s) is refused, by design.
            expect((e as ToolError).code).toBe('too_few_scenes');
            expect(n * 20).toBeLessThan(Number(preset.slice(0, -1)) + n);
            continue;
          }
          const used =
            plan.scenes.reduce((s, x) => s + x.frames, 0) -
            (plan.scenes.length - 1) * plan.transitionFrames;
          expect(used).toBe(plan.totalFrames);
          expect(plan.totalFrames).toBe(Number(preset.slice(0, -1)) * 30);
          for (const s of plan.scenes) expect(s.frames).toBeGreaterThanOrEqual(MIN_SCENE_FRAMES);
        }
      }
    }
  });

  it('keeps fixed durations and shares the rest; hard cuts have no overlap', () => {
    const spec = MakeVideoSpecSchema.parse({
      preset: '15s',
      transition: 'none',
      scenes: [{ media_id: id(1), duration_s: 6 }, { media_id: id(2) }, { media_id: id(3) }],
    });
    const plan = planVideo(spec, lib(photo(1), photo(2), photo(3)), {
      ...ALL,
      intro: false,
      outro: false,
    });
    expect(plan.transitionFrames).toBe(0);
    expect(plan.scenes.map((s) => s.frames)).toEqual([180, 135, 135]);
  });

  it('lets the last scene absorb a mismatch when every scene is fixed, and says so', () => {
    const spec = MakeVideoSpecSchema.parse({
      preset: '15s',
      scenes: [
        { media_id: id(1), duration_s: 3 },
        { media_id: id(2), duration_s: 3 },
      ],
    });
    const plan = planVideo(spec, lib(photo(1), photo(2)), ALL);
    expect(plan.notes.join(' ')).toContain('last scene was set to');
    expect(plan.scenes[1]!.frames).toBe(90);
    expect(plan.scenes[2]!.frames).toBe(450 + 3 * 15 - 60 - 75 - 90);
  });

  it('alternates Ken Burns moves on photos, none on clips, and honours a chosen move', () => {
    const spec = MakeVideoSpecSchema.parse({
      preset: '30s',
      scenes: [
        { media_id: id(1) },
        { media_id: id(2) },
        { media_id: id(3), motion: 'none' },
        { media_id: id(4) },
        { media_id: id(9) },
      ],
    });
    const plan = planVideo(spec, lib(photo(1), photo(2), photo(3), photo(4), clip(9)), ALL);
    expect(plan.scenes.map((s) => s.motion)).toEqual([
      'zoom_in',
      'zoom_in',
      'pan_right',
      'none',
      'pan_left',
      'none',
      'none',
    ]);
    expect(plan.scenes[5]).toMatchObject({
      kind: 'video',
      clipAudio: true,
      clipStartS: 0,
      clipFrames: 300,
    });
  });

  it('holds the last frame of a short clip and notes it; refuses a clip with nothing left', () => {
    const spec = MakeVideoSpecSchema.parse({
      preset: '15s',
      scenes: [{ media_id: id(9), clip_start_s: 1 }],
    });
    const plan = planVideo(spec, lib(clip(9, 4000)), { ...ALL, intro: false, outro: false });
    expect(plan.scenes[0]!.clipFrames).toBe(90);
    expect(plan.notes[0]).toContain('last frame is held');
    const late = MakeVideoSpecSchema.parse({
      preset: '15s',
      scenes: [{ media_id: id(9), clip_start_s: 3.8 }],
    });
    expect(code(() => planVideo(late, lib(clip(9, 4000)), ALL))).toBe('clip_too_short');
  });

  it('drops clip sound when asked, and has none for silent clips', () => {
    const spec = MakeVideoSpecSchema.parse({
      preset: '15s',
      keep_clip_audio: false,
      scenes: [{ media_id: id(9) }],
    });
    expect(
      planVideo(spec, lib(clip(9)), ALL).scenes.find((s) => s.kind === 'video')!.clipAudio,
    ).toBe(false);
    const silent = MakeVideoSpecSchema.parse({ preset: '15s', scenes: [{ media_id: id(9) }] });
    expect(planVideo(silent, lib(clip(9, 20_000, false)), ALL).scenes[1]!.clipAudio).toBe(false);
  });

  it('refuses too many scenes and too few, with the numbers that would fit', () => {
    const many = MakeVideoSpecSchema.parse({
      preset: '15s',
      scenes: Array.from({ length: 12 }, (_, i) => ({ media_id: id(i + 1) })),
    });
    const m = lib(...Array.from({ length: 12 }, (_, i) => photo(i + 1)));
    expect(code(() => planVideo(many, m, ALL))).toBe('too_many_scenes');
    const one = MakeVideoSpecSchema.parse({ preset: '60s', scenes: [{ media_id: id(1) }] });
    expect(code(() => planVideo(one, lib(photo(1)), ALL))).toBe('too_few_scenes');
  });

  it('shows the watermark over the content only, and halves the size for drafts', () => {
    const spec = MakeVideoSpecSchema.parse({
      preset: '15s',
      draft: true,
      scenes: [{ media_id: id(1) }, { media_id: id(2) }],
    });
    const plan = planVideo(spec, lib(photo(1), photo(2)), ALL);
    expect([plan.width, plan.height]).toEqual([540, 960]);
    const starts = startFrames(plan.scenes, 15);
    expect(plan.watermark).toEqual({ from: starts[1]! + 15, to: starts[3]! });
    expect(
      planVideo(spec, lib(photo(1), photo(2)), { ...ALL, intro: false, outro: false }).watermark,
    ).toEqual({ from: 0, to: 450 });
    expect(
      planVideo(spec, lib(photo(1), photo(2)), { ...ALL, watermark: false }).watermark,
    ).toBeNull();
    expect(planVideo(spec, lib(photo(1), photo(2)), { ...ALL, music: false }).music).toBeNull();
  });

  it('validates the request', () => {
    expect(MakeVideoSpecSchema.safeParse({ scenes: [] }).success).toBe(false);
    expect(
      MakeVideoSpecSchema.safeParse({ scenes: [{ media_id: id(1), caption: 'x'.repeat(151) }] })
        .success,
    ).toBe(false);
    expect(MakeVideoSpecSchema.safeParse({ scenes: [{ media_id: id(1), extra: 1 }] }).success).toBe(
      false,
    );
    expect(
      MakeVideoSpecSchema.safeParse({ scenes: [{ media_id: id(1), duration_s: 0.5 }] }).success,
    ).toBe(false);
    expect(
      MakeVideoSpecSchema.safeParse({
        scenes: [{ media_id: id(1) }],
        music: { asset_id: id(2), volume: 2 },
      }).success,
    ).toBe(false);
  });
});

describe('buildRenderArgs', () => {
  function build(
    over: Partial<Parameters<typeof MakeVideoSpecSchema.parse>[0]> = {},
    files: Partial<GraphFiles> = {},
    opts = ALL,
  ) {
    const spec = MakeVideoSpecSchema.parse({
      preset: '15s',
      scenes: [{ media_id: id(1), caption: 'Hi' }, { media_id: id(9) }],
      music: { asset_id: id(5) },
      ...over,
    });
    const plan = planVideo(spec, lib(photo(1), clip(9)), opts);
    const f: GraphFiles = {
      scenes: plan.scenes.map((s) =>
        s.kind === 'video'
          ? { file: `scene-${s.index}`, fmt: 'mov' as const }
          : { file: `scene-${s.index}.png` },
      ),
      captions: new Map(
        plan.scenes
          .filter((s) => s.caption)
          .map((s) => [s.index, { file: `caption-${s.index}.png`, width: 900, height: 160 }]),
      ),
      watermark: { file: 'watermark.png', width: 170, height: 90 },
      music: { file: 'music', fmt: 'mp3' },
      ...files,
    };
    const args = buildRenderArgs(plan, f, 'out.mp4', { threads: 2 });
    return { args, plan, graph: args[args.indexOf('-filter_complex') + 1]! };
  }

  it('opens every input as a local file with a forced demuxer', () => {
    const { args } = build();
    const inputs = args.flatMap((a, i) => (a === '-i' ? [i] : []));
    expect(inputs.length).toBe(4 + 1 + 1 + 1); // 4 scenes, 1 caption, watermark, music
    for (const i of inputs) {
      const before = args.slice(Math.max(0, i - 14), i);
      expect(before).toContain('-protocol_whitelist');
      expect(before[before.lastIndexOf('-protocol_whitelist') + 1]).toBe('file');
      expect(before).toContain('-f');
    }
    expect(args.join(' ')).toContain('-enable_drefs 0');
    expect(args.join(' ')).toContain('-pattern_type none');
    expect(args.join(' ')).not.toMatch(/drawtext|movie=|amovie=|concat:|http/);
  });

  it('pins everything that affects the bytes', () => {
    const { args } = build();
    const s = args.join(' ');
    for (const flag of [
      '-filter_threads 1',
      '-filter_complex_threads 1',
      '-x264-params sliced-threads=1',
      '-flags:v +bitexact',
      '-flags:a +bitexact',
      '-fflags +bitexact',
      '-map_metadata -1',
      '-frames:v 450',
    ])
      expect(s).toContain(flag);
    expect(s).toContain('-preset medium -crf 18');
    expect(build({ draft: true }).args.join(' ')).toContain('-preset veryfast -crf 26');
  });

  it('crossfades scenes and audio by the same amount, or cuts with concat', () => {
    const { graph } = build();
    expect(graph.match(/xfade=transition=fade/g)).toHaveLength(3);
    expect(graph.match(/acrossfade=ns=24000/g)).toHaveLength(3);
    const cut = build({ transition: 'none' }).graph;
    expect(cut).toContain('concat=n=4:v=1:a=0');
    expect(cut).toContain('concat=n=4:v=0:a=1');
    expect(cut).not.toContain('xfade');
    expect(build({ transition: 'slide' }).graph).toContain('transition=slideleft');
  });

  it('ducks music under clip sound only when there is clip sound and duck is on', () => {
    expect(build().graph).toContain('sidechaincompress');
    expect(build({ music: { asset_id: id(5), duck: false } }).graph).not.toContain(
      'sidechaincompress',
    );
    const musicOnly = build({ keep_clip_audio: false }).graph;
    expect(musicOnly).not.toContain('sidechaincompress');
    expect(musicOnly).toContain('[mus]loudnorm=I=-14');
    const silent = build(
      { keep_clip_audio: false, music: undefined },
      { music: undefined },
      { ...ALL, music: false },
    ).graph;
    expect(silent).toContain('anullsrc');
    expect(silent).not.toContain('loudnorm');
  });

  it('places the watermark and captions inside the frame and away from the platform UI', () => {
    const { graph, plan } = build();
    expect(graph).toMatch(/overlay=x=\d+:y=\d+:eof_action=pass:enable='between\(n,\d+,\d+\)'/);
    const w = watermarkPosition(plan, { width: 170, height: 90 });
    expect(w.x + 170).toBeLessThan(plan.width);
    expect(w.y).toBeGreaterThan(0);
    const c = captionPosition(plan, { width: 900, height: 500 });
    expect(c.y + 500).toBeLessThanOrEqual(plan.height * 0.86 + 1);
    expect(captionPosition({ width: 1920, height: 1080 }, { width: 900, height: 2000 }).y).toBe(0);
    expect(build({}, { watermark: undefined }).graph).not.toContain('[mark]');
  });

  it('writes Ken Burns moves that start and end where they should', () => {
    expect(motionExpr('zoom_in', 91).z).toBe('1+0.12*(on/90)');
    expect(motionExpr('pan_left', 1).x).toBe('(iw-iw/zoom)*(1-(on/1))');
    expect(motionExpr('none', 30)).toEqual({ z: '1', x: '0', y: '0' });
    expect(motionExpr('zoom_out', 10).z).toContain('1.12-');
    expect(motionExpr('pan_right', 10).z).toBe('1.12');
  });

  it('needs one file per scene', () => {
    const spec = MakeVideoSpecSchema.parse({ scenes: [{ media_id: id(1) }] });
    const plan = planVideo(spec, lib(photo(1)), ALL);
    expect(() =>
      buildRenderArgs(plan, { scenes: [], captions: new Map() }, 'o.mp4', { threads: 1 }),
    ).toThrow();
    const single = planVideo(
      MakeVideoSpecSchema.parse({ preset: '15s', scenes: [{ media_id: id(9) }] }),
      lib(clip(9, 20_000)),
      { intro: false, outro: false, watermark: false, music: false },
    );
    const g = buildRenderArgs(
      single,
      { scenes: [{ file: 'c', fmt: 'matroska' }], captions: new Map() },
      'o.mp4',
      { threads: 1 },
    );
    const graph = g[g.indexOf('-filter_complex') + 1]!;
    expect(graph).toContain('[t0]null[joined]');
    expect(graph).toContain('[a0]anull[voice]');
    expect(g.join(' ')).not.toContain('-enable_drefs');
  });
});

describe('auto-tags (#34)', () => {
  it('tags by kind, shape, folders and meaningful file-name words', () => {
    expect(
      autoTags({
        folders: ['Projects', 'Kitchen Refit 2026'],
        filename: 'IMG_2034 before-demolition.JPG',
        kind: 'image',
        width: 3000,
        height: 4000,
      }),
    ).toEqual(['photo', 'portrait', 'projects', 'kitchen-refit-2026', 'before', 'demolition']);
    expect(
      autoTags({
        folders: [],
        filename: 'PXL_20261201.mp4',
        kind: 'video',
        width: 1920,
        height: 1080,
      }),
    ).toEqual(['video', 'landscape']);
    expect(
      autoTags({ folders: ['Social'], filename: 'x.png', kind: 'image', width: 100, height: 100 }),
    ).toEqual(['photo', 'square']);
    expect(
      autoTags({
        folders: ['تعمیر'],
        filename: 'نیا_گھر.jpg',
        kind: 'image',
        width: 10,
        height: 10,
      }),
    ).toContain('تعمیر');
  });
  it('caps the count and merges with given tags first', () => {
    const many = autoTags({
      folders: Array.from({ length: 20 }, (_, i) => `folder${i}`),
      filename: 'a',
      kind: 'image',
      width: 1,
      height: 1,
    });
    expect(many).toHaveLength(12);
    expect(mergeTags(['Client Work', 'photo'], ['photo', 'square'])).toEqual([
      'client-work',
      'photo',
      'square',
    ]);
    expect(slugTag('  Hello, World!  ')).toBe('hello-world');
  });
});

describe('audio format from magic bytes', () => {
  const pad = (b: number[]) => Buffer.concat([Buffer.from(b), Buffer.alloc(16)]);
  it('recognises the supported containers and nothing else', () => {
    expect(audioFormatOf(Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00\x00\x00', 'latin1'))).toBe(
      'mp3',
    );
    expect(audioFormatOf(pad([0xff, 0xfb, 0x90, 0x64]))).toBe('mp3');
    expect(audioFormatOf(Buffer.from('RIFF\x00\x00\x00\x00WAVEfmt ', 'latin1'))).toBe('wav');
    expect(audioFormatOf(Buffer.from('\x00\x00\x00\x20ftypM4A \x00', 'latin1'))).toBe('mov');
    expect(audioFormatOf(Buffer.from('OggS\x00\x02\x00\x00\x00\x00\x00\x00', 'latin1'))).toBe(
      'ogg',
    );
    expect(audioFormatOf(Buffer.from('fLaC\x00\x00\x00\x22\x00\x00\x00\x00', 'latin1'))).toBe(
      'flac',
    );
    expect(audioFormatOf(Buffer.from('RIFF\x00\x00\x00\x00AVI LIST', 'latin1'))).toBeNull();
    expect(audioFormatOf(Buffer.from('#EXTM3U\nhttp://x', 'latin1'))).toBeNull();
    expect(audioFormatOf(Buffer.from('ID3'))).toBeNull();
    expect(audioFormatOf(pad([0xff, 0xf1]))).toBeNull(); // ADTS AAC frame, not layer III
  });
});
