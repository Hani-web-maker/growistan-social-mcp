import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ToolError } from '../../src/lib/errors.js';
import { runSandboxed } from '../../src/media/sandbox.js';
import { probeAudio } from '../../src/studio/audio.js';
import { paletteFor } from '../../src/studio/color.js';
import { captionPlate, cleanText, escapeMarkup, textImage } from '../../src/studio/text.js';
import { renderVideo, type RenderJob } from '../../src/studio/video-render.js';
import { MakeVideoSpecSchema, planVideo, type SceneMedia } from '../../src/studio/video-spec.js';

const FIX = join(import.meta.dirname, '..', 'fixtures');
const LIMITS = {
  timeoutMs: 180_000,
  threads: 2,
  memoryBytes: 4 * 1024 ** 3,
  maxOutputBytes: 1024 ** 3,
};
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gsm-studio-test-'));
});
afterAll(async () => rm(dir, { recursive: true, force: true }));

async function code(p: Promise<unknown>): Promise<string> {
  const e = await p.then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(ToolError);
  return (e as ToolError).code;
}

/** Fraction of pixels in a PNG that are not transparent. */
async function inkRatio(png: Buffer): Promise<number> {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let ink = 0;
  for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) ink++;
  return ink / (info.width * info.height);
}

describe('text rendering', () => {
  const base = { width: 800, maxHeight: 300, sizePx: 60, minSizePx: 20, color: '#FFFFFF' };

  it('treats markup in the text as plain text', async () => {
    expect(escapeMarkup(`<span font="99">&'"`)).toBe(
      '&lt;span font=&quot;99&quot;&gt;&amp;&#39;&quot;',
    );
    const plain = await textImage({ ...base, text: '<b>Hi</b> & <span size="99999">x</span>' });
    // Rendered literally (one wrapped paragraph of small text), not as a huge styled span.
    expect(plain.height).toBeLessThanOrEqual(300);
    expect(plain.sizePx).toBe(60);
  });

  it('strips control characters and refuses empty text', async () => {
    expect(cleanText('a\u0000b\r\nc\u001b\u007f ')).toBe('ab\nc');
    expect(await code(textImage({ ...base, text: ' \u0000 ' }))).toBe('invalid_text');
  });

  it('shapes Urdu (right-to-left, joined) and draws it', async () => {
    const ur = await textImage({ ...base, text: 'نیا رنگ، نئی شروعات' });
    expect(ur.width).toBeGreaterThan(100);
    expect(await inkRatio(ur.png)).toBeGreaterThan(0.05);
  });

  it('shrinks long text to fit, and refuses what cannot fit', async () => {
    const long = 'Kitchen refits, bathrooms and extensions across Lahore. '.repeat(3);
    const fit = await textImage({ ...base, text: long, maxHeight: 200 });
    expect(fit.sizePx).toBeLessThan(60);
    expect(fit.height).toBeLessThanOrEqual(200);
    expect(
      await code(textImage({ ...base, text: long.repeat(4), maxHeight: 60, minSizePx: 30 })),
    ).toBe('text_too_long');
  });

  it('puts captions on a box with padding', async () => {
    const p = await captionPlate({
      ...base,
      text: 'Hello',
      boxColor: '#000000',
      boxOpacity: 0.5,
      padding: 20,
      radius: 10,
    });
    const meta = await sharp(p.png).metadata();
    expect(meta.width).toBe(p.width);
    expect(p.height).toBeGreaterThan(40);
  });
});

describe('music probe', () => {
  it('reads duration and codec of an MP3 in the sandbox', async () => {
    await copyFile(join(FIX, 'audio', 'tone-8s.mp3'), join(dir, 'music.mp3'));
    const p = await probeAudio(dir, 'music.mp3', 'mp3');
    expect(p.codec).toBe('mp3');
    expect(p.durationMs).toBeGreaterThan(7500);
    expect(p.durationMs).toBeLessThan(8600);
  });

  it('refuses a video, and a file that is not what its magic says', async () => {
    await copyFile(join(FIX, 'video', 'landscape-4s.mp4'), join(dir, 'clip.mp4'));
    expect(await code(probeAudio(dir, 'clip.mp4', 'mov'))).toBe('not_audio');
    await writeFile(
      join(dir, 'fake.mp3'),
      Buffer.concat([Buffer.from('ID3'), Buffer.alloc(500, 7)]),
    );
    expect(await code(probeAudio(dir, 'fake.mp3', 'mp3'))).toBe('unsupported_media');
  });
});

