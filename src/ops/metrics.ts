import type { OpsSnapshot } from './snapshot.js';
import { heartbeatAge } from './snapshot.js';

/**
 * Prometheus text exposition (format 0.0.4) without a client library: counters for HTTP
 * requests kept in memory per process, gauges from the ops snapshot. Labels come from fixed
 * sets (route group, method, status class), never from request data, so cardinality stays
 * bounded. https://prometheus.io/docs/instrumenting/exposition_formats/
 */

const GROUPS = [
  'mcp',
  'oauth',
  'approve',
  'connect',
  'reports',
  'health',
  'legal',
  'auth',
] as const;
const METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'HEAD'] as const;

/** Route group of a path: its first segment if known, else "other". */
export function routeGroup(path: string): string {
  const first = path.split('/')[1] ?? '';
  if (
    first === '.well-known' ||
    first === 'token' ||
    first === 'register' ||
    first === 'authorize' ||
    first === 'revoke'
  )
    return 'oauth';
  if (first === 'ready' || first === 'metrics') return 'health';
  return (GROUPS as readonly string[]).includes(first) ? first : 'other';
}

export class HttpCounters {
  private readonly counts = new Map<string, number>();
  private readonly durations = new Map<string, { sum: number; count: number }>();

  observe(method: string, path: string, status: number, ms: number): void {
    const m = (METHODS as readonly string[]).includes(method) ? method : 'OTHER';
    const key = `${routeGroup(path)}|${m}|${Math.floor(status / 100)}xx`;
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
    const g = routeGroup(path);
    const d = this.durations.get(g) ?? { sum: 0, count: 0 };
    d.sum += ms / 1000;
    d.count += 1;
    this.durations.set(g, d);
  }

  lines(): string[] {
    const out = [
      '# HELP gsm_http_requests_total HTTP requests by route group, method and status class.',
      '# TYPE gsm_http_requests_total counter',
    ];
    for (const [k, v] of [...this.counts].sort()) {
      const [group, method, status] = k.split('|');
      out.push(
        `gsm_http_requests_total{group="${group}",method="${method}",status="${status}"} ${v}`,
      );
    }
    out.push(
      '# HELP gsm_http_request_duration_seconds Time spent answering requests, by route group.',
      '# TYPE gsm_http_request_duration_seconds summary',
    );
    for (const [g, d] of [...this.durations].sort()) {
      out.push(`gsm_http_request_duration_seconds_sum{group="${g}"} ${d.sum.toFixed(6)}`);
      out.push(`gsm_http_request_duration_seconds_count{group="${g}"} ${d.count}`);
    }
    return out;
  }
}

const LABEL_SAFE = /^[a-z_]{1,40}$/;

function gauge(
  name: string,
  help: string,
  values: Array<[Record<string, string>, number]>,
): string[] {
  const out = [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`];
  for (const [labels, v] of values) {
    const l = Object.entries(labels)
      .filter(([, val]) => LABEL_SAFE.test(val))
      .map(([k, val]) => `${k}="${val}"`)
      .join(',');
    out.push(`${name}${l ? `{${l}}` : ''} ${v}`);
  }
  return out;
}

const by = (rec: Record<string, number>, label: string): Array<[Record<string, string>, number]> =>
  Object.entries(rec).map(([k, v]) => [{ [label]: k }, Number(v)]);

export function metricsText(
  snap: OpsSnapshot,
  http: HttpCounters,
  now: Date,
  proc: { uptimeS: number; rssBytes: number; heapBytes: number },
): string {
  const age = heartbeatAge(snap, now);
  return [
    ...gauge('gsm_up', 'The app is serving.', [[{}, 1]]),
    ...gauge('gsm_process_uptime_seconds', 'App process uptime.', [[{}, Math.round(proc.uptimeS)]]),
    ...gauge('gsm_process_resident_memory_bytes', 'App resident memory.', [[{}, proc.rssBytes]]),
    ...gauge('gsm_process_heap_used_bytes', 'App V8 heap in use.', [[{}, proc.heapBytes]]),
    ...gauge('gsm_brands', 'Brands.', [[{}, Number(snap.brands)]]),
    ...gauge('gsm_brands_paused', 'Brands paused.', [[{}, Number(snap.brands_paused)]]),
    ...gauge('gsm_post_targets', 'Post targets by status.', by(snap.targets, 'status')),
    ...gauge('gsm_post_targets_overdue', 'Scheduled targets more than 5 minutes late.', [
      [{}, Number(snap.overdue)],
    ]),
    ...gauge('gsm_published_24h', 'Targets published in the last 24 hours.', [
      [{}, Number(snap.published_24h)],
    ]),
    ...gauge('gsm_failed_24h', 'Targets failed, missed or needing review in the last 24 hours.', [
      [{}, Number(snap.failed_24h)],
    ]),
    ...gauge('gsm_accounts', 'Connected accounts by status.', by(snap.accounts, 'status')),
    ...gauge('gsm_tokens_expiring_7d', 'Active accounts whose token runs out within 7 days.', [
      [{}, Number(snap.tokens_expiring_7d)],
    ]),
    ...gauge('gsm_approvals_pending', 'Approvals waiting for a human.', [
      [{}, Number(snap.approvals_pending)],
    ]),
    ...gauge('gsm_approval_emails_failing', 'Approval emails that failed and are retrying.', [
      [{}, Number(snap.approval_emails_failing)],
    ]),
    ...gauge('gsm_inbox_needs_reply', 'Comments and reviews that need a reply.', [
      [{}, Number(snap.inbox_needs_reply)],
    ]),
    ...gauge('gsm_replies_failed', 'Replies that failed to send.', [
      [{}, Number(snap.replies_failed)],
    ]),
    ...gauge('gsm_engagement_sync_errors', 'Accounts whose comment sync is failing.', [
      [{}, Number(snap.engagement_sync_errors)],
    ]),
    ...gauge('gsm_studio_jobs', 'Studio jobs by status.', by(snap.studio_jobs, 'status')),
    ...gauge(
      'gsm_worker_heartbeat_age_seconds',
      'Seconds since the worker last looped (-1: never).',
      [[{}, age ?? -1]],
    ),
    ...gauge('gsm_kill_switch', 'Global kill switch engaged (1) or not (0).', [
      [{}, snap.kill_switch ? 1 : 0],
    ]),
    ...http.lines(),
    '',
  ].join('\n');
}
