import type { MetricsSnapshot } from '../types.js';

/**
 * Parse a Graph insights response: { data: [{ name, values: [{ value }] }] } (Pages) or
 * { data: [{ name, values|total_value }] } (Instagram). A value that is an object (e.g. a
 * breakdown by reaction type) is summed.
 * Docs: https://developers.facebook.com/docs/graph-api/reference/insights
 */
export function parseInsights(body: Record<string, unknown>): Record<string, number> {
  const out: Record<string, number> = {};
  const rows = (body.data ?? []) as Array<{
    name?: string;
    values?: Array<{ value?: unknown }>;
    total_value?: { value?: unknown };
  }>;
  for (const r of rows) {
    if (!r.name) continue;
    const v = r.values?.[r.values.length - 1]?.value ?? r.total_value?.value;
    const n = toNumber(v);
    if (n !== undefined) out[r.name] = n;
  }
  return out;
}

function toNumber(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v)) return Number(v);
  if (v && typeof v === 'object')
    return Object.values(v as Record<string, unknown>).reduce<number>(
      (s, x) => s + (toNumber(x) ?? 0),
      0,
    );
  return undefined;
}

/** Map platform metric names onto the normalised fields (first name present wins). */
export function normalise(
  raw: Record<string, number>,
  map: Partial<Record<Exclude<keyof MetricsSnapshot, 'raw'>, string[]>>,
): MetricsSnapshot {
  const out: MetricsSnapshot = { raw };
  for (const [field, names] of Object.entries(map) as Array<
    [Exclude<keyof MetricsSnapshot, 'raw'>, string[]]
  >) {
    const hit = names.find((n) => raw[n] !== undefined);
    if (hit) out[field] = raw[hit]!;
  }
  return out;
}

/** Summary counts from `?fields=reactions.summary(total_count).limit(0),comments...` */
export function summaryCount(body: Record<string, unknown>, field: string): number | undefined {
  const f = body[field] as { summary?: { total_count?: number }; count?: number } | undefined;
  return f?.summary?.total_count ?? f?.count;
}
