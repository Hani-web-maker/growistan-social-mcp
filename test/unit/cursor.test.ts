import { describe, expect, it } from 'vitest';
import { decodeCursor, encodeCursor, hasNul } from '../../src/lib/cursor.js';

describe('page cursors', () => {
  it('round-trips', () => {
    const at = new Date('2026-12-09T10:00:00.123Z');
    const id = '6f1c2b8e-4d3a-4f5e-9a7b-1c2d3e4f5a6b';
    expect(decodeCursor(encodeCursor(at, id))).toEqual({ at, id });
  });

  it.each([
    '',
    'junk',
    '$(id)`id`',
    Buffer.from('2026-12-09T10:00:00Z|not-a-uuid').toString('base64url'),
    Buffer.from("2026-12-09T10:00:00Z|x'; DROP TABLE posts; --").toString('base64url'),
    Buffer.from('yesterday|6f1c2b8e-4d3a-4f5e-9a7b-1c2d3e4f5a6b').toString('base64url'),
    Buffer.from('12|6f1c2b8e-4d3a-4f5e-9a7b-1c2d3e4f5a6b').toString('base64url'),
    Buffer.from('2026-13-40T99:00:00Z|6f1c2b8e-4d3a-4f5e-9a7b-1c2d3e4f5a6b').toString('base64url'),
    Buffer.from('2026-12-09T10:00:00Z|6f1c2b8e-4d3a-4f5e-9a7b-1c2d3e4f5a6b|x').toString(
      'base64url',
    ),
  ])('refuses %j with invalid_cursor', (c) => {
    expect(() => decodeCursor(c)).toThrow(expect.objectContaining({ code: 'invalid_cursor' }));
  });
});

describe('hasNul', () => {
  it('finds NUL in strings, keys and nested values', () => {
    expect(hasNul('a\u0000b')).toBe(true);
    expect(hasNul({ a: ['x', { b: 'y\u0000' }] })).toBe(true);
    expect(hasNul({ ['k\u0000']: 1 })).toBe(true);
    expect(hasNul({ a: ['x', { b: 'y' }], n: 1, z: null, t: true })).toBe(false);
    expect(hasNul('\u0001‮')).toBe(false);
    let deep: unknown = 'leaf\u0000';
    for (let i = 0; i < 100; i += 1) deep = [deep];
    expect(hasNul(deep)).toBe(false); // past the depth cap: the schema refuses such nesting anyway
  });
});
