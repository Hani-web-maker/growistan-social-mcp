/**
 * #43 operations on real Postgres: /health and /ready, the Prometheus endpoint (auth, content,
 * no client data), the worker heartbeat, the daily ops email (once a day, retried on failure)
 * and the 7-day warning for refresh tokens that run out.
 */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/http/app.js';
import type { Mail } from '../../src/lib/mailer.js';
import { attentionItems, sendDailyOps } from '../../src/ops/daily.js';
import { beat, opsSnapshot, readiness, shippedMigrations } from '../../src/ops/snapshot.js';
import { checkAccounts } from '../../src/worker/maintenance.js';
import { claude, makeDeps, seedAccount, type TestDeps } from '../helpers.js';
import { connectAs } from '../mcp-client.js';

const TOKEN = 'metrics-token-0123456789abcdef';
let deps: TestDeps;
let brandId: string;
const sent: Mail[] = [];
let failMail = false;

beforeAll(async () => {
  deps = await makeDeps({ env: { METRICS_TOKEN: TOKEN, ALERT_EMAIL_TO: 'ops@example.com' } });
  deps.clock.now = new Date('2026-12-09T02:00:00Z'); // 07:00 in Karachi
  deps.worker.mail = async (m) => {
    if (failMail) throw new Error('SMTP down');
    sent.push(m);
  };
  const admin = await connectAs(deps, claude);
  const b = await admin.call('upsert_brand', {
    slug: 'secret-client-brand',
    name: 'Secret Client',
    timezone: 'Asia/Karachi',
  });
  brandId = String((b.body.brand as Record<string, unknown>).brand_id);
  await seedAccount(deps, brandId, 'mock');
});

afterAll(async () => {
  await deps.close();
});

describe('health and readiness', () => {
  it('/health and /ready answer with their checks', async () => {
    const app = createApp(deps).app;
    const h = await request(app).get('/health');
    expect(h.status).toBe(200);
    const r = await request(app).get('/ready');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      ready: true,
      checks: { db: true, storage: true, migrations: true },
      pending_migrations: [],
    });
  });

  it('is not ready when storage fails or Redis does not answer', async () => {
    const broken = { ...deps, storage: { ...deps.storage, healthy: async () => false } };
    const r = await readiness(broken as typeof deps, async () => false);
    expect(r).toMatchObject({ ready: false, checks: { db: true, storage: false, redis: false } });
  });

  it('lists the migrations this build ships', () => {
    const m = shippedMigrations();
    expect(m[0]).toBe('001_init.sql');
    expect(m).toContain('009_ops.sql');
  });
});

