/**
 * #40 team access on real Postgres through the MCP client: owners manage the team, managers
 * work on content, viewers only read, nobody sees another brand, approvals need the right
 * role on the approval page, removal takes effect at once, and every change is audited with
 * the person behind it.
 */
import request from 'supertest';
import type { Express } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { callerFor, personAllowed, requireRole } from '../../src/auth/people.js';
import { withScope } from '../../src/db/scope.js';
import type { Caller } from '../../src/context.js';
import { createApp } from '../../src/http/app.js';
import { sha256Hex } from '../../src/lib/crypto.js';
import { claude, makeDeps, seedAccount, type TestDeps } from '../helpers.js';
import { connectAs, type TestClient } from '../mcp-client.js';

let deps: TestDeps;
let app: Express;
let admin: TestClient;
let brandId: string;
const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!;

const OWNER = 'owner@client.example';
const MANAGER = 'manager@client.example';
const VIEWER = 'viewer@client.example';
const OUTSIDER = 'other-owner@client.example';

async function as(email: string): Promise<{ client: TestClient; caller: Caller }> {
  const caller = await callerFor(deps, {
    id: `claude-${email}`,
    type: 'claude',
    email,
    requestId: 'r',
  });
  return { client: await connectAs(deps, caller), caller };
}

async function session(email: string): Promise<string> {
  const id = `sess-${email}`;
  await deps.owner.query(
    'INSERT INTO web_sessions (id_hash, email, expires_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
    [sha256Hex(id), email, new Date(Date.now() + 3_600_000)],
  );
  return `gsm_sess=${id}`;
}

beforeAll(async () => {
  deps = await makeDeps();
  deps.clock.now = new Date();
  app = createApp(deps).app;
  admin = await connectAs(deps, claude);
  const b = await admin.call('upsert_brand', {
    slug: 'team-brand',
    name: 'Team Brand',
    timezone: 'Asia/Karachi',
  });
  brandId = String((b.body.brand as Record<string, unknown>).brand_id);
  await admin.call('upsert_brand', {
    slug: 'other-brand',
    name: 'Other',
    timezone: 'Europe/London',
  });
  await seedAccount(deps, brandId, 'mock');
  const r = await admin.call('set_team_member', {
    brand: 'team-brand',
    email: OWNER,
    role: 'owner',
  });
  expect(r.error, r.text).toBe(false);
  await admin.call('set_team_member', { brand: 'other-brand', email: OUTSIDER, role: 'owner' });
});

afterAll(async () => {
  await deps.close();
});

describe('who may sign in', () => {
  it('admits admins and active members only', async () => {
    expect(await personAllowed(deps, 'approver@example.com')).toBe(true);
    expect(await personAllowed(deps, 'APPROVER@example.com')).toBe(true);
    expect(await personAllowed(deps, OWNER)).toBe(true);
    expect(await personAllowed(deps, 'stranger@example.com')).toBe(false);
    expect(await personAllowed(deps, '')).toBe(false);
  });

  it('a member sees only their brands; an admin sees all', async () => {
    const { client, caller } = await as(OWNER);
    expect(caller.brandAccess).toEqual([brandId]);
    const list = await client.call('list_brands');
    expect((list.body.brands as Array<{ slug: string }>).map((b) => b.slug)).toEqual([
      'team-brand',
    ]);
    const other = await client.call('get_brand', { brand: 'other-brand' });
    expect(other.body.error).toBe('brand_not_found');
    expect((await callerFor(deps, claude.actor)).brandAccess).toBe('all');
  });

  it('someone with no brand gets no access, and a role check names the brand as closed', async () => {
    const stranger = { id: 'c', type: 'claude' as const, email: 'stranger@example.com' };
    expect((await callerFor(deps, stranger)).brandAccess).toEqual([]);
    const e = await withScope({ user: 'stranger@example.com' }, () =>
      requireRole(deps, brandId, 'viewer'),
    ).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: 'forbidden', message: 'You cannot access this brand.' });
  });
});

