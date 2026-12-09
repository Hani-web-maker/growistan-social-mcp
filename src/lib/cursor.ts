import { ToolError } from './errors.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An opaque keyset cursor: the sort time and the row id of the last item on the page. */
export function encodeCursor(at: Date, id: string): string {
  return Buffer.from(`${at.toISOString()}|${id}`).toString('base64url');
}

/**
 * Reads a cursor made by encodeCursor. Anything else (edited, from another listing, junk) is
 * a typed `invalid_cursor` rather than a value the database would reject.
 */
export function decodeCursor(cursor: string): { at: Date; id: string } {
  const [iso, id, extra] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  const at = new Date(iso ?? '');
  if (
    extra !== undefined ||
    !id ||
    !UUID.test(id) ||
    !/^\d{4}-\d{2}-\d{2}T/.test(iso ?? '') ||
    Number.isNaN(at.getTime())
  )
    throw new ToolError('invalid_cursor', 'The cursor is not valid.', 'Call again without cursor.');
  return { at, id };
}

/** Walks a tool's arguments: true when any string, key included, holds a NUL character. */
export function hasNul(v: unknown, depth = 0): boolean {
  if (typeof v === 'string') return v.includes('\u0000');
  if (depth > 64 || v === null || typeof v !== 'object') return false;
  if (Array.isArray(v)) return v.some((x) => hasNul(x, depth + 1));
  return Object.entries(v).some(([k, x]) => k.includes('\u0000') || hasNul(x, depth + 1));
}
