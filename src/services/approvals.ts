import type pg from 'pg';
import type { Deps } from '../context.js';
import type { Actor } from '../domain.js';
import { audit, many, one } from '../db/repo.js';
import { withScope } from '../db/scope.js';
import { randomToken, sha256Hex } from '../lib/crypto.js';
import { scrubSecrets } from '../lib/secrets.js';
import { formatLocal } from '../lib/time.js';

export const APPROVAL_TTL_DAYS = 14;

export interface CreatedApproval {
  id: string;
  url: string;
}

/**
 * An approval is a one-time link. Opening it is not enough: the page requires a signed-in,
 * allow-listed Google account, so Claude cannot approve its own requests.
 */
export async function createApproval(
  c: pg.PoolClient,
  deps: Deps,
  p: {
    brandId: string;
    kind: 'post' | 'policy' | 'reply';
    subjectId: string | null;
    payload: Record<string, unknown>;
    requestedBy: Actor;
  },
): Promise<CreatedApproval> {
  const token = randomToken('apv_');
  if (p.subjectId) {
    await c.query(
      "UPDATE approvals SET status = 'superseded' WHERE subject_id = $1 AND status = 'pending'",
      [p.subjectId],
    );
  }
  const row = await c.query<{ id: string }>(
    `INSERT INTO approvals (brand_id, kind, subject_id, token_hash, token_ciphertext, payload, requested_by, expires_at)
     VALUES ($1, $2, $3, $4, $8, $5, $6, $9::timestamptz + make_interval(days => $7)) RETURNING id`,
    [
      p.brandId,
      p.kind,
      p.subjectId,
      sha256Hex(token),
      JSON.stringify(p.payload),
      p.requestedBy.email ? `${p.requestedBy.id} (${p.requestedBy.email})` : p.requestedBy.id,
      APPROVAL_TTL_DAYS,
      deps.enc.encrypt(token, `approval:${p.brandId}`),
      deps.now(),
    ],
  );
  return { id: row.rows[0]!.id, url: `${deps.cfg.PUBLIC_BASE_URL}/approve/${token}` };
}

/** The approval link for a pending approval, or null when none is pending. */
export async function approvalUrl(
  deps: Deps,
  brandId: string,
  approvalId: string | null,
): Promise<string | null> {
  if (!approvalId) return null;
  const r = await deps.db.query<{ token_ciphertext: string; status: string }>(
    'SELECT token_ciphertext, status FROM approvals WHERE id = $1 AND brand_id = $2',
    [approvalId, brandId],
  );
  const row = r.rows[0];
  if (!row || row.status !== 'pending') return null;
  return `${deps.cfg.PUBLIC_BASE_URL}/approve/${deps.enc.decrypt(row.token_ciphertext, `approval:${brandId}`)}`;
}

/**
 * Worker: email the link of each new pending approval (#37) to the brand's owners and managers
 * (or the agency admins when the brand has none). Runs every tick; without SMTP it does nothing
 * and the link is still in the tool response. The link itself needs a signed-in allow-listed
 * Google account to act, so a forwarded email alone cannot approve anything.
 */
