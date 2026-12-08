/**
 * Data deletion on request (/legal/data-deletion promises it): forgetting one account and
 * erasing a whole brand, as an admin under RLS, plus the public legal pages themselves.
 */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/http/app.js';
import { loadConfig } from '../../src/config.js';
import { ToolError } from '../../src/lib/errors.js';
import { setPolicy, upsertBrand } from '../../src/services/brands.js';
import { eraseBrand, forgetAccount, type Admin } from '../../src/services/erasure.js';
import { importMedia, prepareMedia } from '../../src/services/media.js';
import { createPost } from '../../src/services/posts.js';
import { claude, human, jpeg, makeDeps, seedAccount, testEnv, type TestDeps } from '../helpers.js';

let deps: TestDeps;
const ADMIN: Admin = { id: 'admin-cli:test', email: 'approver@example.com', type: 'human' };
const MANAGER: Admin = { id: 'admin-cli:test', email: 'manager@example.com', type: 'human' };

async function brand(slug: string): Promise<string> {
  const r = await upsertBrand(deps, claude, { slug, name: slug, timezone: 'Asia/Karachi' });
  const id = (r.brand as { brand_id: string }).brand_id;
  await setPolicy(deps, human, id, { autonomy: 'full_auto', min_minutes_between_posts: 0 });
  return id;
}

async function rejects(p: Promise<unknown>, code: string) {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(ToolError);
  expect((e as ToolError).code).toBe(code);
}

beforeAll(async () => {
  deps = await makeDeps();
  deps.clock.now = new Date();
});
afterAll(async () => deps.close());

describe('forgetAccount', () => {
  it('deletes the tokens, disables the account and cancels what was waiting to go out', async () => {
    const id = await brand('forget-me');
    await seedAccount(deps, id, 'mock', 'page-42');
    const later = await createPost(deps, claude, {
      brand: 'forget-me',
      caption: 'Later',
      media_ids: [],
      targets: ['mock'],
      per_platform: {},
      when: { type: 'at', local: `${new Date().getUTCFullYear() + 1}-01-01T10:00` },
    });

    await rejects(forgetAccount(deps, MANAGER, 'mock', 'page-42', 'asked'), 'not_found');
    const r = await forgetAccount(deps, ADMIN, 'mock', 'page-42', 'Owner asked by email');
    expect(r).toEqual({ accounts: 1, cancelled_targets: 1 });

    const a = await deps.owner.query(
      "SELECT status, token_ciphertext, refresh_ciphertext FROM accounts WHERE remote_id = 'page-42'",
    );
    expect(a.rows[0]).toEqual({
      status: 'disabled',
      token_ciphertext: null,
      refresh_ciphertext: null,
    });
    const t = await deps.owner.query(
      'SELECT status, error_code FROM post_targets WHERE post_id = $1',
      [later.post_id],
    );
    expect(t.rows[0]).toEqual({ status: 'cancelled', error_code: 'account_deleted' });
    const log = await deps.owner.query(
      "SELECT actor, detail FROM audit_log WHERE action = 'account.forget'",
    );
    expect(log.rows[0].actor).toContain('approver@example.com');
    expect(log.rows[0].detail).toMatchObject({ reason: 'Owner asked by email' });

    await rejects(forgetAccount(deps, ADMIN, 'mock', 'no-such', 'x'), 'not_found');
  });
});

describe('forgetAccount for a Facebook Page', () => {
  it('also forgets the Instagram account connected through it (same Page token)', async () => {
    const id = await brand('forget-page');
    await seedAccount(deps, id, 'facebook', 'PAGE77');
    const ig = await seedAccount(deps, id, 'instagram', 'IG77');
    await deps.owner.query(`UPDATE accounts SET meta = '{"page_id":"PAGE77"}' WHERE id = $1`, [ig]);
    await seedAccount(deps, id, 'instagram', 'IG78'); // another account: untouched
    const r = await forgetAccount(deps, ADMIN, 'facebook', 'PAGE77', 'asked');
    expect(r.accounts).toBe(2);
    const rows = await deps.owner.query<{ remote_id: string; token_ciphertext: string | null }>(
      'SELECT remote_id, token_ciphertext FROM accounts WHERE brand_id = $1 ORDER BY remote_id',
      [id],
    );
    expect(rows.rows.map((x) => [x.remote_id, x.token_ciphertext === null])).toEqual([
      ['IG77', true],
      ['IG78', false],
      ['PAGE77', true],
    ]);
    const log = await deps.owner.query(
      "SELECT target FROM audit_log WHERE action = 'account.forget' AND brand_id = $1 ORDER BY target",
      [id],
    );
    expect(log.rows.map((x) => x.target)).toEqual(['facebook:PAGE77', 'instagram:IG77']);
  });
});

