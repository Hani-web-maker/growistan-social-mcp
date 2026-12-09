import type { Deps } from '../context.js';
import { audit, many, markAccountError, one, type AccountRow } from '../db/repo.js';
import { withScope } from '../db/scope.js';
import { WORKER_PRINCIPAL } from './publisher.js';
import type { Alerter } from '../lib/alerts.js';
import { AdapterError } from '../adapters/types.js';
import { accessToken, renewIfAging, selfRefreshing } from '../services/accounts.js';
import { dHash } from '../media/phash.js';

/**
 * Account health: once a day per account, ask the platform whether the token still works.
 * Meta Page tokens from a long-lived user token do not expire, but can be revoked; LinkedIn
 * member tokens expire after ~60 days and cannot be refreshed by self-serve apps.
 * Problems surface in list_accounts (status, warnings) and as alerts.
 */
export async function checkAccounts(deps: Deps, alert: Alerter, limit = 20): Promise<number> {
  const now = deps.now();
  const due = await many<{ id: string; brand_id: string }>(
    deps.db,
    'SELECT id, brand_id FROM worker_accounts_due($1, $2)',
    [new Date(now.getTime() - 24 * 3_600_000), limit],
  );
  for (const d of due) {
    await withScope({ user: WORKER_PRINCIPAL, brandId: d.brand_id }, () =>
      checkOne(deps, alert, d.id, now),
    );
  }
  return due.length;
}

async function checkOne(deps: Deps, alert: Alerter, accountId: string, now: Date): Promise<void> {
  const a = await one<AccountRow>(deps.db, 'SELECT * FROM accounts WHERE id = $1', [accountId]);
  if (!a) return;
  await deps.db.query('UPDATE accounts SET last_checked_at = $2 WHERE id = $1', [a.id, now]);
  let renewed = false;
  if (selfRefreshing(a.platform)) {
    // Short access tokens are normal here (X: 2 h): renew instead of declaring them expired.
    try {
      if (await renewIfAging(deps, a)) {
        renewed = true;
        await audit(deps.db, {
          brandId: a.brand_id,
          actor: { id: 'system:health', type: 'system' },
          action: 'account.token_renewed',
          target: a.id,
          result: 'ok',
          detail: { platform: a.platform },
        });
      }
    } catch (err) {
      if (err instanceof AdapterError && err.needsReconnect) {
        await alert(`${a.platform} account needs reconnect`, `${a.display_name}: ${err.message}`, {
          account: a.id,
        });
        return;
      }
      deps.log.warn({ err, account: a.id }, 'token renewal failed (will retry tomorrow)');
    }
  } else if (a.token_expires_at && a.token_expires_at.getTime() < now.getTime()) {
    await markAccountError(deps.db, a.brand_id, a.id, 'Token expired.', true);
    await alert(
      `${a.platform} token expired`,
      `${a.display_name} (${a.platform}) must be reconnected.`,
      { account: a.id },
    );
    return;
  }
  // A renewal just moved the expiries on, so there is nothing to warn about this time.
  if (!renewed) await warnExpiry(deps, alert, a, now);
  const adapter = deps.adapters.get(a.platform);
  if (!adapter?.checkHealth) return;
  try {
    const h = await adapter.checkHealth({
      id: a.id,
      remoteId: a.remote_id,
      token: await accessToken(deps, a),
      meta: a.meta,
    });
    if (!h.ok) {
      await markAccountError(deps.db, a.brand_id, a.id, h.message, h.needsReconnect);
      await audit(deps.db, {
        brandId: a.brand_id,
        actor: { id: 'system:health', type: 'system' },
        action: 'account.health',
        target: a.id,
        result: 'error',
        detail: { message: h.message },
      });
      if (h.needsReconnect)
        await alert(`${a.platform} account needs reconnect`, `${a.display_name}: ${h.message}`, {
          account: a.id,
        });
    }
  } catch (err) {
    deps.log.warn({ err, account: a.id }, 'health check failed (will retry tomorrow)');
  }
}

/** Warn this many days before a token that cannot refresh itself expires. */
export const EXPIRY_WARNING_DAYS = 7;

/**
 * One alert per account, 7 days before its connection runs out: the access token for tokens we
 * cannot refresh (LinkedIn members), the refresh token for the others (renewIfAging extends
 * those it can; this catches the rest). A reconnect stores new expiries, re-arming it.
 */
