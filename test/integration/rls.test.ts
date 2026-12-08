/**
 * Brand isolation, enforced by Postgres row-level security (migration 002).
 *
 * Brand A belongs to alice, brand B to bob; carol is a viewer of A. Every test runs as the
 * real runtime roles (gsm_app / gsm_worker), which are not superusers, cannot bypass RLS and
 * own no tables. The attacks come from three directions: raw SQL as if a query forgot its
 * brand filter, crafted MCP tool calls naming the other brand's ids, and token-authorised
 * web scopes.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Caller } from '../../src/context.js';
import { withScope } from '../../src/db/scope.js';
import { Publisher } from '../../src/worker/publisher.js';
import { claude, jpeg, makeDeps, seedAccount, type TestDeps } from '../helpers.js';
import { at, connectAs, type TestClient } from '../mcp-client.js';

const TENANT_TABLES = [
  'accounts',
  'connect_links',
  'media',
  'media_renditions',
  'approvals',
  'posts',
  'post_targets',
  'metrics_snapshots',
] as const;

const alice: Caller = {
  actor: { id: 'client-alice', type: 'claude', email: 'alice@a.example' },
  // Deliberately wrong at the application layer: the database must still refuse brand B.
  brandAccess: 'all',
};
const carol: Caller = {
  actor: { id: 'client-carol', type: 'claude', email: 'carol@a.example' },
  brandAccess: 'all',
};

let deps: TestDeps;
let admin: TestClient;
let asAlice: TestClient;
let asCarol: TestClient;
const ids: Record<'A' | 'B', { brand: string; media: string; post: string; link: string }> = {
  A: { brand: '', media: '', post: '', link: '' },
  B: { brand: '', media: '', post: '', link: '' },
};

/** Run raw SQL on the app pool as `user` (optionally narrowed), like a query that forgot its filter. */
function sqlAs<T extends Record<string, unknown>>(
  user: string,
  sql: string,
  params: unknown[] = [],
  scope: { brandId?: string; link?: string } = {},
): Promise<T[]> {
  return withScope({ user, ...scope }, async () => (await deps.db.query<T>(sql, params)).rows);
}

async function makeBrand(key: 'A' | 'B', slug: string): Promise<void> {
  const b = await admin.call('upsert_brand', { slug, name: slug, timezone: 'Asia/Karachi' });
  expect(b.error, b.text).toBe(false);
  ids[key].brand = String(at(b.body, 'brand', 'brand_id'));
  await seedAccount(deps, ids[key].brand, 'mock');
  const color = key === 'A' ? '#aa0000' : '#0000aa';
  const m = await admin.call('import_media', {
    brand: slug,
    source: { type: 'base64', data: (await jpeg(1080, 1080, color)).toString('base64') },
  });
  expect(m.error, m.text).toBe(false);
  ids[key].media = String(at(m.body, 'media', 0, 'media_id'));
  const prep = await admin.call('prepare_media', {
    brand: slug,
    media_id: ids[key].media,
    platforms: ['instagram'],
  });
  expect(prep.error, prep.text).toBe(false);
  const p = await admin.call('create_post', {
    brand: slug,
    caption: `Post for ${slug}`,
    media_ids: [ids[key].media],
    targets: ['mock'],
    when: { type: 'at', local: '2027-01-15T10:00' },
    idempotency_key: `rls-post-${slug}`,
  });
  expect(p.error, p.text).toBe(false);
  ids[key].post = String(at(p.body, 'post_id'));
  const link = await admin.call('get_connect_link', { brand: slug, platform: 'linkedin' });
  expect(link.error, link.text).toBe(false);
  // A loosening policy change creates an approval row in this brand.
  const pol = await admin.call('set_policy', { brand: slug, policy: { autonomy: 'full_auto' } });
  expect(pol.error, pol.text).toBe(false);
  const linkRow = await deps.owner.query<{ id: string }>(
    'SELECT id FROM connect_links WHERE brand_id = $1',
    [ids[key].brand],
  );
  ids[key].link = linkRow.rows[0]!.id;
  await deps.owner.query(
    `INSERT INTO metrics_snapshots (brand_id, window_label, metrics) VALUES ($1, '24h', '{"likes": 1}')`,
    [ids[key].brand],
  );
}