describe('eraseBrand', () => {
  it('needs the exact confirmation, an admin, and a brand that exists', async () => {
    const id = await brand('keep-me');
    await rejects(eraseBrand(deps, ADMIN, 'keep-me', 'ERASE', 'x'), 'confirm_required');
    await rejects(eraseBrand(deps, ADMIN, 'nobody', 'ERASE nobody', 'x'), 'not_found');
    // A brand manager who is not an agency admin can see the brand but cannot erase it.
    await deps.owner.query(
      "INSERT INTO users (email, created_by) VALUES ('manager@example.com', 'test') ON CONFLICT DO NOTHING",
    );
    await deps.owner.query(
      "INSERT INTO brand_members (brand_id, user_email, role, created_by) VALUES ($1, 'manager@example.com', 'manager', 'test')",
      [id],
    );
    await rejects(eraseBrand(deps, MANAGER, 'keep-me', 'ERASE keep-me', 'x'), 'forbidden');
    const still = await deps.owner.query('SELECT 1 FROM brands WHERE id = $1', [id]);
    expect(still.rowCount).toBe(1);
    const noAudit = await deps.owner.query(
      "SELECT 1 FROM audit_log WHERE action = 'brand.erase' AND target = 'keep-me'",
    );
    expect(noAudit.rowCount).toBe(0);
  });

  it('deletes the stored files first, then every row for the brand', async () => {
    const id = await brand('erase-me');
    await seedAccount(deps, id, 'mock', 'erase-1');
    const m = await importMedia(deps, claude, {
      brand: 'erase-me',
      source: { type: 'base64', data: (await jpeg()).toString('base64') },
    });
    const mediaId = (m.media as Array<{ media_id: string }>)[0]!.media_id;
    await prepareMedia(deps, claude, {
      brand: 'erase-me',
      media_id: mediaId,
      platforms: ['facebook'],
    });
    await createPost(deps, claude, {
      brand: 'erase-me',
      caption: 'Gone soon',
      media_ids: [mediaId],
      targets: ['mock'],
      per_platform: {},
      when: { type: 'draft' },
    });
    const keys = await deps.owner.query<{ k: string; pub: boolean }>(
      `SELECT storage_key AS k, false AS pub FROM media WHERE brand_id = $1
       UNION ALL SELECT storage_key, true FROM media_renditions WHERE brand_id = $1`,
      [id],
    );
    expect(keys.rows.length).toBeGreaterThanOrEqual(2);
    for (const r of keys.rows)
      expect((r.pub ? deps.storage.pub : deps.storage.priv).has(r.k)).toBe(true);

    const out = await eraseBrand(deps, ADMIN, 'erase-me', 'ERASE erase-me', 'Contract ended');
    expect(out).toEqual({ brand_id: id, objects_deleted: keys.rows.length });
    for (const r of keys.rows)
      expect((r.pub ? deps.storage.pub : deps.storage.priv).has(r.k)).toBe(false);
    for (const table of [
      'brands',
      'accounts',
      'posts',
      'post_targets',
      'media',
      'media_renditions',
    ]) {
      const col = table === 'brands' ? 'id' : 'brand_id';
      const left = await deps.owner.query(`SELECT 1 FROM ${table} WHERE ${col} = $1`, [id]);
      expect(left.rowCount, table).toBe(0);
    }
    const log = await deps.owner.query(
      "SELECT actor, detail FROM audit_log WHERE action = 'brand.erase' AND target = 'erase-me'",
    );
    expect(log.rows[0].detail).toMatchObject({ reason: 'Contract ended' });
  });
});

describe('legal pages', () => {
  it('serves privacy, terms and data deletion with the configured contact', async () => {
    const { app } = createApp(deps);
    for (const path of ['/legal/privacy', '/legal/terms', '/legal/data-deletion']) {
      const r = await request(app).get(path);
      expect(r.status, path).toBe(200);
      expect(r.text).toContain('Growistan Ventures');
      expect(r.text).toContain('growistan.com');
    }
    const withEmail = createApp({
      ...deps,
      cfg: loadConfig(testEnv({ LEGAL_CONTACT_EMAIL: 'privacy@growistan.example' })),
    }).app;
    const r = await request(withEmail).get('/legal/data-deletion');
    expect(r.text).toContain('mailto:privacy@growistan.example');
    expect(r.text).toContain('30 days');
  });
});
