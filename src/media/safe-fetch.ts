import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';
import { ToolError } from '../lib/errors.js';

/**
 * Download from a URL Claude gave us without letting it reach our own network (SSRF).
 *
 * - https only (http allowed only when `allowHttp`, for tests);
 * - the host is resolved once, every address is checked against private/reserved ranges,
 *   and the connection is pinned to a checked address (no DNS rebinding);
 * - redirects are followed manually (max 3), each hop re-checked;
 * - size is capped while streaming; a timeout covers the whole download.
 */

// Separate lists per family: Node's BlockList matches IPv4 addresses against IPv4-mapped IPv6
// rules (and vice versa), so one shared list with ::ffff:0:0/96 would block every IPv4 address.
const blocked4 = new BlockList();
const blocked6 = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked4.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['::ffff:0:0', 96],
  ['64:ff9b::', 96],
  ['100::', 64],
  ['2001:db8::', 32],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  blocked6.addSubnet(net, prefix, 'ipv6');
}

export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 0) return false;
  if (family === 6 && ip.toLowerCase().startsWith('::ffff:')) {
    const v4 = ip.slice(7);
    if (isIP(v4) === 4) return !blocked4.check(v4, 'ipv4');
  }
  return family === 4 ? !blocked4.check(ip, 'ipv4') : !blocked6.check(ip, 'ipv6');
}

export interface SafeFetchOptions {
  maxBytes: number;
  timeoutMs?: number;
  allowHttp?: boolean;
  /** Test seam: resolve a hostname to addresses. */
  resolve?: (host: string) => Promise<string[]>;
  /** Test seam: skip address checks (only for local test servers). */
  allowPrivate?: boolean;
}

export interface Downloaded {
  body: Buffer;
  contentType: string | null;
  finalUrl: string;
}

/** No answer (NXDOMAIN, no network) is "unresolvable", reported as such, not a server error. */
async function defaultResolve(host: string): Promise<string[]> {
  const res = await lookup(host, { all: true, verbatim: true }).catch(() => []);
  return res.map((r) => r.address);
}

export async function safeFetch(rawUrl: string, opts: SafeFetchOptions): Promise<Downloaded> {
  const deadline = AbortSignal.timeout(opts.timeoutMs ?? 60_000);
  let url = parseUrl(rawUrl, opts);
  for (let hop = 0; hop <= 3; hop += 1) {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const addrs = isIP(host) ? [host] : await (opts.resolve ?? defaultResolve)(host);
    if (addrs.length === 0)
      throw new ToolError('url_unresolvable', `Could not resolve ${host}.`, 'Check the URL.');
    if (!opts.allowPrivate) {
      const bad = addrs.find((a) => !isPublicAddress(a));
      if (bad) {
        throw new ToolError(
          'url_blocked',
          `${host} points to a private or reserved address.`,
          'Use a public URL (for Google Drive files, use a drive source instead).',
        );
      }
    }
    const pinned = addrs[0]!;
    const agent = new Agent({
      connect: {
        lookup: (_h, _o, cb) => cb(null, [{ address: pinned, family: isIP(pinned) }]),
      },
    });
    try {
      const res = await undiciFetch(url, {
        redirect: 'manual',
        signal: deadline,
        dispatcher: agent,
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        await res.body?.cancel();
        if (!loc)
          throw new ToolError(
            'url_bad_redirect',
            'The URL redirected without a location.',
            'Use the final URL.',
          );
        url = parseUrl(new URL(loc, url).toString(), opts);
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw new ToolError(
          'url_http_error',
          `Download failed with HTTP ${res.status}.`,
          'Check that the URL is public and correct.',
        );
      }
      const declared = Number(res.headers.get('content-length') ?? '0');
      if (declared > opts.maxBytes) {
        await res.body?.cancel();
        throw tooBig(opts.maxBytes);
      }
      const chunks: Buffer[] = [];
      let total = 0;
      if (res.body) {
        for await (const chunk of res.body) {
          total += chunk.byteLength;
          if (total > opts.maxBytes) throw tooBig(opts.maxBytes);
          chunks.push(Buffer.from(chunk));
        }
      }
      return {
        body: Buffer.concat(chunks),
        contentType: res.headers.get('content-type'),
        finalUrl: url.toString(),
      };
    } catch (err) {
      if (err instanceof ToolError) throw err;
      if ((err as Error).name === 'TimeoutError' || (err as Error).name === 'AbortError') {
        throw new ToolError(
          'url_timeout',
          'The download timed out.',
          'Try a smaller file or another host.',
        );
      }
      throw new ToolError(
        'url_fetch_failed',
        `Download failed: ${(err as Error).message}`,
        'Check that the URL is public.',
      );
    } finally {
      await agent.close().catch(() => undefined);
    }
  }
  throw new ToolError(
    'url_too_many_redirects',
    'The URL redirected too many times.',
    'Use the final URL.',
  );
}

function parseUrl(raw: string, opts: SafeFetchOptions): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ToolError(
      'url_invalid',
      `"${raw.slice(0, 200)}" is not a valid URL.`,
      'Pass a full https:// URL.',
    );
  }
  const okProto = u.protocol === 'https:' || (opts.allowHttp && u.protocol === 'http:');
  if (!okProto)
    throw new ToolError('url_invalid', 'Only https:// URLs are accepted.', 'Use an https:// URL.');
  if (u.username || u.password)
    throw new ToolError(
      'url_invalid',
      'URLs with credentials are not accepted.',
      'Remove user:password@ from the URL.',
    );
  return u;
}

function tooBig(max: number): ToolError {
  return new ToolError(
    'media_too_large',
    `The file is larger than ${Math.floor(max / 1048576)} MB.`,
    'Use a smaller file.',
  );
}