export async function sendApprovalEmails(deps: Deps, limit = 10): Promise<number> {
  const mail = deps.mail;
  if (!mail) return 0;
  const now = deps.now();
  const due = await many<{ approval_id: string; brand_id: string; recipients: string[] }>(
    deps.db,
    'SELECT * FROM worker_approvals_to_notify($1, $2)',
    [now, limit],
  );
  for (const d of due) {
    await withScope({ user: 'system:worker', brandId: d.brand_id }, async () => {
      const a = await one<{
        id: string;
        kind: string;
        subject_id: string | null;
        token_ciphertext: string;
        requested_by: string;
        expires_at: Date;
        payload: Record<string, unknown>;
      }>(
        deps.db,
        "SELECT * FROM approvals WHERE id = $1 AND status = 'pending' AND notified_at IS NULL",
        [d.approval_id],
      );
      if (!a) return;
      if (!d.recipients.length) {
        await deps.db.query(
          'UPDATE approvals SET notify_attempts = 5, notify_error = $2 WHERE id = $1',
          [a.id, 'Nobody to email: the brand has no owner or manager and there is no admin.'],
        );
        return;
      }
      const brand = (await one<{ name: string; timezone: string }>(
        deps.db,
        'SELECT name, timezone FROM brands WHERE id = $1',
        [d.brand_id],
      ))!;
      const url = `${deps.cfg.PUBLIC_BASE_URL}/approve/${deps.enc.decrypt(a.token_ciphertext, `approval:${d.brand_id}`)}`;
      const msg = await approvalMessage(deps, a, brand, url);
      try {
        await mail({ to: d.recipients, subject: msg.subject, text: msg.text });
        await deps.db.query(
          'UPDATE approvals SET notified_at = $2, notified_to = $3, notify_error = NULL WHERE id = $1',
          [a.id, deps.now(), d.recipients],
        );
        await audit(deps.db, {
          brandId: d.brand_id,
          actor: { id: 'system:worker', type: 'system' },
          action: 'approval.emailed',
          target: a.subject_id ?? a.id,
          result: 'ok',
          detail: { recipients: d.recipients.length },
        });
      } catch (err) {
        deps.log.warn({ err, approval: a.id }, 'approval email failed');
        await deps.db.query(
          `UPDATE approvals SET notify_attempts = notify_attempts + 1, notify_error = $2,
                  notify_next_at = $3::timestamptz + make_interval(mins => 10 * (notify_attempts + 1))
            WHERE id = $1`,
          [a.id, scrubSecrets((err as Error).message).slice(0, 300), deps.now()],
        );
      }
    });
  }
  return due.length;
}

async function approvalMessage(
  deps: Deps,
  a: {
    kind: string;
    subject_id: string | null;
    requested_by: string;
    expires_at: Date;
    payload: Record<string, unknown>;
  },
  brand: { name: string; timezone: string },
  url: string,
): Promise<{ subject: string; text: string }> {
  const expires = formatLocal(a.expires_at, brand.timezone);
  const footer = `\n\nOpen to review: ${url}\n\nYou will be asked to sign in with your Google account. The link works once and expires ${expires}.\nRequested by ${a.requested_by}.\n— Growistan Social`;
  if (a.kind === 'policy')
    return {
      subject: `[${brand.name}] Approve a policy change`,
      text: `A change that loosens ${brand.name}'s posting policy is waiting for your approval.${footer}`,
    };
  if (a.kind === 'reply') {
    const r = await one<{
      platform: string;
      kind: string;
      author_name: string | null;
      body: string;
    }>(deps.db, 'SELECT platform, kind, author_name, body FROM inbox_items WHERE id = $1', [
      a.subject_id,
    ]);
    const draft = typeof a.payload.text === 'string' ? a.payload.text : '';
    return {
      subject: `[${brand.name}] Approve a reply to a ${r?.platform ?? ''} ${r?.kind ?? 'comment'}`,
      text: `${r?.author_name ?? 'Someone'} wrote:\n\n${clip(r?.body ?? '')}\n\nDrafted reply:\n\n${clip(draft)}\n\nYou can send it as is, edit it first, or reject it.${footer}`,
    };
  }
  const p = await one<{ caption: string; scheduled_at: Date | null; platforms: string[] }>(
    deps.db,
    `SELECT p.caption, p.scheduled_at, ARRAY(SELECT DISTINCT t.platform FROM post_targets t
       WHERE t.post_id = p.id ORDER BY 1) AS platforms FROM posts p WHERE p.id = $1`,
    [a.subject_id],
  );
  const when = p?.scheduled_at
    ? formatLocal(p.scheduled_at, brand.timezone)
    : 'as soon as approved';
  return {
    subject: `[${brand.name}] Approve a post for ${(p?.platforms ?? []).join(', ')}`,
    text: `A post for ${brand.name} is waiting for your approval.\n\nWhen: ${when}\nPlatforms: ${(p?.platforms ?? []).join(', ')}\n\n${clip(p?.caption ?? '')}\n\nYou can approve it as is, edit the caption first, or reject it.${footer}`,
  };
}

function clip(s: string): string {
  return s.length > 600 ? `${s.slice(0, 600)}…` : s;
}