describe('owners manage the team', () => {
  it('adds a manager and a viewer, lists them, and audits it with the person behind it', async () => {
    const { client } = await as(OWNER);
    for (const [email, role] of [
      [MANAGER, 'manager'],
      [VIEWER, 'viewer'],
    ] as const) {
      const r = await client.call('set_team_member', { brand: 'team-brand', email, role });
      expect(r.error, r.text).toBe(false);
    }
    const dry = await client.call('set_team_member', {
      brand: 'team-brand',
      email: 'Later@Client.Example',
      role: 'viewer',
      dry_run: true,
    });
    expect(dry.body).toMatchObject({ dry_run: true, email: 'later@client.example', before: null });
    const team = await client.call('list_team', { brand: 'team-brand' });
    expect(
      (team.body.members as Array<{ email: string; role: string }>).map((m) => [m.email, m.role]),
    ).toEqual([
      [OWNER, 'owner'],
      [MANAGER, 'manager'],
      [VIEWER, 'viewer'],
    ]);
    const audit = await deps.owner.query(
      "SELECT actor, target FROM audit_log WHERE action = 'team.member_added' AND brand_id = $1 ORDER BY id",
      [brandId],
    );
    expect(audit.rows.map((r) => r.target)).toEqual([OWNER, MANAGER, VIEWER]);
    expect(audit.rows[1]!.actor).toContain(OWNER);
  });

  it('keeps at least one owner, and refuses admins as members', async () => {
    const { client } = await as(OWNER);
    const demote = await client.call('set_team_member', {
      brand: 'team-brand',
      email: OWNER,
      role: 'manager',
    });
    expect(demote.body.error).toBe('last_owner');
    const remove = await client.call('remove_team_member', {
      brand: 'team-brand',
      email: OWNER,
      reason: 'leaving',
    });
    expect(remove.body.error).toBe('last_owner');
    const adm = await client.call('set_team_member', {
      brand: 'team-brand',
      email: 'approver@example.com',
      role: 'viewer',
    });
    expect(adm.body.error).toBe('is_admin');
    const missing = await client.call('remove_team_member', {
      brand: 'team-brand',
      email: 'nobody@client.example',
      reason: 'typo',
    });
    expect(missing.body.error).toBe('member_not_found');
  });

  it('an owner cannot touch another brand, create brands or stop every brand', async () => {
    const { client } = await as(OWNER);
    const other = await client.call('set_team_member', {
      brand: 'other-brand',
      email: MANAGER,
      role: 'owner',
    });
    expect(other.body.error).toBe('brand_not_found');
    const create = await client.call('upsert_brand', {
      slug: 'mine',
      name: 'Mine',
      timezone: 'Asia/Karachi',
    });
    expect(create.body.error).toBe('forbidden');
    const kill = await client.call('engage_kill_switch', { reason: 'testing access' });
    expect(kill.body.error).toBe('forbidden');
    const paused = await client.call('pause_brand', { brand: 'team-brand', reason: 'owner check' });
    expect(paused.error, paused.text).toBe(false);
    await admin.call('resume_brand', { brand: 'team-brand' });
  });
});

