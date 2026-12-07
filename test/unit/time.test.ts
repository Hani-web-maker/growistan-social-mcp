import { describe, expect, it } from 'vitest';
import { assertTimeZone, formatLocal, nextSlot, resolveWhen } from '../../src/lib/time.js';

const now = new Date('2026-03-01T00:00:00Z');
const at = (local: string, tz: string, n = now) =>
  resolveWhen({ type: 'at', local, timezone: tz }, { brandTz: tz, slots: [], now: n });

describe('resolveWhen: at', () => {
  it('converts Karachi local time to UTC', () => {
    expect(at('2026-12-08T10:00', 'Asia/Karachi').scheduledAt?.toISOString()).toBe(
      '2026-12-08T05:00:00.000Z',
    );
  });
  it('uses the brand zone when none is given', () => {
    const r = resolveWhen(
      { type: 'at', local: '2026-06-01T09:00' },
      { brandTz: 'Europe/London', slots: [], now },
    );
    expect(r.scheduledAt?.toISOString()).toBe('2026-06-01T08:00:00.000Z');
    expect(r.local).toBe('2026-06-01 09:00 Europe/London (UTC+01:00)');
  });
  it('handles London and New York summer and winter offsets', () => {
    expect(at('2026-07-01T10:00', 'Europe/London').scheduledAt?.toISOString()).toBe(
      '2026-07-01T09:00:00.000Z',
    );
    expect(at('2026-12-01T10:00', 'Europe/London').scheduledAt?.toISOString()).toBe(
      '2026-12-01T10:00:00.000Z',
    );
    expect(at('2026-07-01T10:00', 'America/New_York').scheduledAt?.toISOString()).toBe(
      '2026-07-01T14:00:00.000Z',
    );
    expect(at('2026-12-01T10:00', 'America/New_York').scheduledAt?.toISOString()).toBe(
      '2026-12-01T15:00:00.000Z',
    );
  });
  it('rejects local times skipped by spring-forward, with a fix', () => {
    expect(() => at('2026-03-29T01:30', 'Europe/London')).toThrow(/does not exist/);
    expect(() => at('2026-03-08T02:30', 'America/New_York')).toThrow(/does not exist/);
  });
  it('picks the first occurrence of a fall-back local time and warns', () => {
    const l = at('2026-10-25T01:30', 'Europe/London');
    expect(l.scheduledAt?.toISOString()).toBe('2026-10-25T00:30:00.000Z');
    expect(l.warnings[0]).toMatch(/happens twice/);
    const n = at('2026-11-01T01:30', 'America/New_York');
    expect(n.scheduledAt?.toISOString()).toBe('2026-11-01T05:30:00.000Z');
  });
  it('accepts explicit offsets and Z', () => {
    expect(at('2026-12-08T05:00:00Z', 'Asia/Karachi').scheduledAt?.toISOString()).toBe(
      '2026-12-08T05:00:00.000Z',
    );
    expect(at('2026-12-08T10:00:00+05:00', 'Europe/London').scheduledAt?.toISOString()).toBe(
      '2026-12-08T05:00:00.000Z',
    );
  });
  it('rejects bad input, the past and the far future', () => {
    expect(() => at('tomorrow 10am', 'Asia/Karachi')).toThrow(/not a valid/);
    expect(() => at('2026-02-01T10:00', 'Asia/Karachi')).toThrow(/in the past/);
    expect(() => at('2028-02-01T10:00', 'Asia/Karachi')).toThrow(/days ahead/);
    expect(() => at('2026-12-08T10:00', 'Mars/Base')).toThrow(/IANA/);
  });
  it('treats a just-passed time as now', () => {
    const r = at('2026-02-28T23:58:00Z', 'UTC');
    expect(r.scheduledAt?.toISOString()).toBe(now.toISOString());
  });
});

describe('resolveWhen: other kinds', () => {
  it('handles now and draft', () => {
    const opts = { brandTz: 'Asia/Karachi', slots: [], now };
    expect(resolveWhen({ type: 'now' }, opts).scheduledAt).toEqual(now);
    expect(resolveWhen({ type: 'draft' }, opts)).toMatchObject({ scheduledAt: null, local: null });
  });
  it('uses default slots when none are configured', () => {
    const r = resolveWhen({ type: 'next_slot' }, { brandTz: 'Asia/Karachi', slots: [], now });
    // 2026-03-01 is a Sunday; Karachi is UTC+5; first default slot is 10:00 local.
    expect(r.scheduledAt?.toISOString()).toBe('2026-03-01T05:00:00.000Z');
    expect(r.warnings[0]).toMatch(/default slots/);
  });
});

describe('nextSlot', () => {
  const slots = [{ days: [1, 3, 5], time: '09:30' }];
  it('finds the next matching weekday in the brand zone', () => {
    // Sunday 2026-03-01 → Monday 2026-03-02 09:30 London (GMT).
    expect(nextSlot(slots, 'Europe/London', now).toISOString()).toBe('2026-03-02T09:30:00.000Z');
  });
  it('skips taken slots and slots less than 10 minutes away', () => {
    const taken = new Set(['2026-03-02T09:30:00.000Z']);
    const r = nextSlot(slots, 'Europe/London', now, (d) => taken.has(d.toISOString()));
    expect(r.toISOString()).toBe('2026-03-04T09:30:00.000Z');
    const close = new Date('2026-03-02T09:25:00Z');
    expect(nextSlot(slots, 'Europe/London', close).toISOString()).toBe('2026-03-04T09:30:00.000Z');
  });
  it('fails clearly when nothing is free', () => {
    expect(() => nextSlot(slots, 'Europe/London', now, () => true)).toThrow(/No free posting slot/);
  });
  it('respects DST when walking across the change', () => {
    const r = nextSlot(
      [{ days: [1], time: '09:30' }],
      'Europe/London',
      new Date('2026-03-28T12:00:00Z'),
    );
    expect(r.toISOString()).toBe('2026-03-30T08:30:00.000Z');
  });
});

describe('helpers', () => {
  it('formats and validates zones', () => {
    expect(formatLocal(new Date('2026-12-08T05:00:00Z'), 'Asia/Karachi')).toMatch(
      /^2026-12-08 10:00/,
    );
    expect(() => assertTimeZone('Asia/Karachi')).not.toThrow();
  });
});