beforeAll(async () => {
  deps = await makeDeps();
  deps.clock.now = new Date('2026-12-07T09:00:00Z');
  admin = await connectAs(deps, claude);
  await makeBrand('A', 'brand-a');
  await makeBrand('B', 'brand-b');
  await deps.owner.query(
    `INSERT INTO users (email, created_by) VALUES ('alice@a.example', 'test'), ('bob@b.example', 'test'), ('carol@a.example', 'test');
     INSERT INTO brand_members (brand_id, user_email, role, created_by) VALUES
       ('${ids.A.brand}', 'alice@a.example', 'owner', 'test'),
       ('${ids.B.brand}', 'bob@b.example', 'owner', 'test'),
       ('${ids.A.brand}', 'carol@a.example', 'viewer', 'test')`,
  );
  asAlice = await connectAs(deps, alice);
  asCarol = await connectAs(deps, carol);
});

afterAll(async () => {
  await Promise.all([admin.close(), asAlice.close(), asCarol.close()]);
  await deps.close();
});

describe('catalog guarantees', () => {
  it('runtime roles are not superusers, cannot bypass RLS and own nothing', async () => {
    const roles = await deps.owner.query<{
      rolname: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolcreaterole: boolean;
      rolcreatedb: boolean;
    }>(
      `SELECT rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles
       WHERE rolname IN ('gsm_app', 'gsm_worker') ORDER BY rolname`,
    );
    expect(roles.rows).toEqual([
      {
        rolname: 'gsm_app',
        rolsuper: false,
        rolbypassrls: false,
        rolcreaterole: false,
        rolcreatedb: false,
      },
      {
        rolname: 'gsm_worker',
        rolsuper: false,
        rolbypassrls: false,
        rolcreaterole: false,
        rolcreatedb: false,
      },
    ]);
    const owned = await deps.owner.query(
      `SELECT c.relname FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
       WHERE r.rolname IN ('gsm_app', 'gsm_worker')`,
    );
    expect(owned.rows).toEqual([]);
    // The app really connects as gsm_app (not the owner).
    const who = await deps.db.query<{ u: string }>('SELECT session_user AS u');
    expect(who.rows[0]!.u).toBe('gsm_app');
    const w = await deps.worker.db.query<{ u: string }>('SELECT session_user AS u');
    expect(w.rows[0]!.u).toBe('gsm_worker');
  });

  it('every table with a brand_id column (and brands) has RLS on and policies for all commands', async () => {
    const r = await deps.owner.query<{ relname: string; rls: boolean; cmds: string[] }>(
      `SELECT c.relname, c.relrowsecurity AS rls,
              coalesce(array_agg(DISTINCT p.cmd) FILTER (WHERE p.cmd IS NOT NULL), '{}') AS cmds
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
         LEFT JOIN pg_policies p ON p.tablename = c.relname AND p.schemaname = 'public'
        WHERE c.relkind = 'r'
          AND (c.relname = 'brands' OR EXISTS (
                SELECT 1 FROM information_schema.columns col
                 WHERE col.table_schema = 'public' AND col.table_name = c.relname
                   AND col.column_name = 'brand_id'))
        GROUP BY c.relname, c.relrowsecurity ORDER BY c.relname`,
    );
    expect(r.rows.length).toBeGreaterThanOrEqual(TENANT_TABLES.length + 2);
    for (const row of r.rows) {
      expect(row.rls, `${row.relname} must have RLS enabled`).toBe(true);
      const needed =
        row.relname === 'audit_log'
          ? ['INSERT', 'SELECT']
          : ['DELETE', 'INSERT', 'SELECT', 'UPDATE'];
      expect([...row.cmds].sort(), `${row.relname} policies`).toEqual(needed);
    }
  });

  it('the app role cannot run worker entry points and the worker cannot resolve link tokens', async () => {
    const now = new Date();
    await expect(
      deps.db.query('SELECT * FROM worker_claim_due($1, $2, $3, $4)', ['x', now, 10, now]),
    ).rejects.toThrow(/permission denied/);
    await expect(deps.db.query('SELECT worker_cleanup($1)', [now])).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      deps.worker.db.query('SELECT * FROM link_resolve_connect($1)', ['x']),
    ).rejects.toThrow(/permission denied/);
    await expect(deps.db.query('SET ROLE gsm_worker')).rejects.toThrow(/permission denied/);
    await expect(deps.db.query('ALTER TABLE posts DISABLE ROW LEVEL SECURITY')).rejects.toThrow(
      /must be owner/,
    );
  });
});

