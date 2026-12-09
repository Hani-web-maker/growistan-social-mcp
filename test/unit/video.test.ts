/**
 * Video conversion (#15, #31): the planner (pure), the sandbox rules, and real ffmpeg runs on
 * small committed fixtures: platform spec, determinism by hash, loudness, cover frames, and
 * refusal of files that are not plain MP4/MOV/WebM.
 */
import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  runSandboxed,
  sandboxEnv,
  sandboxHasLimits,
  SandboxError,
} from '../../src/media/sandbox.js';
import {
  demuxerFor,
  extractCover,
  LOUDNESS,
  planVideo,
  probeVideoFile,
  transcodeArgs,
  transcodeVideo,
  type VideoProbe,
} from '../../src/media/video.js';
import { videoRulesFor } from '../../src/rules/platforms.js';

const FIX = join(import.meta.dirname, '..', 'fixtures', 'video');
const dirs: string[] = [];
async function job(fixture?: string): Promise<{ dir: string; input: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'gsm-vt-'));
  dirs.push(dir);
  const input = join(dir, 'in');
  if (fixture) await copyFile(join(FIX, fixture), input);
  return { dir, input };
}
afterAll(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

const src = (p: Partial<VideoProbe> = {}): VideoProbe => ({
  width: 1920,
  height: 1080,
  durationMs: 30_000,
  fps: 30,
  hasAudio: true,
  videoCodec: 'h264',
  container: 'mov',
  ...p,
});

describe('planVideo', () => {
  it('centre-crops landscape to 9:16 for a Reel and keeps 1080x1920', () => {
    const p = planVideo(src(), videoRulesFor('facebook', 'reel'));
    expect(p.crop).toEqual({ w: 606, h: 1080 });
    expect([p.width, p.height]).toEqual([606, 1080]);
    expect(p.changes[0]).toMatch(/centre-cropped 1920x1080 to 606x1080 \(9:16\)/);
  });

  it('upscales to the minimum short side and caps the long side at 1920', () => {
    const small = planVideo(src({ width: 360, height: 640 }), videoRulesFor('facebook', 'reel'));
    expect([small.width, small.height]).toEqual([540, 960]);
    const big = planVideo(src({ width: 3840, height: 2160 }), videoRulesFor('linkedin', 'feed'));
    expect([big.width, big.height]).toEqual([1920, 1080]);
    expect(big.crop).toBeNull();
  });

  it('clamps the frame rate into the allowed band and defaults unknown rates to 30', () => {
    expect(planVideo(src({ fps: 120 }), videoRulesFor('instagram', 'reel')).fps).toBe(60);
    expect(planVideo(src({ fps: 15 }), videoRulesFor('instagram', 'reel')).fps).toBe(23);
    expect(planVideo(src({ fps: 0 }), videoRulesFor('instagram', 'reel')).fps).toBe(30);
    expect(
      planVideo(src({ fps: 29.97 }), videoRulesFor('instagram', 'reel')).changes.join(),
    ).not.toMatch(/frame rate/);
  });

  it('fits the bitrate under the size limit and refuses when it cannot', () => {
    const r = videoRulesFor('instagram', 'reel'); // 300 MB, 15 min
    const long = planVideo(src({ durationMs: 14 * 60_000 }), r);
    expect(((long.videoKbps + long.audioKbps) * 1000 * 14 * 60) / 8).toBeLessThan(
      r.max_bytes.value,
    );
    const short = planVideo(src({ durationMs: 20_000 }), r);
    expect(short.videoKbps).toBeLessThanOrEqual(r.max_bitrate_kbps.value);
    expect(short.audioKbps).toBe(128);
    expect(planVideo(src({ hasAudio: false }), r).audioKbps).toBe(0);
    const tiny = { ...r, max_bytes: { ...r.max_bytes, value: 1024 * 1024 } };
    expect(() => planVideo(src({ durationMs: 60_000 }), tiny)).toThrow(/watchable quality/);
  });

  it('refuses videos that are too long or too short for the format', () => {
    expect(() =>
      planVideo(src({ durationMs: 120_000 }), videoRulesFor('facebook', 'reel')),
    ).toThrow(/at most 90 s/);
    expect(() => planVideo(src({ durationMs: 1_000 }), videoRulesFor('instagram', 'reel'))).toThrow(
      /at least 3 s/,
    );
  });
});

describe('ffmpeg arguments', () => {
  it('pins the input to one local file and a forced demuxer, strips metadata, fixes the GOP', () => {
    const plan = planVideo(src(), videoRulesFor('facebook', 'reel'));
    const a = transcodeArgs('mov', '/j/in', '/j/out.mp4', plan, 2);
    const at = (flag: string) => a[a.indexOf(flag) + 1];
    expect(at('-protocol_whitelist')).toBe('file');
    expect(at('-enable_drefs')).toBe('0');
    expect(at('-f')).toBe('mov');
    expect(a).toContain('-nostdin');
    expect(at('-map_metadata')).toBe('-1');
    expect(at('-g')).toBe('60');
    expect(at('-c:v')).toBe('libx264');
    expect(at('-af')).toBe(
      `loudnorm=I=${LOUDNESS.integrated}:TP=${LOUDNESS.truePeak}:LRA=${LOUDNESS.range},aresample=48000`,
    );
    expect(a).not.toContain('-maxrate'); // VBV is not repeatable with threads
    expect(a.join(' ')).not.toMatch(/https?:|tcp:|concat|hls/);
    const silent = transcodeArgs(
      'matroska',
      '/j/in',
      '/j/out.mp4',
      { ...plan, hasAudio: false },
      1,
    );
    expect(silent).toContain('-an');
    expect(silent).not.toContain('-enable_drefs');
  });
});

describe('demuxer and probing', () => {
  it('refuses playlists, concat scripts and text files posing as video', async () => {
    const { dir } = await job();
    for (const [name, body] of [
      ['hls.mp4', '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:10,\nfile:///etc/passwd\n'],
      ['concat.mp4', "ffconcat version 1.0\nfile '/etc/passwd'\n"],
      ['note.mov', 'hello'],
    ] as const) {
      const p = join(dir, name);
      await writeFile(p, body);
      await expect(demuxerFor(p)).rejects.toMatchObject({ code: 'unsupported_media' });
    }
  });

  it('reads size, duration, frame rate and audio from MP4 and WebM', async () => {
    const a = await job('landscape-4s.mp4');
    expect(await probeVideoFile(a.dir, a.input)).toMatchObject({
      width: 640,
      height: 360,
      fps: 30,
      hasAudio: true,
      videoCodec: 'h264',
    });
    const b = await job('short-2s.webm');
    expect(await probeVideoFile(b.dir, b.input)).toMatchObject({
      width: 320,
      height: 240,
      hasAudio: false,
      videoCodec: 'vp9',
    });
  });

  it('reports a truncated file as unreadable', async () => {
    const { dir, input } = await job();
    const head = (await readFile(join(FIX, 'landscape-4s.mp4'))).subarray(0, 64);
    await writeFile(input, head);
    await expect(probeVideoFile(dir, input)).rejects.toMatchObject({ code: 'unsupported_media' });
  });
});

describe('transcodeVideo', () => {
  it('makes a 9:16 H.264/AAC Reel, deterministically (same input → same bytes)', async () => {
    const rules = videoRulesFor('facebook', 'reel');
    const one = await job('landscape-4s.mp4');
    const two = await job('landscape-4s.mp4');
    const [a, b] = [
      await transcodeVideo(one.dir, one.input, rules),
      await transcodeVideo(two.dir, two.input, rules),
    ];
    expect(a.sha256).toBe(b.sha256);
    expect(a.bytes).toBe(b.bytes);
    expect(a.probe).toMatchObject({
      width: 540,
      height: 960,
      fps: 30,
      hasAudio: true,
      videoCodec: 'h264',
    });
    expect(a.probe.durationMs).toBeGreaterThan(3_500);
    const streams = JSON.parse(
      execFileSync(
        'ffprobe',
        ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', a.path],
        { encoding: 'utf8' },
      ),
    ) as { streams: Array<Record<string, unknown>>; format: { tags?: Record<string, string> } };
    const v = streams.streams.find((s) => s.codec_type === 'video')!;
    const au = streams.streams.find((s) => s.codec_type === 'audio')!;
    expect(v).toMatchObject({ profile: 'High', pix_fmt: 'yuv420p' });
    expect(au).toMatchObject({ codec_name: 'aac', sample_rate: '48000', channels: 2 });
    expect(streams.format.tags?.encoder).toBeUndefined(); // bitexact: no encoder string
    // moov before mdat (+faststart): playable while downloading.
    const head = (await readFile(a.path)).subarray(0, 64 * 1024).toString('latin1');
    expect(head.indexOf('moov')).toBeGreaterThan(-1);
    expect(head.indexOf('moov')).toBeLessThan(
      head.indexOf('mdat') === -1 ? Infinity : head.indexOf('mdat'),
    );
  }, 60_000);

  it('normalises loudness to about -14 LUFS', async () => {
    const { dir, input } = await job('landscape-4s.mp4');
    const out = await transcodeVideo(dir, input, videoRulesFor('instagram', 'reel'));
    const stderr = execFileSync(
      'sh',
      [
        '-c',
        `ffmpeg -nostdin -hide_banner -i "${out.path}" -af ebur128=framelog=quiet -f null - 2>&1`,
      ],
      {
        encoding: 'utf8',
      },
    );
    const integrated = Number(/I:\s+(-?[\d.]+) LUFS/.exec(stderr.split('Summary:')[1] ?? '')?.[1]);
    expect(integrated).toBeGreaterThan(-16.5);
    expect(integrated).toBeLessThan(-11.5);
  }, 60_000);

  it('converts silent portrait video and WebM input; extracts a JPEG cover', async () => {
    const p = await job('portrait-4s-silent.mp4');
    const out = await transcodeVideo(p.dir, p.input, videoRulesFor('linkedin', 'feed'));
    expect(out.probe).toMatchObject({ width: 360, height: 640, hasAudio: false });
    const cover = await readFile(
      await extractCover(p.dir, out.path, out.probe.durationMs, undefined),
    );
    expect(cover.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    const w = await job('short-2s.webm');
    const webm = await transcodeVideo(w.dir, w.input, videoRulesFor('mock', 'feed'));
    expect(webm.probe.videoCodec).toBe('h264');
    // Cover time beyond the end is clamped inside the video.
    const late = await extractCover(w.dir, webm.path, webm.probe.durationMs, 999_999);
    expect((await readFile(late)).length).toBeGreaterThan(100);
  }, 60_000);

  it('refuses a too-short clip for the format before encoding', async () => {
    const w = await job('short-2s.webm');
    await expect(
      transcodeVideo(w.dir, w.input, videoRulesFor('instagram', 'reel')),
    ).rejects.toMatchObject({
      code: 'video_too_short',
    });
  });

  it('kills a conversion that runs past its time limit', async () => {
    const { dir, input } = await job('landscape-4s.mp4');
    await expect(
      transcodeVideo(dir, input, videoRulesFor('facebook', 'reel'), {
        timeoutMs: 50,
        threads: 1,
        memoryBytes: 2 * 1024 ** 3,
        maxOutputBytes: 1024 ** 3,
      }),
    ).rejects.toMatchObject({
      code: expect.stringMatching(/video_processing_timeout|unsupported_media/),
    });
  });
});

describe('sandbox', () => {
  it('runs with an empty environment (no secrets reach ffmpeg)', async () => {
    process.env.GSM_TEST_SECRET = 'do-not-leak';
    const { dir } = await job();
    expect(sandboxEnv(dir)).toEqual({
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: dir,
      LC_ALL: 'C',
    });
    const r = await runSandboxed('ffmpeg', ['-hide_banner', '-version'], {
      cwd: dir,
      timeoutMs: 10_000,
      cpuSeconds: 10,
      memoryBytes: 1024 ** 3,
      maxFileBytes: 1024 ** 2,
    });
    expect(r.stdout).toMatch(/ffmpeg version/);
    // prlimit is part of util-linux (present in the Docker image and CI).
    expect(sandboxHasLimits()).toBe(true);
    delete process.env.GSM_TEST_SECRET;
  });

  it('turns a failing run into a SandboxError with the last stderr line', async () => {
    const { dir } = await job();
    const e = await runSandboxed('ffprobe', ['-v', 'error', join(dir, 'missing.mp4')], {
      cwd: dir,
      timeoutMs: 10_000,
      cpuSeconds: 10,
      memoryBytes: 1024 ** 3,
      maxFileBytes: 1024 ** 2,
    }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SandboxError);
    expect((e as SandboxError).reason).toBe('failed');
  });

  it('stops a process that uses up its CPU seconds (prlimit --cpu)', async () => {
    const { dir } = await job();
    const t0 = Date.now();
    const e = await runSandboxed(
      'ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=1920x1080:rate=60:duration=600',
        '-c:v',
        'libx264',
        '-preset',
        'veryslow',
        '-f',
        'null',
        '-',
      ],
      {
        cwd: dir,
        timeoutMs: 60_000,
        cpuSeconds: 1,
        memoryBytes: 2 * 1024 ** 3,
        maxFileBytes: 1024,
      },
    ).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SandboxError);
    expect((e as SandboxError).reason).toBe('limit');
    expect(Date.now() - t0).toBeLessThan(30_000); // the CPU limit, not the wall clock, stopped it
  }, 60_000);

  it('refuses to run within too small a memory ceiling (prlimit --as)', async () => {
    const { dir } = await job();
    const e = await runSandboxed('ffmpeg', ['-hide_banner', '-version'], {
      cwd: dir,
      timeoutMs: 10_000,
      cpuSeconds: 10,
      memoryBytes: 8 * 1024 ** 2,
      maxFileBytes: 1024,
    }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SandboxError);
  });

  it('a playlist pointing at the network is refused without any connection', async () => {
    const { createServer } = await import('node:net');
    let connections = 0;
    const srv = createServer((s) => {
      connections += 1;
      s.destroy();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;
    try {
      for (const body of [
        `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nhttp://127.0.0.1:${port}/a.ts\n#EXT-X-ENDLIST\n`,
        `ffconcat version 1.0\nfile 'http://127.0.0.1:${port}/a.mp4'\n`,
        `file:///etc/passwd`,
      ]) {
        const { dir, input } = await job();
        await writeFile(input, body);
        await expect(probeVideoFile(dir, input)).rejects.toMatchObject({
          code: 'unsupported_media',
        });
        await expect(
          transcodeVideo(dir, input, videoRulesFor('facebook', 'reel')),
        ).rejects.toMatchObject({ code: 'unsupported_media' });
      }
      expect(connections).toBe(0);
    } finally {
      srv.close();
    }
  });

  it('stops a process that exceeds its file-size limit', async () => {
    const { dir } = await job();
    const e = await runSandboxed(
      'ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'anoisesrc=d=60',
        '-f',
        'wav',
        join(dir, 'big.wav'),
      ],
      {
        cwd: dir,
        timeoutMs: 20_000,
        cpuSeconds: 20,
        memoryBytes: 1024 ** 3,
        maxFileBytes: 64 * 1024,
      },
    ).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SandboxError);
    expect(['limit', 'failed']).toContain((e as SandboxError).reason);
  });
});
