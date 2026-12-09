import type { Deps } from '../context.js';
import { audit, many, markAccountError, type AccountRow } from '../db/repo.js';
import type { Alerter } from '../lib/alerts.js';
import { accessToken } from '../services/accounts.js';

/**
 * Account health: once a day per account, ask the platform whether the token still works.
 * Meta Page tokens from a long-lived user token do not expire, but can be revoked; LinkedIn
 * member tokens expire after ~60 days and cannot be refreshed by self-serve apps.
 * Problems surface in list_accounts (status, warnings) and as alerts.
 */
export async function checkAccounts(deps: Deps, alert: Alerter, limit = 20): Promise<number> {
  const now = deps.now();
  const due = await many<AccountRow>(
    deps.db,
    `SELECT * FROM accounts WHERE status = 'active' AND platform <> 'google_drive'
       AND (last_checked_at IS NULL OR last_checked_at < $1) ORDER BY last_checked_at NULLS FIRST LIMIT $2`,
    [new Date(now.getTime() - 24 * 3_600_000), limit],
  );
  for (const a of due) {
    await deps.db.query('UPDATE accounts SET last_checked_at = $2 WHERE id = $1', [a.id, now]);
    if (a.token_expires_at && a.token_expires_at.getTime() < now.getTime()) {
      await markAccountError(deps.db, a.brand_id, a.id, 'Token expired.', true);
      await alert(
        `${a.platform} token expired`,
        `${a.display_name} (${a.platform}) must be reconnected.`,
        { account: a.id },
      );
      continue;
    }
    const adapter = deps.adapters.get(a.platform);
    if (!adapter?.checkHealth) continue;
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
  return due.length;
}

/** Expire old one-time links, flow states and OAuth rows. */
export async function cleanup(deps: Deps): Promise<void> {
  await deps.db.query("DELETE FROM flow_states WHERE expires_at < now() - interval '1 day'");
  await deps.db.query("DELETE FROM connect_links WHERE expires_at < now() - interval '7 days'");
  await deps.db.query("DELETE FROM oauth_codes WHERE expires_at < now() - interval '1 day'");
  await deps.db.query("DELETE FROM oauth_tokens WHERE expires_at < now() - interval '7 days'");
  await deps.db.query('DELETE FROM web_sessions WHERE expires_at < now()');
  await deps.db.query("DELETE FROM idempotency_keys WHERE created_at < now() - interval '30 days'");
  await deps.db.query(
    "UPDATE approvals SET status = 'expired' WHERE status = 'pending' AND expires_at < now()",
  );
}