describe('raw SQL as a member (a query that forgot its brand filter)', () => {
  it.each(TENANT_TABLES)('%s: alice sees only brand A rows', async (table) => {
    const rows = await sqlAs<{ brand_id: string }>(
      'alice@a.example',
      `SELECT brand_id FROM ${table}`,
    );
    expect(rows.length, `${table} should have rows for A`).toBeGreaterThan(0);
    expect(new Set(rows.map((r) => r.brand_id))).toEqual(new Set([ids.A.brand]));
    // The owner sees both brands, so the data really exists.
    const all = await deps.owner.query<{ n: number }>(
      `SELECT count(DISTINCT brand_id)::int AS n FROM ${table}`,
    );
    expect(all.rows[0]!.n).toBe(2);
  });

  it('brands and audit_log are filtered too', async () => {
    const brands = await sqlAs<{ id: string }>('alice@a.example', 'SELECT id FROM brands');
    expect(brands.map((b) => b.id)).toEqual([ids.A.brand]);
    const audit = await sqlAs<{ brand_id: string | null }>(
      'alice@a.example',
      'SELECT brand_id FROM audit_log',
    );
    expect(audit.length).toBeGreaterThan(0);
    expect(audit.every((a) => a.brand_id === ids.A.brand)).toBe(true);
  });

  it.each(TENANT_TABLES)('%s: alice cannot update or delete brand B rows', async (table) => {
    const upd = await withScope({ user: 'alice@a.example' }, () =>
      deps.db.query(`UPDATE ${table} SET brand_id = brand_id WHERE brand_id = $1`, [ids.B.brand]),
    );
    expect(upd.rowCount).toBe(0);
    const del = await withScope({ user: 'alice@a.example' }, () =>
      deps.db.query(`DELETE FROM ${table} WHERE brand_id = $1`, [ids.B.brand]),
    );
    expect(del.rowCount).toBe(0);
    const still = await deps.owner.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${table} WHERE brand_id = $1`,
      [ids.B.brand],
    );
    expect(still.rows[0]!.n).toBeGreaterThan(0);
  });

  it('alice cannot insert into brand B or move her rows to brand B', async () => {
    await expect(
      sqlAs(
        'alice@a.example',
        `INSERT INTO metrics_snapshots (brand_id, window_label, metrics) VALUES ($1, 'x', '{}')`,
        [ids.B.brand],
      ),
    ).rejects.toThrow(/row-level security/);
    await expect(
      sqlAs('alice@a.example', 'UPDATE posts SET brand_id = $1 WHERE brand_id = $2', [
        ids.B.brand,
        ids.A.brand,
      ]),
    ).rejects.toThrow(/row-level security/);
    await expect(
      sqlAs('alice@a.example', 'UPDATE brands SET name = $1 WHERE id = $2 RETURNING id', [
        'pwned',
        ids.B.brand,
      ]),
    ).resolves.toEqual([]);
    await expect(
      sqlAs(
        'alice@a.example',
        `INSERT INTO brands (slug, name, timezone, policy) VALUES ('evil', 'e', 'UTC', '{}')`,
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('audit rows cannot be forged for another brand', async () => {
    await expect(
      sqlAs(
        'alice@a.example',
        `INSERT INTO audit_log (brand_id, actor, actor_type, action, result) VALUES ($1, 'x', 'claude', 'x', 'ok')`,
        [ids.B.brand],
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('a viewer can read but not change', async () => {
    const rows = await sqlAs<{ id: string }>('carol@a.example', 'SELECT id FROM posts');
    expect(rows.length).toBeGreaterThan(0);
    const upd = await withScope({ user: 'carol@a.example' }, () =>
      deps.db.query("UPDATE posts SET caption = 'viewer edit' WHERE brand_id = $1", [ids.A.brand]),
    );
    expect(upd.rowCount).toBe(0);
    await expect(
      sqlAs(
        'carol@a.example',
        `INSERT INTO metrics_snapshots (brand_id, window_label, metrics) VALUES ($1, 'x', '{}')`,
        [ids.A.brand],
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('unknown users, disabled users and code outside any scope see nothing', async () => {
    for (const table of [...TENANT_TABLES, 'brands']) {
      expect(await sqlAs('mallory@evil.example', `SELECT 1 FROM ${table}`)).toEqual([]);
      expect((await deps.db.query(`SELECT 1 FROM ${table}`)).rows).toEqual([]);
    }
    await deps.owner.query("UPDATE users SET disabled_at = now() WHERE email = 'alice@a.example'");
    try {
      expect(await sqlAs('alice@a.example', 'SELECT 1 FROM posts')).toEqual([]);
    } finally {
      await deps.owner.query("UPDATE users SET disabled_at = NULL WHERE email = 'alice@a.example'");
    }
  });

  it('narrowing an admin to brand A hides brand B; narrowing to a brand you cannot see shows nothing', async () => {
    const narrowed = await sqlAs<{ brand_id: string }>(
      'approver@example.com',
      'SELECT DISTINCT brand_id FROM posts',
      [],
      { brandId: ids.A.brand },
    );
    expect(narrowed.map((r) => r.brand_id)).toEqual([ids.A.brand]);
    const forged = await sqlAs('alice@a.example', 'SELECT 1 FROM posts', [], {
      brandId: ids.B.brand,
    });
    expect(forged).toEqual([]);
  });

  it('settings values are parameters, not SQL: hostile principals and brand ids are inert', async () => {
    expect(await sqlAs("x' OR '1'='1", 'SELECT 1 FROM posts')).toEqual([]);
    expect(
      await sqlAs('alice@a.example', 'SELECT 1 FROM posts', [], { brandId: 'not-a-uuid' }),
    ).toEqual(await sqlAs('alice@a.example', 'SELECT 1 FROM posts'));
  });
});

describe('people and memberships', () => {
  it('alice sees herself and her team, not bob', async () => {
    const users = await sqlAs<{ email: string }>(
      'alice@a.example',
      'SELECT email FROM users ORDER BY email',
    );
    expect(users.map((u) => u.email)).toEqual(['alice@a.example', 'carol@a.example']);
  });

  it('alice cannot make herself admin or join brand B; she can add a member to brand A', async () => {
    const upd = await withScope({ user: 'alice@a.example' }, () =>
      deps.db.query("UPDATE users SET is_admin = true WHERE email = 'alice@a.example'"),
    );
    expect(upd.rowCount).toBe(0);
    await expect(
      sqlAs(
        'alice@a.example',
        "INSERT INTO brand_members (brand_id, user_email, role, created_by) VALUES ($1, 'alice@a.example', 'owner', 'x')",
        [ids.B.brand],
      ),
    ).rejects.toThrow(/row-level security/);
    await expect(
      sqlAs(
        'alice@a.example',
        "INSERT INTO users (email, is_admin, created_by) VALUES ('eve@a.example', true, 'x')",
      ),
    ).rejects.toThrow(/row-level security/);
    await sqlAs(
      'alice@a.example',
      "INSERT INTO users (email, created_by) VALUES ('dave@a.example', 'alice')",
    );
    await sqlAs(
      'alice@a.example',
      "INSERT INTO brand_members (brand_id, user_email, role, created_by) VALUES ($1, 'dave@a.example', 'viewer', 'alice')",
      [ids.A.brand],
    );
    expect(await sqlAs('dave@a.example', 'SELECT id FROM brands')).toEqual([{ id: ids.A.brand }]);
    // A viewer cannot add members.
    await expect(
      sqlAs(
        'carol@a.example',
        "INSERT INTO brand_members (brand_id, user_email, role, created_by) VALUES ($1, 'carol@a.example', 'owner', 'x')",
        [ids.A.brand],
      ),
    ).rejects.toThrow(/row-level security/);
  });
});

describe('crafted MCP tool calls naming brand B (as alice, whose app-layer access says "all")', () => {
  const notFound = (r: { body: Record<string, unknown>; text: string }) =>
    expect(String(r.body.error), r.text).toMatch(/not_found/);

  it('lists only brand A', async () => {
    const r = await asAlice.call('list_brands');
    const brands = at(r.body, 'brands') as Array<{ brand_id: string }>;
    expect(brands.map((b) => b.brand_id)).toEqual([ids.A.brand]);
  });

  it('cannot read, write or post into brand B by slug, id or injected text', async () => {
    notFound(await asAlice.call('get_brand', { brand: 'brand-b' }));
    notFound(await asAlice.call('get_brand', { brand: ids.B.brand }));
    notFound(await asAlice.call('get_brand', { brand: "brand-b' OR '1'='1" }));
    notFound(await asAlice.call('upsert_brand', { brand: 'brand-b', name: 'pwned' }));
    notFound(await asAlice.call('list_accounts', { brand: 'brand-b' }));
    notFound(await asAlice.call('get_connect_link', { brand: 'brand-b', platform: 'linkedin' }));
    notFound(await asAlice.call('list_media', { brand: 'brand-b' }));
    notFound(await asAlice.call('get_policy', { brand: 'brand-b' }));
    notFound(
      await asAlice.call('set_policy', {
        brand: 'brand-b',
        policy: { max_posts_per_day: { default: 1 } },
      }),
    );
    notFound(await asAlice.call('pause_brand', { brand: 'brand-b', reason: 'x' }));
    notFound(
      await asAlice.call('import_media', {
        brand: 'brand-b',
        source: { type: 'base64', data: (await jpeg(400, 400)).toString('base64') },
      }),
    );
    const b = await deps.owner.query<{ name: string; paused: boolean }>(
      'SELECT name, paused FROM brands WHERE id = $1',
      [ids.B.brand],
    );
    expect(b.rows[0]).toEqual({ name: 'brand-b', paused: false });
  });

  it("cannot touch brand B's posts by id", async () => {
    notFound(await asAlice.call('get_post', { post_id: ids.B.post }));
    notFound(await asAlice.call('update_post', { post_id: ids.B.post, caption: 'pwned' }));
    notFound(await asAlice.call('cancel_post', { post_id: ids.B.post, reason: 'x' }));
    const target = await deps.owner.query<{ id: string }>(
      'SELECT id FROM post_targets WHERE post_id = $1',
      [ids.B.post],
    );
    notFound(await asAlice.call('retry_post', { target_id: target.rows[0]!.id }));
    const listed = await asAlice.call('list_posts', {});
    expect(JSON.stringify(listed.body)).not.toContain(ids.B.post);
    const after = await deps.owner.query<{ caption: string; status: string }>(
      'SELECT caption, status FROM posts WHERE id = $1',
      [ids.B.post],
    );
    expect(after.rows[0]!.caption).toBe('Post for brand-b');
    expect(after.rows[0]!.status).not.toBe('cancelled');
  });

  it("cannot use brand B's media in a brand A post, or prepare it", async () => {
    const r = await asAlice.call('create_post', {
      brand: 'brand-a',
      caption: 'Stealing media',
      media_ids: [ids.B.media],
      targets: ['mock'],
      when: { type: 'draft' },
    });
    expect(r.error).toBe(true);
    expect(String(r.body.error)).toMatch(/media/);
    const p = await asAlice.call('prepare_media', {
      brand: 'brand-a',
      media_id: ids.B.media,
      platforms: ['instagram'],
    });
    expect(p.error).toBe(true);
  });

  it('activity log without a brand shows only brand A', async () => {
    const r = await asAlice.call('get_activity_log', { limit: 100 });
    expect(r.error, r.text).toBe(false);
    expect(r.text).not.toContain(ids.B.brand);
    expect(r.text).not.toContain('brand-b');
  });

  it('the brand-kit resource for brand B is not readable', async () => {
    await expect(asAlice.client.readResource({ uri: 'brand://brand-b/kit' })).rejects.toThrow(
      /not found/i,
    );
    const list = await asAlice.client.listResources();
    expect(JSON.stringify(list)).not.toContain('brand-b');
  });

  it('a viewer can read through tools but every write is refused', async () => {
    const g = await asCarol.call('get_post', { post_id: ids.A.post });
    expect(g.error, g.text).toBe(false);
    const u = await asCarol.call('update_post', { post_id: ids.A.post, caption: 'viewer edit' });
    expect(u.error).toBe(true);
    const caption = await deps.owner.query<{ caption: string }>(
      'SELECT caption FROM posts WHERE id = $1',
      [ids.A.post],
    );
    expect(caption.rows[0]!.caption).toBe('Post for brand-a');
  });
});

describe('worker and link scopes', () => {
  it('the worker sees one brand at a time and nothing without one', async () => {
    const none = await withScope(
      { user: 'system:worker' },
      async () => (await deps.worker.db.query('SELECT 1 FROM posts')).rows,
    );
    expect(none).toEqual([]);
    const a = await withScope(
      { user: 'system:worker', brandId: ids.A.brand },
      async () =>
        (await deps.worker.db.query<{ brand_id: string }>('SELECT DISTINCT brand_id FROM posts'))
          .rows,
    );
    expect(a.map((r) => r.brand_id)).toEqual([ids.A.brand]);
    // A worker session pretending to be a person gets nothing.
    const fake = await withScope(
      { user: 'approver@example.com' },
      async () => (await deps.worker.db.query('SELECT 1 FROM brands')).rows,
    );
    expect(fake).toEqual([]);
  });

  it('the worker publishes due posts across brands, each inside its own brand scope', async () => {
    await deps.owner.query(
      "UPDATE post_targets SET status = 'scheduled', next_attempt_at = now() - interval '1 minute', scheduled_at = now()",
    );
    deps.clock.now = new Date();
    await new Publisher(
      deps.worker,
      async () => undefined,
      async () => undefined,
    ).tick();
    const r = await deps.owner.query<{ brand_id: string; status: string }>(
      'SELECT brand_id, status FROM post_targets ORDER BY brand_id',
    );
    expect(r.rows.map((t) => [t.brand_id, t.status])).toEqual(
      [
        [ids.A.brand, 'published'],
        [ids.B.brand, 'published'],
      ].sort((x, y) => x[0]!.localeCompare(y[0]!)),
    );
  });

  it("a link scope sees exactly its link's brand; forged or mismatched links see nothing", async () => {
    const own = await sqlAs<{ brand_id: string }>(
      'system:link',
      'SELECT DISTINCT brand_id FROM accounts',
      [],
      { link: `connect:${ids.A.link}`, brandId: ids.A.brand },
    );
    expect(own.map((r) => r.brand_id)).toEqual([ids.A.brand]);
    const forged = await sqlAs('system:link', 'SELECT 1 FROM accounts', [], {
      link: 'connect:00000000-0000-4000-8000-000000000000',
    });
    expect(forged).toEqual([]);
    const mismatch = await sqlAs('system:link', 'SELECT 1 FROM accounts', [], {
      link: `connect:${ids.A.link}`,
      brandId: ids.B.brand,
    });
    expect(mismatch).toEqual([]);
    const garbage = await sqlAs('system:link', 'SELECT 1 FROM accounts', [], {
      link: "connect:'; DROP TABLE posts; --",
    });
    expect(garbage).toEqual([]);
  });
});
