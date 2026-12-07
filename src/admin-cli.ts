import { randomBytes } from 'node:crypto';
import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { audit, getGlobalKill, setGlobalKill } from './db/repo.js';

/**
 * Server-side admin commands (run on the VPS, never exposed to Claude):
 *   node dist/admin-cli.js kill-switch on "reason" | off | status
 *   node dist/admin-cli.js gen-key        → a new ENCRYPTION_KEYS entry value
 */
const [cmd, arg, ...rest] = process.argv.slice(2);
const out = (s: string) => process.stdout.write(`${s}\n`);

if (cmd === 'gen-key') {
  out(randomBytes(32).toString('base64'));
  process.exit(0);
}

const cfg = loadConfig();
const db = createPool(cfg.DATABASE_URL);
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
  } else {
    out('Usage: admin-cli kill-switch on "reason" | off | status ; admin-cli gen-key');
    process.exitCode = 2;
  }
} finally {
  await db.end();
}
