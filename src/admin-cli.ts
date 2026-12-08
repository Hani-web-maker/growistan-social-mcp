import { randomBytes } from 'node:crypto';
import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { audit, getGlobalKill, setGlobalKill } from './db/repo.js';
import { ToolError } from './lib/errors.js';
import { S3Storage } from './media/storage.js';
import { eraseBrand, forgetAccount } from './services/erasure.js';

/**
 * Server-side admin commands (run on the VPS, never exposed to Claude):
 *   node dist/admin-cli.js kill-switch on "reason" | off | status
 *   node dist/admin-cli.js gen-key        → a new ENCRYPTION_KEYS entry value
 *   node dist/admin-cli.js forget-account <admin-email> <platform> <remote-id> "reason"
 *   node dist/admin-cli.js erase-brand <admin-email> <slug> "ERASE <slug>" "reason"
 * The last two delete data on request (/legal/data-deletion); they run under RLS as the named
 * agency admin, who is recorded in the audit log.
 */
const [cmd, arg, ...rest] = process.argv.slice(2);
const out = (s: string) => process.stdout.write(`${s}\n`);

if (cmd === 'gen-key') {
  out(randomBytes(32).toString('base64'));
  process.exit(0);
}

const cfg = loadConfig();
const db = createPool(cfg.DATABASE_URL);
const admin = (email: string) => ({
  id: `admin-cli:${process.env.USER ?? 'unknown'}`,
  email: email.trim().toLowerCase(),
  type: 'human' as const,
});
const actor = { id: `admin-cli:${process.env.USER ?? 'unknown'}`, type: 'human' as const };
try {
  if (cmd === 'kill-switch' && (arg === 'on' || arg === 'off')) {
    await setGlobalKill(db, arg === 'on', actor.id, rest.join(' ') || undefined);
    await audit(db, {
      actor,
      action: `kill_switch.${arg}`,
      result: 'ok',
      detail: { reason: rest.join(' ') },
    });
    out(`Global kill switch is now ${arg.toUpperCase()}.`);
  } else if (cmd === 'kill-switch' && arg === 'status') {
    const k = await getGlobalKill(db, cfg.GLOBAL_KILL_SWITCH);
    out(k.on ? `ON (by ${k.by}${k.reason ? `: ${k.reason}` : ''})` : 'OFF');
  } else if (cmd === 'forget-account' && arg && rest.length >= 3) {
    const [platform, remoteId, ...why] = rest as [string, string, ...string[]];
    const r = await forgetAccount({ db }, admin(arg), platform, remoteId, why.join(' '));
    out(
      `Tokens deleted for ${r.accounts} account(s); ${r.cancelled_targets} waiting post(s) cancelled.`,
    );
  } else if (cmd === 'erase-brand' && arg && rest.length >= 3) {
    const [slug, confirm, ...why] = rest as [string, string, ...string[]];
    const r = await eraseBrand(
      { db, storage: new S3Storage(cfg) },
      admin(arg),
      slug,
      confirm,
      why.join(' '),
    );
    out(`Brand ${slug} erased (${r.objects_deleted} stored files deleted).`);
  } else {
    out(
      'Usage: admin-cli kill-switch on "reason" | off | status ; gen-key ; forget-account <admin-email> <platform> <remote-id> "reason" ; erase-brand <admin-email> <slug> "ERASE <slug>" "reason"',
    );
    process.exitCode = 2;
  }
} catch (err) {
  out(err instanceof ToolError ? `${err.message} ${err.fix ?? ''}` : String(err));
  process.exitCode = 1;
} finally {
  await db.end();
}
