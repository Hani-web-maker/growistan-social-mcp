import { ToolError } from '../lib/errors.js';
import { runSandboxed, SandboxError } from '../media/sandbox.js';

/**
 * Music files for make_video. The demuxer is forced from the file's magic bytes (never
 * guessed by ffmpeg from content or name), and the probe runs in the sandbox.
 */

export type AudioFormat = 'mp3' | 'wav' | 'mov' | 'ogg' | 'flac';

export const AUDIO_MIME: Record<AudioFormat, string> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  mov: 'audio/mp4',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
};

export function audioFormatOf(head: Buffer): AudioFormat | null {
  if (head.length < 12) return null;
  if (head.subarray(0, 3).toString('latin1') === 'ID3') return 'mp3';
  // MPEG audio frame sync: 11 set bits, layer III.
  if (head[0] === 0xff && (head[1]! & 0xe0) === 0xe0 && (head[1]! & 0x06) === 0x02) return 'mp3';
  if (
    head.subarray(0, 4).toString('latin1') === 'RIFF' &&
    head.subarray(8, 12).toString('latin1') === 'WAVE'
  )
    return 'wav';
  if (head.subarray(4, 8).toString('latin1') === 'ftyp') return 'mov';
  if (head.subarray(0, 4).toString('latin1') === 'OggS') return 'ogg';
  if (head.subarray(0, 4).toString('latin1') === 'fLaC') return 'flac';
  return null;
}

export interface AudioProbe {
  durationMs: number;
  codec: string;
  channels: number;
  sampleRate: number;
}

export const MUSIC_MIN_MS = 5_000;
export const MUSIC_MAX_MS = 15 * 60_000;

/** Probe a music file in `dir` (the job's private temp dir). */
export async function probeAudio(dir: string, file: string, fmt: AudioFormat): Promise<AudioProbe> {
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
        '-protocol_whitelist',
        'file',
        ...(fmt === 'mov' ? ['-enable_drefs', '0'] : []),
        '-f',
        fmt,
        file,
      ],
      { cwd: dir, timeoutMs: 60_000, cpuSeconds: 60, memoryBytes: 1024 ** 3, maxFileBytes: 1024 },
    ));
  } catch (err) {
    throw unreadable(err instanceof SandboxError ? err.reason : 'failed');
  }
  const info = JSON.parse(stdout) as {
    streams?: Array<Record<string, unknown>>;
    format?: { duration?: string };
  };
  const a = info.streams?.find((s) => s.codec_type === 'audio');
  if (!a) throw unreadable('no audio stream');
  if (info.streams?.some((s) => s.codec_type === 'video' && !isCoverArt(s))) {
    throw new ToolError(
      'not_audio',
      'This file contains video, not just music.',
      'Upload an audio file (MP3, M4A/AAC, WAV, OGG or FLAC).',
    );
  }
  const durationMs = Math.round(Number(info.format?.duration ?? a.duration ?? 0) * 1000);
  if (!durationMs) throw unreadable('no duration');
  return {
    durationMs,
    codec: String(a.codec_name ?? 'unknown'),
    channels: Number(a.channels ?? 0),
    sampleRate: Number(a.sample_rate ?? 0),
  };
}

/** MP3/M4A files often carry album art as an attached picture "video" stream. */
function isCoverArt(s: Record<string, unknown>): boolean {
  const d = s.disposition as Record<string, number> | undefined;
  return d?.attached_pic === 1;
}

function unreadable(why: string): ToolError {
  return new ToolError(
    'unsupported_media',
    `The music file could not be read (${why}).`,
    'Upload an MP3, M4A/AAC, WAV, OGG or FLAC file.',
  );
}
