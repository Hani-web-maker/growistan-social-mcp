import type pg from 'pg';
import type { Deps } from '../context.js';
import type { Actor } from '../domain.js';
import { randomToken, sha256Hex } from '../lib/crypto.js';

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
    kind: 'post' | 'policy';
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
     VALUES ($1, $2, $3, $4, $8, $5, $6, now() + make_interval(days => $7)) RETURNING id`,
    [
      p.brandId,
      p.kind,
      p.subjectId,
      sha256Hex(token),
      JSON.stringify(p.payload),
      p.requestedBy.email ? `${p.requestedBy.id} (${p.requestedBy.email})` : p.requestedBy.id,
      APPROVAL_TTL_DAYS,
      deps.enc.encrypt(token, `approval:${p.brandId}`),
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
