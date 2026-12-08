import type { Deps } from '../context.js';
import { audit, many, markAccountError, one, type AccountRow } from '../db/repo.js';
import { withScope } from '../db/scope.js';
import { WORKER_PRINCIPAL } from './publisher.js';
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
  if (a.token_expires_at && a.token_expires_at.getTime() < now.getTime()) {
    await markAccountError(deps.db, a.brand_id, a.id, 'Token expired.', true);
    await alert(
      `${a.platform} token expired`,
      `${a.display_name} (${a.platform}) must be reconnected.`,
      { account: a.id },
    );
    return;
  }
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

/** Expire old one-time links, flow states and OAuth rows. */
export async function cleanup(deps: Deps): Promise<void> {
  await deps.db.query('SELECT worker_cleanup($1)', [deps.now()]);
  await deps.db.query("DELETE FROM flow_states WHERE expires_at < now() - interval '1 day'");
  await deps.db.query("DELETE FROM oauth_codes WHERE expires_at < now() - interval '1 day'");
  await deps.db.query("DELETE FROM oauth_tokens WHERE expires_at < now() - interval '7 days'");
  await deps.db.query('DELETE FROM web_sessions WHERE expires_at < now()');
  await deps.db.query("DELETE FROM idempotency_keys WHERE created_at < now() - interval '30 days'");
}
