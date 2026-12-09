import { AdapterError } from './types.js';

/**
 * URLs that a platform hands back and we then call: upload URLs (LinkedIn, TikTok, YouTube,
 * Pinterest) and Graph pagination links. A tampered or buggy response must not turn into a
 * request to another host (with our bearer token on it, for some of them) or into the
 * server's own network, so each is pinned to the platform's own domains: https, port 443, no
 * credentials in the URL, and a host on the list (exact, or a subdomain of a listed domain).
 */
export type HostRule = string | RegExp;

export const TRUSTED_HOSTS = {
  linkedin: ['linkedin.com'],
  tiktok: ['tiktokapis.com'],
  youtube: ['googleapis.com'],
  // Pinterest returns a pre-signed S3 form for video uploads (developers.pinterest.com, media).
  // Each label after "s3" is "." or "-" then letters/digits, so the pattern cannot backtrack.
  pinterest: [/^pinterest-media-upload\.s3(?:[.-][a-z0-9]+)*\.amazonaws\.com$/],
  meta: ['graph.facebook.com'],
} as const satisfies Record<string, readonly HostRule[]>;

function allowed(host: string, rules: readonly HostRule[]): boolean {
  if (host.length > 253) return false; // longer than any DNS name
  return rules.some((r) =>
    typeof r === 'string' ? host === r || host.endsWith(`.${r}`) : r.test(host),
  );
}

/** The URL, if it is an https URL on one of `rules`; otherwise a permanent `untrusted_url`. */
export function trustedUrl(raw: unknown, rules: readonly HostRule[], what: string): string {
  let u: URL | undefined;
  try {
    u = typeof raw === 'string' ? new URL(raw) : undefined;
  } catch {
    u = undefined;
  }
  if (
    !u ||
    u.protocol !== 'https:' ||
    (u.port !== '' && u.port !== '443') ||
    u.username ||
    u.password ||
    !allowed(u.hostname.toLowerCase(), rules)
  )
    throw new AdapterError(
      'invalid',
      `${what}: the platform returned an address outside its own domains (${u ? u.hostname : 'not a URL'}), so it was not called.`,
      'Nothing was sent. Retry later; if it repeats, report it: the platform response looks tampered with.',
      undefined,
      'untrusted_url',
    );
  return u.toString();
}
