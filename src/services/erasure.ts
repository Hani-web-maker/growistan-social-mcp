/**
 * Data deletion on request (the promise on /legal/data-deletion). Run by an agency admin
 * through the admin CLI, under RLS as that admin, so the audit log names the person.
 *
 * - forgetAccount: one connected account (for a Facebook Page, also the Instagram account
 *   connected through it, which holds the same Page token). Its tokens are deleted, it is disabled, and posts
 *   still waiting to go out on it are cancelled. The row stays (published posts refer to it).
 * - eraseBrand: everything held for a brand. Media objects are deleted from storage first,
 *   (originals, renditions, brand assets such as music and logos), then the brand row, which
 *   cascades to accounts, posts, targets, media, renditions, assets, studio jobs, metrics,
 *   approvals and policy.
 *
 * The audit log is append-only by design (it is the accountability record) and keeps what
 * was done and by whom; it never holds tokens.
 */
import type { Deps } from '../context.js';
import { audit } from '../db/repo.js';
import { tx } from '../db/pool.js';
import { asActor } from '../db/scope.js';
import { ToolError } from '../lib/errors.js';

export interface Admin {
  id: string;
  email: string;
  type: 'human';
}

const WAITING = ['draft', 'pending_approval', 'scheduled', 'retry_wait'];

export async function forgetAccount(
  deps: Pick<Deps, 'db'>,
  admin: Admin,
  platform: string,
  remoteId: string,
  reason: string,
): Promise<{ accounts: number; cancelled_targets: number }> {
  return asActor(admin, () =>
    tx(deps.db, async (c) => {
      const accounts = await c.query<{
        id: string;
        brand_id: string;
        platform: string;
        remote_id: string;
      }>(
        `UPDATE accounts SET token_ciphertext = NULL, refresh_ciphertext = NULL,
           token_expires_at = NULL, refresh_expires_at = NULL, status = 'disabled',
           last_error = 'Data deleted on request', last_error_at = now(), updated_at = now()
         WHERE (platform = $1 AND remote_id = $2)
            -- An Instagram account connected through a Facebook Page holds that Page's token.
            OR ($1 = 'facebook' AND platform = 'instagram' AND meta->>'page_id' = $2)
         RETURNING id, brand_id, platform, remote_id`,
        [platform, remoteId],
      );
      if (!accounts.rowCount) {
        throw new ToolError(
          'not_found',
          `No ${platform} account ${remoteId} that you can manage.`,
          'Check the platform and the account id (list_accounts shows them).',
        );
      }
      const ids = accounts.rows.map((a) => a.id);
      const cancelled = await c.query(
        `UPDATE post_targets SET status = 'cancelled', lease_owner = NULL, lease_until = NULL,
           error_code = 'account_deleted', error_message = 'The account was disconnected and its data deleted.',
           updated_at = now()
         WHERE account_id = ANY($1::uuid[]) AND status = ANY($2::text[])`,
        [ids, WAITING],
      );
      for (const a of accounts.rows) {
        await audit(c, {
          brandId: a.brand_id,
          actor: admin,
          action: 'account.forget',
          target: `${a.platform}:${a.remote_id}`,
          result: 'ok',
          detail: { reason, cancelled_targets: cancelled.rowCount },
        });
      }
      return { accounts: accounts.rowCount, cancelled_targets: cancelled.rowCount ?? 0 };
    }),
  );
}

export async function eraseBrand(
  deps: Pick<Deps, 'db' | 'storage'>,
  admin: Admin,
  slug: string,
  confirm: string,
  reason: string,
): Promise<{ brand_id: string; objects_deleted: number }> {
  if (confirm !== `ERASE ${slug}`) {
    throw new ToolError(
      'confirm_required',
      `Erasing a brand cannot be undone.`,
      `Pass the confirmation exactly as "ERASE ${slug}".`,
    );
  }
  return asActor(admin, async () => {
    const brand = await deps.db.query<{ id: string }>('SELECT id FROM brands WHERE slug = $1', [
      slug,
    ]);
    const id = brand.rows[0]?.id;
    if (!id) {
      throw new ToolError(
        'not_found',
        `No brand "${slug}" that you can manage.`,
        'Check the slug.',
      );
    }
    const priv = await deps.db.query<{ k: string }>(
      `SELECT storage_key AS k FROM media WHERE brand_id = $1
       UNION SELECT storage_key FROM brand_assets WHERE brand_id = $1`,
      [id],
    );
    const pub = await deps.db.query<{ k: string }>(
      `SELECT storage_key AS k FROM media_renditions WHERE brand_id = $1 AND storage_key IS NOT NULL
       UNION SELECT cover_key FROM media_renditions WHERE brand_id = $1 AND cover_key IS NOT NULL`,
      [id],
    );
    // Objects first: if this stops half way, the rows still point at what is left and a rerun
    // finishes the job (deleting a missing object is not an error).
    for (const r of priv.rows) await deps.storage.deletePrivate(r.k);
    for (const r of pub.rows) await deps.storage.deletePublic(r.k);
    await tx(deps.db, async (c) => {
      // Audit first: once the brand is gone RLS no longer lets us write rows for it. Same
      // transaction, so a refused delete leaves no audit row either.
      await audit(c, {
        brandId: id,
        actor: admin,
        action: 'brand.erase',
        target: slug,
        result: 'ok',
        detail: { reason, objects_deleted: priv.rows.length + pub.rows.length },
      });
      const del = await c.query('DELETE FROM brands WHERE id = $1', [id]);
      if (!del.rowCount) {
        throw new ToolError(
          'forbidden',
          `You cannot erase brand "${slug}".`,
          'Only an agency admin can.',
        );
      }
    });
    return { brand_id: id, objects_deleted: priv.rows.length + pub.rows.length };
  });
}
