import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';

/**
 * Runs ffmpeg/ffprobe on untrusted media with defence in depth (design: docs/design/video.md):
 *
 * - no shell: argv only (execFile), so file names can never become commands;
 * - an empty environment (PATH only, HOME in the job's temp dir): no secrets reach the child;
 * - resource limits through prlimit(1): address space, CPU seconds, output file size, open files;
 * - a wall-clock timeout that SIGKILLs the process;
 * - stdin closed; stdout/stderr capped.
 *
 * The callers add the media-level rules: a forced demuxer (mov or matroska, chosen from the
 * file's magic bytes), `-protocol_whitelist file` and external references disabled, and the
 * work happens in a private temp directory that is deleted afterwards.
 */

export interface SandboxLimits {
  timeoutMs: number;
  /** CPU seconds (all threads together). */
  cpuSeconds: number;
  /** Virtual memory ceiling in bytes. */
  memoryBytes: number;
  /** Largest file the process may write. */
  maxFileBytes: number;
  /** Working directory (the job's private temp dir). */
  cwd: string;
}

export class SandboxError extends Error {
  constructor(
    message: string,
    readonly reason: 'timeout' | 'limit' | 'failed',
    readonly stderr: string,
  ) {
    super(message);
    this.name = 'SandboxError';
  }
}

const PRLIMIT = ['/usr/bin/prlimit', '/bin/prlimit'].find((p) => existsSync(p));

/** Whether OS resource limits are applied (prlimit present). Reported by /ready. */
export function sandboxHasLimits(): boolean {
  return PRLIMIT !== undefined;
}

/** The child's whole environment: nothing from ours (no tokens, keys or DB URLs). */
export function sandboxEnv(cwd: string): Record<string, string> {
  return { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: cwd, LC_ALL: 'C' };
}

export function runSandboxed(
  bin: 'ffmpeg' | 'ffprobe',
  args: string[],
  limits: SandboxLimits,
): Promise<{ stdout: string; stderr: string }> {
  const argv = PRLIMIT
    ? [
        `--as=${limits.memoryBytes}`,
        `--cpu=${limits.cpuSeconds}`,
        `--fsize=${limits.maxFileBytes}`,
        '--nofile=64',
        '--core=0',
        '--',
        bin,
        ...args,
      ]
    : args;
  const file = PRLIMIT ?? bin;
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      argv,
      {
        cwd: limits.cwd,
        env: sandboxEnv(limits.cwd),
        timeout: limits.timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ stdout, stderr });
          return;
        }
        const tail = String(stderr).slice(-2000);
        const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
        if (e.killed && e.signal === 'SIGKILL') {
          reject(new SandboxError(`${bin} timed out`, 'timeout', tail));
        } else if (e.signal === 'SIGXCPU' || e.signal === 'SIGXFSZ' || e.signal === 'SIGKILL') {
          reject(new SandboxError(`${bin} hit a resource limit (${e.signal})`, 'limit', tail));
        } else {
          reject(new SandboxError(`${bin} failed: ${firstLine(tail)}`, 'failed', tail));
        }
      },
    );
    child.stdin?.end();
  });
}

function firstLine(s: string): string {
  return (
    s
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .pop() ?? 'no output'
  );
}