async function warnExpiry(deps: Deps, alert: Alerter, a: AccountRow, now: Date): Promise<void> {
  // What runs out: the refresh token when there is one (it renews the access token), else the
  // access token itself.
  const expiresAt = a.refresh_ciphertext ? a.refresh_expires_at : a.token_expires_at;
  if (!expiresAt) return;
  const msLeft = expiresAt.getTime() - now.getTime();
  if (msLeft > EXPIRY_WARNING_DAYS * 86_400_000) return;
  const armedSince = expiresAt.getTime() - (EXPIRY_WARNING_DAYS + 1) * 86_400_000;
  if (a.expiry_warned_at && a.expiry_warned_at.getTime() > armedSince) return;
  const days = Math.max(0, Math.floor(msLeft / 86_400_000));
  await deps.db.query('UPDATE accounts SET expiry_warned_at = $2 WHERE id = $1', [a.id, now]);
  await audit(deps.db, {
    brandId: a.brand_id,
    actor: { id: 'system:health', type: 'system' },
    action: 'account.expiry_warning',
    target: a.id,
    result: 'ok',
    detail: { platform: a.platform, expires_at: expiresAt.toISOString() },
  });
  await alert(
    `${a.platform} connection expires in ${days} day${days === 1 ? '' : 's'}`,
    `${a.display_name} (${a.platform}) stops publishing on ${expiresAt.toISOString().slice(0, 10)}. ` +
      `Ask Claude for get_connect_link (platform "${a.platform}") and have the account owner open it before then.`,
    { account: a.id },
  );
}

/** Expire old one-time links, flow states and OAuth rows. */
export async function cleanup(deps: Deps): Promise<void> {
  await deps.db.query('SELECT worker_cleanup($1)', [deps.now()]);
  await deps.db.query("DELETE FROM flow_states WHERE expires_at < now() - interval '1 day'");
  await deps.db.query("DELETE FROM oauth_codes WHERE expires_at < now() - interval '1 day'");
  await deps.db.query("DELETE FROM oauth_tokens WHERE expires_at < now() - interval '7 days'");
  await deps.db.query('DELETE FROM web_sessions WHERE expires_at < now()');
  await deps.db.query("DELETE FROM idempotency_keys WHERE created_at < now() - interval '30 days'");
}

/**
 * Perceptual-hash backfill (#39): images imported before media.phash existed get one, and the
 * post targets that use them pick it up, so near-duplicate detection also covers older posts.
 * A file that cannot be decoded is marked (probe.phash_error) and not tried again.
 */
export async function backfillPhashes(deps: Deps, limit = 50): Promise<number> {
  const due = await many<{ media_id: string; brand_id: string }>(
    deps.db,
    'SELECT media_id, brand_id FROM worker_phash_due($1)',
    [limit],
  );
  for (const d of due) {
    await withScope({ user: WORKER_PRINCIPAL, brandId: d.brand_id }, async () => {
      const m = await one<{ storage_key: string }>(
        deps.db,
        'SELECT storage_key FROM media WHERE id = $1',
        [d.media_id],
      );
      if (!m) return;
      let phash: string;
      try {
        phash = await dHash(await deps.storage.getPrivate(m.storage_key));
      } catch (err) {
        deps.log.warn({ err, media: d.media_id }, 'perceptual hash failed');
        await deps.db.query(
          `UPDATE media SET probe = probe || jsonb_build_object('phash_error', $2::text) WHERE id = $1`,
          [d.media_id, (err as Error).message.slice(0, 200)],
        );
        return;
      }
      await deps.db.query('UPDATE media SET phash = $2 WHERE id = $1', [d.media_id, phash]);
      // Rebuild each affected target's list, in media order, from the media rows.
      await deps.db.query(
        `UPDATE post_targets t SET media_phashes = COALESCE((
           SELECT array_agg(m.phash ORDER BY x.ord)
             FROM jsonb_array_elements_text(t.content->'media_ids') WITH ORDINALITY AS x(id, ord)
             JOIN media m ON m.id = x.id::uuid AND m.brand_id = t.brand_id
            WHERE m.phash IS NOT NULL), '{}')
          WHERE t.brand_id = $2 AND t.content->'media_ids' ? $1`,
        [d.media_id, d.brand_id],
      );
    });
  }
  return due.length;
}