describe('managers and viewers', () => {
  let approvalUrl: string;
  let postId: string;

  it('a manager creates posts but cannot manage the team', async () => {
    const { client } = await as(MANAGER);
    const p = await client.call('create_post', {
      brand: 'team-brand',
      caption: 'New kitchen finished in DHA this week.',
      targets: ['mock'],
      when: { type: 'at', local: '2027-03-01T10:00' },
    });
    expect(p.error, p.text).toBe(false);
    expect(p.body.status).toBe('pending_approval');
    approvalUrl = String(p.body.approval_url);
    postId = String(p.body.post_id);
    const team = await client.call('set_team_member', {
      brand: 'team-brand',
      email: VIEWER,
      role: 'manager',
    });
    expect(team.body).toMatchObject({
      error: 'forbidden',
      message: expect.stringContaining('owner role'),
    });
  });

  it('a viewer reads but every change is refused with the reason', async () => {
    const { client } = await as(VIEWER);
    expect((await client.call('list_posts', { brand: 'team-brand' })).error).toBe(false);
    expect((await client.call('list_team', { brand: 'team-brand' })).error).toBe(false);
    expect((await client.call('get_post', { post_id: postId })).error).toBe(false);
    const create = await client.call('create_post', {
      brand: 'team-brand',
      caption: 'Viewer post',
      targets: ['mock'],
      when: { type: 'now' },
    });
    expect(create.body).toMatchObject({
      error: 'forbidden',
      message: expect.stringContaining('you are a viewer'),
    });
    for (const [name, args] of [
      ['cancel_post', { post_id: postId }],
      ['update_post', { post_id: postId, caption: 'changed' }],
      ['set_policy', { brand: 'team-brand', policy: { min_minutes_between_posts: 120 } }],
      ['pause_brand', { brand: 'team-brand', reason: 'viewer try' }],
      [
        'import_media',
        { brand: 'team-brand', source: { type: 'url', url: 'https://example.com/a.jpg' } },
      ],
    ] as const) {
      const r = await client.call(name, args);
      expect(r.body.error, `${name}: ${r.text}`).toBe('forbidden');
    }
    const rows = await deps.owner.query('SELECT status FROM posts WHERE id = $1', [postId]);
    expect(rows.rows[0]!.status).toBe('pending_approval');
  });

  it('no write tool changes anything for a viewer', async () => {
    const { client } = await as(VIEWER);
    const { tools } = await client.client.listTools();
    const writes = tools.filter((t) => !t.annotations?.readOnlyHint).map((t) => t.name);
    expect(writes.length).toBeGreaterThan(20);
    const before = await deps.owner.query('SELECT count(*)::int AS n FROM audit_log');
    for (const name of writes) {
      const r = await client.call(name, {
        brand: 'team-brand',
        post_id: postId,
        reason: 'viewer attempt',
        email: 'x@client.example',
        role: 'owner',
      });
      expect(r.error, `${name} must fail for a viewer: ${r.text}`).toBe(true);
    }
    const ok = await deps.owner.query(
      "SELECT action FROM audit_log WHERE actor LIKE $1 AND result = 'ok'",
      [`%${VIEWER}%`],
    );
    expect(ok.rows).toEqual([]);
    const after = await deps.owner.query('SELECT count(*)::int AS n FROM audit_log');
    expect(after.rows[0]!.n - before.rows[0]!.n).toBeLessThanOrEqual(writes.length);
  });

  it('the approval page lets owners and managers decide, not viewers or other brands', async () => {
    const path = new URL(approvalUrl).pathname;
    for (const email of [VIEWER, OUTSIDER]) {
      const r = await request(app)
        .get(path)
        .set('Cookie', await session(email));
      expect(r.status, email).toBe(403);
    }
    const viewerPost = await request(app)
      .post(path)
      .set('Cookie', await session(VIEWER))
      .type('form')
      .send({ csrf: 'x', decision: 'approve' });
    expect(viewerPost.status).toBe(403);
    const cookie = await session(MANAGER);
    const page = await request(app).get(path).set('Cookie', cookie);
    expect(page.status).toBe(200);
    const done = await request(app)
      .post(path)
      .set('Cookie', cookie)
      .type('form')
      .send({ csrf: csrfOf(page.text), decision: 'approve' });
    expect(done.status).toBe(200);
    const a = await deps.owner.query('SELECT decided_by FROM approvals WHERE subject_id = $1', [
      postId,
    ]);
    expect(String(a.rows[0]!.decided_by)).toContain(MANAGER);
  });

  it('a policy change needs an owner on the approval page', async () => {
    const { client } = await as(OWNER);
    const r = await client.call('set_policy', {
      brand: 'team-brand',
      policy: { autonomy: 'full_auto' },
    });
    expect(r.error, r.text).toBe(false);
    const path = new URL(String(r.body.approval_url)).pathname;
    expect(
      (
        await request(app)
          .get(path)
          .set('Cookie', await session(MANAGER))
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get(path)
          .set('Cookie', await session(OWNER))
      ).status,
    ).toBe(200);
  });
});

describe('removal', () => {
  it('takes effect on the next request and ends sign-in when no brand is left', async () => {
    const { client } = await as(OWNER);
    const r = await client.call('remove_team_member', {
      brand: 'team-brand',
      email: VIEWER,
      reason: 'left the company',
    });
    expect(r.error, r.text).toBe(false);
    expect(await personAllowed(deps, VIEWER)).toBe(false);
    const { client: gone, caller } = await as(VIEWER);
    expect(caller.brandAccess).toEqual([]);
    expect((await gone.call('list_posts', { brand: 'team-brand' })).body.error).toBe(
      'brand_not_found',
    );
    expect(
      (
        await request(app)
          .get('/approve/apv_' + 'x'.repeat(30))
          .set('Cookie', await session(VIEWER))
      ).status,
    ).toBe(404);
    const audit = await deps.owner.query(
      "SELECT detail FROM audit_log WHERE action = 'team.member_removed' AND target = $1",
      [VIEWER],
    );
    expect(audit.rows[0]!.detail).toEqual({ reason: 'left the company' });
  });

  it('a disabled account cannot sign in even with a role', async () => {
    await deps.owner.query('UPDATE users SET disabled_at = now() WHERE email = $1', [MANAGER]);
    expect(await personAllowed(deps, MANAGER)).toBe(false);
    const { caller } = await as(MANAGER);
    expect(caller.brandAccess).toEqual([]);
    await deps.owner.query('UPDATE users SET disabled_at = NULL WHERE email = $1', [MANAGER]);
  });
});