describe('/metrics', () => {
  it('needs the bearer token, and is off without one', async () => {
    const app = createApp(deps).app;
    expect((await request(app).get('/metrics')).status).toBe(401);
    expect((await request(app).get('/metrics').set('Authorization', 'Bearer wrong')).status).toBe(
      401,
    );
    const off = createApp({ ...deps, cfg: { ...deps.cfg, METRICS_TOKEN: undefined } }).app;
    expect(
      (await request(off).get('/metrics').set('Authorization', `Bearer ${TOKEN}`)).status,
    ).toBe(404);
  });

  it('exposes counts in Prometheus format without client data', async () => {
    await deps.owner.query(
      `INSERT INTO posts (brand_id, status, caption, when_spec, scheduled_at, created_by)
       VALUES ($1, 'scheduled', 'Secret caption text', '{"type":"at"}', $2, 'test')`,
      [brandId, new Date(deps.clock.now.getTime() - 3_600_000)],
    );
    await deps.owner.query(
      `INSERT INTO post_targets (post_id, brand_id, account_id, platform, status, content, scheduled_at)
       SELECT p.id, p.brand_id, a.id, 'mock', 'scheduled', '{}', p.scheduled_at
         FROM posts p JOIN accounts a ON a.brand_id = p.brand_id WHERE p.brand_id = $1`,
      [brandId],
    );
    await beat(deps.worker);
    const app = createApp(deps).app;
    await request(app).get('/health');
    const r = await request(app).get('/metrics').set('Authorization', `Bearer ${TOKEN}`);
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toContain('text/plain; version=0.0.4');
    expect(r.text).toContain('gsm_up 1');
    expect(r.text).toContain('gsm_post_targets{status="scheduled"} 1');
    expect(r.text).toContain('gsm_post_targets_overdue 1');
    expect(r.text).toContain('gsm_accounts{status="active"} 1');
    expect(r.text).toMatch(/gsm_worker_heartbeat_age_seconds 0/);
    expect(r.text).toMatch(
      /gsm_http_requests_total\{group="health",method="GET",status="2xx"\} \d+/,
    );
    for (const secret of [
      'secret-client-brand',
      'Secret Client',
      'Secret caption',
      brandId,
      'tok-mock',
    ])
      expect(r.text).not.toContain(secret);
    // Every line is a comment or "name{labels} number".
    for (const line of r.text.trim().split('\n'))
      expect(line).toMatch(
        /^(# (HELP|TYPE) .+|[a-z_0-9]+(\{[a-z_]+="[^"]*"(,[a-z_]+="[^"]*")*\})? -?[\d.]+)$/,
      );
  });
});

describe('daily ops email', () => {
  it('waits for the hour, sends once a day, and retries after a failure', async () => {
    expect(await sendDailyOps(deps.worker)).toBe(false); // 07:00 local, before 08:00
    deps.clock.now = new Date('2026-12-09T03:10:00Z'); // 08:10 local
    failMail = true;
    expect(await sendDailyOps(deps.worker)).toBe(false);
    failMail = false;
    expect(await sendDailyOps(deps.worker)).toBe(true);
    expect(await sendDailyOps(deps.worker)).toBe(false);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toEqual(['ops@example.com']);
    expect(sent[0]!.subject).toMatch(/Daily ops 2026-12-09: \d+ items? need attention/);
    expect(sent[0]!.text).toContain('1 scheduled posts are more than 5 minutes late.');
    expect(sent[0]!.text).not.toContain('Secret');
    deps.clock.now = new Date('2026-12-10T03:10:00Z');
    expect(await sendDailyOps(deps.worker)).toBe(true);
    expect(sent).toHaveLength(2);
  });

  it('is off without SMTP or with OPS_EMAIL_HOUR=-1', async () => {
    expect(await sendDailyOps({ ...deps.worker, mail: undefined })).toBe(false);
    expect(
      await sendDailyOps({ ...deps.worker, cfg: { ...deps.worker.cfg, OPS_EMAIL_HOUR: -1 } }),
    ).toBe(false);
  });

  it('lists what needs attention, worst first', async () => {
    const s = await opsSnapshot(deps.worker);
    const all = attentionItems(
      {
        ...s,
        kill_switch: true,
        worker_heartbeat: null,
        failed_24h: 2,
        accounts: { needs_reconnect: 1 },
        tokens_expiring_7d: 1,
        approval_emails_failing: 1,
        replies_failed: 1,
        engagement_sync_errors: 1,
        studio_jobs: { failed: 1 },
      },
      deps.clock.now,
    );
    expect(all[0]).toContain('kill switch');
    expect(all[1]).toContain('never reported');
    expect(all).toHaveLength(10);
    expect(
      attentionItems(
        { ...s, overdue: 0, worker_heartbeat: deps.clock.now.toISOString() },
        deps.clock.now,
      ),
    ).toEqual([]);
  });
});

describe('7-day warning for refresh tokens', () => {
  it('warns once when the refresh token runs out within 7 days', async () => {
    const id = await seedAccount(deps, brandId, 'linkedin', 'urn:li:person:rt');
    const H = 3_600_000;
    const now = deps.clock.now;
    await deps.owner.query(
      `UPDATE accounts SET refresh_ciphertext = token_ciphertext, token_expires_at = $2,
              refresh_expires_at = $3, last_checked_at = NULL WHERE id = $1`,
      [id, new Date(now.getTime() + 2 * H), new Date(now.getTime() + 5 * 24 * H)],
    );
    const alerts: string[] = [];
    await checkAccounts(deps.worker, async (s) => {
      alerts.push(s);
    });
    expect(alerts.filter((a) => a.startsWith('linkedin'))).toEqual([
      'linkedin connection expires in 5 days',
    ]);
    const snap = await opsSnapshot(deps.worker);
    expect(snap.tokens_expiring_7d).toBe(1);
  });
});
