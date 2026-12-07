import { DateTime, IANAZone } from 'luxon';
import { z } from 'zod';
import { ToolError } from './errors.js';

/** A posting slot in the brand's local time: days (1 = Monday … 7 = Sunday) and HH:mm. */
export const SlotSchema = z.object({
  days: z.array(z.number().int().min(1).max(7)).min(1).max(7),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'time must be HH:mm (24 h)'),
});
export type Slot = z.infer<typeof SlotSchema>;

/** Used when a brand has no posting slots configured. */
export const DEFAULT_SLOTS: Slot[] = [
  { days: [1, 2, 3, 4, 5, 6, 7], time: '10:00' },
  { days: [1, 2, 3, 4, 5], time: '19:00' },
];

export const WhenSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('now') }),
  z.object({
    type: z.literal('at'),
    local: z
      .string()
      .describe(
        'Local wall-clock time "YYYY-MM-DDTHH:mm" in `timezone` (default: the brand time zone). An ISO time with Z or an offset is also accepted.',
      ),
    timezone: z
      .string()
      .optional()
      .describe('IANA zone, e.g. "Asia/Karachi". Defaults to the brand zone.'),
  }),
  z.object({ type: z.literal('next_slot') }),
  z.object({ type: z.literal('draft') }),
]);
export type When = z.infer<typeof WhenSchema>;

export function assertTimeZone(tz: string): void {
  if (!IANAZone.isValidZone(tz)) {
    throw new ToolError(
      'invalid_timezone',
      `"${tz}" is not a valid IANA time zone.`,
      'Use a zone like "Asia/Karachi", "Europe/London" or "America/New_York".',
    );
  }
}

/** How far in the past an `at` time may be and still be treated as "now". */
export const PAST_TOLERANCE_MS = 5 * 60_000;
export const MAX_AHEAD_DAYS = 400;

export interface ResolvedWhen {
  scheduledAt: Date | null;
  kind: When['type'];
  /** Human-readable local time in the brand zone. */
  local: string | null;
}

/**
 * Turn a `when` into a UTC instant.
 *
 * DST: a local time that does not exist (clocks jump forward) is rejected with a fix;
 * an ambiguous local time (clocks fall back) resolves to the first occurrence, and we say so.
 */
export function resolveWhen(
  when: When,
  opts: { brandTz: string; slots: Slot[]; now: Date; isTaken?: (d: Date) => boolean },
): ResolvedWhen & { warnings: string[] } {
  const warnings: string[] = [];
  const fmt = (d: Date) => formatLocal(d, opts.brandTz);
  switch (when.type) {
    case 'draft':
      return { scheduledAt: null, kind: 'draft', local: null, warnings };
    case 'now':
      return { scheduledAt: opts.now, kind: 'now', local: fmt(opts.now), warnings };
    case 'at': {
      const zone = when.timezone ?? opts.brandTz;
      assertTimeZone(zone);
      const hasOffset = /([zZ]|[+-]\d\d:?\d\d)$/.test(when.local);
      const dt = DateTime.fromISO(when.local, { zone, setZone: false });
      if (!dt.isValid) {
        throw new ToolError(
          'invalid_time',
          `"${when.local}" is not a valid date-time.`,
          'Use "YYYY-MM-DDTHH:mm", e.g. "2026-12-08T10:00".',
        );
      }
      let chosen = dt;
      if (!hasOffset) {
        const wanted = DateTime.fromISO(when.local, { zone: 'UTC' }).toFormat("yyyy-LL-dd'T'HH:mm");
        const wall = (x: DateTime) => x.setZone(zone).toFormat("yyyy-LL-dd'T'HH:mm");
        if (wall(dt) !== wanted) {
          throw new ToolError(
            'nonexistent_local_time',
            `${when.local} does not exist in ${zone} (the clocks jump forward that night).`,
            `Use ${wall(dt)} instead, or another time.`,
          );
        }
        // Clocks fall back: the same wall time happens twice. Luxon picks the later one;
        // people mean the first, so step back an hour when that is the same wall time.
        const earlier = dt.minus({ hours: 1 });
        const ambiguous = wall(earlier) === wanted || wall(dt.plus({ hours: 1 })) === wanted;
        if (wall(earlier) === wanted) chosen = earlier;
        if (ambiguous) {
          warnings.push(
            `${when.local} happens twice in ${zone} (clocks fall back); using the first one (UTC${chosen.setZone(zone).toFormat('ZZ')}).`,
          );
        }
      }
      const at = chosen.toJSDate();
      if (at.getTime() < opts.now.getTime() - PAST_TOLERANCE_MS) {
        throw new ToolError(
          'time_in_past',
          `${fmt(at)} is in the past.`,
          'Pick a future time, or use when: {type: "now"}.',
        );
      }
      if (at.getTime() > opts.now.getTime() + MAX_AHEAD_DAYS * 86_400_000) {
        throw new ToolError(
          'time_too_far',
          `${fmt(at)} is more than ${MAX_AHEAD_DAYS} days ahead.`,
          'Pick a nearer date.',
        );
      }
      const scheduledAt = at.getTime() < opts.now.getTime() ? opts.now : at;
      return { scheduledAt, kind: 'at', local: fmt(scheduledAt), warnings };
    }
    case 'next_slot': {
      const slots = opts.slots.length ? opts.slots : DEFAULT_SLOTS;
      const next = nextSlot(slots, opts.brandTz, opts.now, opts.isTaken);
      if (!opts.slots.length)
        warnings.push(
          'The brand has no posting slots; used the default slots (10:00 daily, 19:00 weekdays).',
        );
      return { scheduledAt: next, kind: 'next_slot', local: fmt(next), warnings };
    }
  }
}

/** Earliest slot at least 10 minutes from now that is not taken; searches 60 days. */
export function nextSlot(
  slots: Slot[],
  tz: string,
  now: Date,
  isTaken: (d: Date) => boolean = () => false,
): Date {
  const earliest = now.getTime() + 10 * 60_000;
  const start = DateTime.fromJSDate(now, { zone: tz }).startOf('day');
  for (let day = 0; day < 60; day += 1) {
    const d = start.plus({ days: day });
    const candidates = slots
      .filter((s) => s.days.includes(d.weekday))
      .map((s) => {
        const [h, m] = s.time.split(':').map(Number) as [number, number];
        return d.set({ hour: h, minute: m, second: 0, millisecond: 0 }).toJSDate();
      })
      .sort((a, b) => a.getTime() - b.getTime());
    for (const c of candidates) {
      if (c.getTime() >= earliest && !isTaken(c)) return c;
    }
  }
  throw new ToolError(
    'no_free_slot',
    'No free posting slot in the next 60 days.',
    'Use when: {type: "at", local: "..."} instead, or add posting_slots to the brand.',
  );
}

export function formatLocal(d: Date, tz: string): string {
  const dt = DateTime.fromJSDate(d, { zone: tz });
  return `${dt.toFormat('yyyy-LL-dd HH:mm')} ${tz} (UTC${dt.toFormat('ZZ')})`;
}