describe('renderVideo (real ffmpeg)', () => {
  const ID = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const media = new Map<string, SceneMedia>([
    [
      ID(1),
      { id: ID(1), kind: 'image', width: 1200, height: 900, durationMs: null, hasAudio: false },
    ],
    [
      ID(2),
      { id: ID(2), kind: 'video', width: 1920, height: 1080, durationMs: 4000, hasAudio: true },
    ],
    [
      ID(3),
      { id: ID(3), kind: 'image', width: 900, height: 1200, durationMs: null, hasAudio: false },
    ],
  ]);

  async function job(name: string, over: Record<string, unknown> = {}): Promise<RenderJob> {
    const d = await mkdtemp(join(dir, `${name}-`));
    await sharp({ create: { width: 1200, height: 900, channels: 3, background: '#C0392B' } })
      .composite([
        {
          input: await sharp({
            create: { width: 300, height: 300, channels: 3, background: '#F1C40F' },
          })
            .png()
            .toBuffer(),
          left: 200,
          top: 200,
        },
      ])
      .jpeg()
      .toFile(join(d, 'p1'));
    await sharp({ create: { width: 900, height: 1200, channels: 3, background: '#2980B9' } })
      .png()
      .toFile(join(d, 'p3'));
    await copyFile(join(FIX, 'video', 'landscape-4s.mp4'), join(d, 'clip'));
    await copyFile(join(FIX, 'audio', 'tone-8s.mp3'), join(d, 'music'));
    const spec = MakeVideoSpecSchema.parse({
      preset: '15s',
      draft: true,
      transition: 'slide',
      scenes: [
        { media_id: ID(1), caption: 'Fresh paint, fresh start' },
        { media_id: ID(2), caption: 'نیا رنگ، نئی شروعات' },
        { media_id: ID(3) },
      ],
      music: { asset_id: ID(9) },
      ...over,
    });
    const plan = planVideo(spec, media, {
      intro: true,
      outro: true,
      watermark: true,
      music: Boolean(spec.music),
    });
    return {
      dir: d,
      plan,
      sceneFiles: plan.scenes.map((s) =>
        s.mediaId
          ? join(d, { [ID(1)]: 'p1', [ID(2)]: 'clip', [ID(3)]: 'p3' }[s.mediaId]!)
          : undefined,
      ),
      cards: {
        intro: { title: 'Growistan Builders', subtitle: 'Kitchens · Bathrooms' },
        outro: { text: 'Book a free survey', contact: '0300 1234567' },
      },
      palette: paletteFor({ primary: '#0B6E4F', text: '#FFFFFF' }),
      logo: await sharp({
        create: {
          width: 400,
          height: 200,
          channels: 4,
          background: { r: 255, g: 255, b: 255, alpha: 1 },
        },
      })
        .png()
        .toBuffer(),
      ...(spec.music ? { music: { file: 'music', fmt: 'mp3' as const } } : {}),
      limits: LIMITS,
      maxBytes: 200 * 1024 * 1024,
    };
  }

  it('renders the exact length with sound, and the same request gives the same bytes', async () => {
    const a = await renderVideo(await job('a'));
    const b = await renderVideo(await job('b'));
    expect(a.probe).toMatchObject({
      width: 540,
      height: 960,
      durationMs: 15_000,
      hasAudio: true,
      videoCodec: 'h264',
    });
    expect(a.probe.fps).toBe(30);
    expect(b.sha256).toBe(a.sha256);
    expect(b.bytes).toBe(a.bytes);

    // Loudness normalised near the -14 LUFS target.
    const { stderr } = await runSandboxed(
      'ffmpeg',
      [
        '-hide_banner',
        '-nostats',
        '-protocol_whitelist',
        'file',
        '-f',
        'mov',
        '-i',
        'out.mp4',
        '-af',
        'ebur128',
        '-f',
        'null',
        '-',
      ],
      {
        cwd: join(a.path, '..'),
        timeoutMs: 60_000,
        cpuSeconds: 60,
        memoryBytes: 2 * 1024 ** 3,
        maxFileBytes: 1024,
      },
    );
    const lufs = Number(/I:\s+(-?[\d.]+) LUFS/.exec(stderr.split('Summary:')[1] ?? '')?.[1]);
    expect(lufs).toBeGreaterThan(-16);
    expect(lufs).toBeLessThan(-12);
  }, 180_000);

  it('a different request gives different bytes; no music gives a silent track', async () => {
    const a = await renderVideo(await job('c', { transition: 'none', music: undefined }));
    expect(a.probe.durationMs).toBe(15_000);
    expect(a.probe.hasAudio).toBe(true);
    const b = await renderVideo(
      await job('d', {
        transition: 'none',
        music: undefined,
        scenes: [{ media_id: ID(1) }, { media_id: ID(3) }],
      }),
    );
    expect(b.sha256).not.toBe(a.sha256);
  }, 180_000);

  it('the watermark is drawn over the content and not over the cards', async () => {
    const j = await job('e', { music: undefined });
    const out = await renderVideo(j);
    const frame = async (n: number) => {
      await runSandboxed(
        'ffmpeg',
        [
          '-v',
          'error',
          '-y',
          '-protocol_whitelist',
          'file',
          '-f',
          'mov',
          '-i',
          'out.mp4',
          '-vf',
          `select=eq(n\\,${n})`,
          '-frames:v',
          '1',
          '-f',
          'image2',
          '-c:v',
          'png',
          `f${n}.png`,
        ],
        {
          cwd: j.dir,
          timeoutMs: 60_000,
          cpuSeconds: 60,
          memoryBytes: 2 * 1024 ** 3,
          maxFileBytes: 50 * 1024 ** 2,
        },
      );
      return readFile(join(j.dir, `f${n}.png`));
    };
    // Top-right corner where the watermark sits: white logo on the blue photo vs the green card.
    const corner = async (png: Buffer) => {
      const { data } = await sharp(png)
        .extract({ left: 540 - 22 - 40, top: 30, width: 30, height: 10 })
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      return data.reduce((s, v) => s + v, 0) / data.length;
    };
    const wm = j.plan.watermark!;
    expect(await corner(await frame(wm.from + 30))).toBeGreaterThan(180); // white logo
    expect(await corner(await frame(10))).toBeLessThan(150); // intro card: green, no mark
    expect(out.probe.durationMs).toBe(15_000);
  }, 180_000);

  it('turns an ffmpeg failure into a clear error, and refuses an oversized result', async () => {
    const j = await job('f', { music: undefined });
    await writeFile(
      join(j.dir, 'clip'),
      Buffer.from('\x00\x00\x00\x18ftypmp42 not really a video', 'latin1'),
    );
    expect(await code(renderVideo(j))).toBe('video_processing_failed');
    const k = await job('g', { music: undefined });
    expect(await code(renderVideo({ ...k, maxBytes: 1000 }))).toBe('video_too_large');
  }, 180_000);
});
