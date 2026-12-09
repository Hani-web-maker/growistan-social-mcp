/**
 * SSRF gate for the one fetch of a caller-supplied URL (import_media / upload_brand_asset with
 * a `url` source): every private, reserved or tricky address form is refused before any
 * connection. Platform-returned URLs have their own gate (trusted-url.test.ts).
 */
import { describe, expect, it } from 'vitest';
import { isPublicAddress, safeFetch } from '../../src/media/safe-fetch.js';

const PRIVATE_LITERALS = [
  'https://127.0.0.1/x',
  'https://127.1/x', // short form of 127.0.0.1
  'https://2130706433/x', // decimal 127.0.0.1
  'https://0x7f000001/x', // hex 127.0.0.1
  'https://0177.0.0.1/x', // octal 127.0.0.1
  'https://0.0.0.0/x',
  'https://10.0.0.1/x',
  'https://100.64.0.1/x', // carrier-grade NAT
  'https://169.254.169.254/latest/meta-data/', // cloud metadata
  'https://172.16.0.1/x',
  'https://172.31.255.255/x',
  'https://192.168.1.1/x',
  'https://198.18.0.1/x',
  'https://224.0.0.1/x',
  'https://255.255.255.255/x',
  'https://[::1]/x',
  'https://[::]/x',
  'https://[::ffff:127.0.0.1]/x', // IPv4-mapped
  'https://[::ffff:a9fe:a9fe]/x', // IPv4-mapped 169.254.169.254, hex form
  'https://[64:ff9b::a9fe:a9fe]/x', // NAT64 of 169.254.169.254
  'https://[fc00::1]/x',
  'https://[fd12:3456::1]/x',
  'https://[fe80::1]/x',
  'https://[ff02::1]/x',
];

describe('safeFetch refuses private and reserved addresses', () => {
  it.each(PRIVATE_LITERALS)('%s', async (url) => {
    await expect(safeFetch(url, { maxBytes: 10, timeoutMs: 2000 })).rejects.toMatchObject({
      code: 'url_blocked',
    });
  });

  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '169.254.169.254',
    '::1',
    'fd00::5',
    '::ffff:192.168.0.1',
    // one public and one private answer: refused (no picking the public one)
    ['93.184.216.34', '10.0.0.5'],
  ])('a hostname resolving to %s', async (ips) => {
    await expect(
      safeFetch('https://looks-public.example/x', {
        maxBytes: 10,
        resolve: async () => (Array.isArray(ips) ? ips : [ips]),
      }),
    ).rejects.toMatchObject({ code: 'url_blocked' });
  });

  it.each([
    'http://example.com/x', // plain http
    'ftp://example.com/x',
    'file:///etc/passwd',
    'gopher://127.0.0.1:6379/_x',
    'data:text/plain,hello',
    'javascript:alert(1)',
    'https://user:pass@example.com/x', // credentials
    'not a url',
  ])('refuses the URL form %s', async (url) => {
    await expect(safeFetch(url, { maxBytes: 10 })).rejects.toMatchObject({
      code: expect.stringMatching(/^url_(invalid|blocked)$/),
    });
  });

  it('reports a name that does not resolve as unresolvable, not as a server error', async () => {
    await expect(
      safeFetch('https://no-such-host.invalid/x', { maxBytes: 10, timeoutMs: 5000 }),
    ).rejects.toMatchObject({ code: 'url_unresolvable' });
  });

  it('classifies public addresses as public', () => {
    for (const ip of ['93.184.216.34', '8.8.8.8', '2606:4700:4700::1111', '::ffff:8.8.8.8'])
      expect(isPublicAddress(ip), ip).toBe(true);
    for (const ip of ['', 'localhost', '999.1.1.1']) expect(isPublicAddress(ip), ip).toBe(false);
  });
});
