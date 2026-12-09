/**
 * Path traversal: object keys and report links can never step outside their prefix, even
 * with a validly signed token, and the stores refuse a hostile key before any I/O.
 */
import { describe, expect, it } from 'vitest';
import type { Config } from '../../src/config.js';
import { checkKey, MemoryStorage } from '../../src/media/storage.js';
import { readReportToken, reportToken } from '../../src/services/reports.js';

const BRAND = '6f1c2b8e-4d3a-4f5e-9a7b-1c2d3e4f5a6b';

const HOSTILE_KEYS = [
  '../etc/passwd',
  'brands/../../etc/passwd',
  `brands/${BRAND}/../other/originals/x`,
  `brands/${BRAND}/./originals/x`,
  '/etc/passwd',
  'brands//originals/x',
  'brands/x/',
  '..',
  '.',
  'brands\\..\\x',
  'brands/%2e%2e/x',
  'brands/x\u0000.jpg',
  'brands/x y',
  'brands/x\n',
  '',
  'a'.repeat(513),
];

describe('storage keys', () => {
  it('accepts every key shape the server builds', () => {
    for (const k of [
      `brands/${BRAND}/originals/${BRAND}`,
      `brands/${BRAND}/assets/${BRAND}`,
      `r/${BRAND}.jpg`,
      `r/${BRAND}.mp4`,
      `r/${BRAND}-cover.jpg`,
      `reports/${BRAND}/2026-11-AbCdEf_0123456789.pdf`,
    ])
      expect(checkKey(k)).toBe(k);
  });

  it.each(HOSTILE_KEYS)('refuses %j', (k) => {
    expect(() => checkKey(k)).toThrow(/Refused storage key/);
  });

  it('the store refuses a hostile key before touching anything', async () => {
    const s = new MemoryStorage();
    for (const k of HOSTILE_KEYS.slice(0, 6)) {
      await expect(s.putPrivate(k, Buffer.from('x'), 'text/plain')).rejects.toThrow(/Refused/);
      await expect(s.getPrivate(k)).rejects.toThrow(/Refused/);
      await expect(s.putPublic(k, Buffer.from('x'), 'text/plain')).rejects.toThrow(/Refused/);
      await expect(s.getPublic(k)).rejects.toThrow(/Refused/);
      await expect(s.deletePrivate(k)).rejects.toThrow(/Refused/);
      expect(() => s.publicUrl(k)).toThrow(/Refused/);
    }
    expect(s.priv.size + s.pub.size).toBe(0);
  });
});

describe('report links', () => {
  const deps = {
    cfg: { SESSION_SECRET: 's'.repeat(40) } as Config,
    now: () => new Date('2026-12-09T00:00:00Z'),
  };
  const later = new Date('2026-12-30T00:00:00Z');

  it('round-trips a genuine key', () => {
    const key = `reports/${BRAND}/2026-11-AbCdEf_0123456789.pdf`;
    expect(readReportToken(deps, reportToken(deps, key, later))).toEqual({ key });
  });

  it.each([
    `reports/${BRAND}/../../brands/${BRAND}/originals/x.pdf`,
    `reports/${BRAND}/../x.pdf`,
    `reports/../${BRAND}/x.pdf`,
    `brands/${BRAND}/originals/x.pdf`,
    `reports/${BRAND}/x.jpg`,
    `reports/${BRAND}/sub/x.pdf`,
    `reports/not-a-uuid/x.pdf`,
    '/etc/passwd',
  ])('a validly signed token for %s is still refused', (key) => {
    expect(readReportToken(deps, reportToken(deps, key, later))).toEqual({ error: 'invalid' });
  });

  it.each(['..%2F..%2Fetc%2Fpasswd', '../../etc/passwd', 'a.b.c', 'x'.repeat(2000), '', '.'])(
    'a hand-made token %j is refused',
    (t) => {
      expect(readReportToken(deps, t)).toEqual({ error: 'invalid' });
    },
  );
});
