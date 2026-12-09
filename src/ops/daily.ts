import { DateTime } from 'luxon';
import type { Deps } from '../context.js';
import { one } from '../db/repo.js';
import { heartbeatAge, opsSnapshot, WORKER_STALE_S, type OpsSnapshot } from './snapshot.js';

/**
 * The daily ops email (issue #43): once a day at OPS_EMAIL_HOUR in OPS_TIMEZONE, a short
 * summary to ALERT_EMAIL_TO with what needs attention first. Counts only: no client data.
 */

export function attentionItems(s: OpsSnapshot, now: Date): string[] {
  const items: string[] = [];
  const age = heartbeatAge(s, now);
  if (s.kill_switch) items.push('The global kill switch is ON: nothing publishes.');
  if (age === null || age > WORKER_STALE_S)
    items.push(
      age === null
        ? 'The worker has never reported in.'
        : `The worker last looped ${Math.round(age / 60)} min ago (check docker compose logs worker).`,
    );
  if (s.overdue) items.push(`${s.overdue} scheduled posts are more than 5 minutes late.`);
  if (s.failed_24h)
    items.push(`${s.failed_24h} posts failed, were missed or need review in the last 24 h.`);
  const reconnect = Number(s.accounts.needs_reconnect ?? 0);
  if (reconnect) items.push(`${reconnect} accounts need reconnecting (get_connect_link).`);
  if (s.tokens_expiring_7d)
    items.push(`${s.tokens_expiring_7d} account tokens expire within 7 days.`);
  if (s.approval_emails_failing)
    items.push(`${s.approval_emails_failing} approval emails are failing (check SMTP).`);
  if (s.replies_failed) items.push(`${s.replies_failed} comment replies failed to send.`);
  if (s.engagement_sync_errors)
    items.push(`${s.engagement_sync_errors} accounts cannot read comments.`);
  const studioFailed = Number(s.studio_jobs.failed ?? 0);
  if (studioFailed) items.push(`${studioFailed} studio jobs have failed in total.`);
  return items;
}

export function opsEmail(
  s: OpsSnapshot,
  now: Date,
  date: string,
): { subject: string; text: string } {
  const items = attentionItems(s, now);
  const lines = [
    items.length ? 'Needs attention:' : 'Nothing needs attention.',
    ...items.map((i) => `- ${i}`),
    '',
    'Last 24 hours:',
    `- Published: ${s.published_24h}`,
    `- Failed, missed or needs review: ${s.failed_24h}`,
    '',
    'Now:',
    `- Brands: ${s.brands} (${s.brands_paused} paused)`,
    `- Scheduled posts: ${Number(s.targets.scheduled ?? 0) + Number(s.targets.retry_wait ?? 0)}`,
    `- Approvals waiting: ${s.approvals_pending}`,
    `- Comments and reviews needing a reply: ${s.inbox_needs_reply}`,
    `- Accounts: ${
      Object.entries(s.accounts)
        .map(([k, v]) => `${v} ${k}`)
        .join(', ') || 'none'
    }`,
    '',
    'Details: docs/RUNBOOK.md. Metrics: /metrics (Prometheus).',
  ];
  return {
    subject: `Daily ops ${date}: ${items.length ? `${items.length} item${items.length === 1 ? '' : 's'} need attention` : 'all clear'}`,
    text: lines.join('\n'),
  };
}

/** Send today's email if it is time and it was not sent yet. Returns true when sent. */
export async function sendDailyOps(deps: Deps): Promise<boolean> {
  const { OPS_EMAIL_HOUR, OPS_TIMEZONE, ALERT_EMAIL_TO } = deps.cfg;
  if (OPS_EMAIL_HOUR < 0 || !deps.mail || !ALERT_EMAIL_TO) return false;
  const local = DateTime.fromJSDate(deps.now(), { zone: OPS_TIMEZONE });
  if (local.hour < OPS_EMAIL_HOUR) return false;
  const date = local.toISODate()!;
  // Claim today's send first, so two workers never both send it.
  const claimed = await one<{ key: string }>(
    deps.db,
    `INSERT INTO settings (key, value, updated_by) VALUES ('ops_email_last', $1, 'system:worker')
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
       WHERE settings.value->>'date' IS DISTINCT FROM $2
     RETURNING key`,
    [JSON.stringify({ date }), date],
  );
  if (!claimed) return false;
  const s = await opsSnapshot(deps);
  const mail = opsEmail(s, deps.now(), date);
  try {
    await deps.mail({
      to: ALERT_EMAIL_TO.split(',')
        .map((e) => e.trim())
        .filter(Boolean),
      subject: `[growistan-social] ${mail.subject}`,
      text: mail.text,
    });
  } catch (err) {
    // Give it back so the next loop tries again.
    await deps.db.query(
      "DELETE FROM settings WHERE key = 'ops_email_last' AND value->>'date' = $1",
      [date],
    );
    deps.log.error({ err }, 'daily ops email failed');
    return false;
  }
  return true;
}
