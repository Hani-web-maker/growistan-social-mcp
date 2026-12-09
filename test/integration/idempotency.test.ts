/**
 * Issue #19: a tool's database writes and its idempotency record are one transaction.
 * Crashes at any point leave all or nothing, and retries run the action exactly once.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tx } from '../../src/db/pool.js';
import { IdempotencyConflict, withIdempotency } from '../../src/db/repo.js';
import { asAdmin, claude, makeDeps, type TestDeps } from '../helpers.js';
import { at, connectAs, type TestClient } from '../mcp-client.js';

let deps: TestDeps;
let mcp: TestClient;
let brandId: string;

const nameOf = async () =>
  (await deps.owner.query<{ name: string }>('SELECT name FROM brands WHERE id = $1', [brandId]))
    .rows[0]!.name;
const keyRow = async (key: string) =>
  (
    await deps.owner.query<{ response: unknown }>(
      'SELECT response FROM idempotency_keys WHERE key = $1',
      [key],
    )
  ).rows[0];

beforeAll(async () => {
  deps = await makeDeps();
  deps.clock.now = new Date();
  mcp = await connectAs(deps, claude);
  const b = await mcp.call('upsert_brand', {
    slug: 'idem-brand',
    name: 'Original',
    timezone: 'Asia/Karachi',
  });
  brandId = String(at(b.body, 'brand', 'brand_id'));
});

afterAll(async () => {
  await mcp.close();
  await deps.close();
});

describe('atomic idempotency', () => {
  it('a failure after the write rolls back the write and the key (writes via any connection)', async () => {
    await expect(
      asAdmin(() =>
        withIdempotency(deps.db, 'test', 'crash-key-1', 'h1', async () => {
          // Through the pool, not the client argument: still the same transaction.
          await deps.db.query('UPDATE brands SET name = $2 WHERE id = $1', [brandId, 'Changed']);
          throw new Error('crash after the write');
        }),
      ),
    ).rejects.toThrow('crash after the write');
    expect(await nameOf()).toBe('Original');
    expect(await keyRow('crash-key-1')).toBeUndefined();
  });

  it('a lost connection before COMMIT leaves nothing; the retry runs exactly once', async () => {
    let runs = 0;
    const attempt = (killFirst: boolean) =>
      asAdmin(() =>
        withIdempotency(deps.db, 'test', 'crash-key-2', 'h2', async () => {
          runs += 1;
          await deps.db.query('UPDATE brands SET name = $2 WHERE id = $1', [brandId, 'Once']);
          if (killFirst) {
            const pid = (await deps.db.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
              .rows[0]!.pid;
            await deps.owner.query('SELECT pg_terminate_backend($1)', [pid]);
          }
          return { ok: true };
        }),
      );
    await expect(attempt(true)).rejects.toThrow();
    expect(await nameOf()).toBe('Original');
    expect(await keyRow('crash-key-2')).toBeUndefined();
    const second = await attempt(false);
    expect(second).toEqual({ result: { ok: true }, replayed: false });
    const third = await attempt(false);
    expect(third).toEqual({ result: { ok: true }, replayed: true });
    expect(runs).toBe(2); // the crashed run and the successful one; the replay did not run
    expect(await nameOf()).toBe('Once');
  });

  it('nested tx() is a savepoint: an inner failure undoes only the inner part', async () => {
    await asAdmin(() =>
      withIdempotency(deps.db, 'test', 'nested-key', 'h3', async () => {
        await tx(deps.db, async (c) => {
          await c.query('UPDATE brands SET name = $2 WHERE id = $1', [brandId, 'Inner']);
        });
        await tx(deps.db, async (c) => {
          await c.query('UPDATE brands SET paused_reason = $2 WHERE id = $1', [brandId, 'x']);
          throw new Error('inner failure');
        }).catch(() => undefined);
        return {};
      }),
    );
    const r = await deps.owner.query<{ name: string; paused_reason: string | null }>(
      'SELECT name, paused_reason FROM brands WHERE id = $1',
      [brandId],
    );
    expect(r.rows[0]).toEqual({ name: 'Inner', paused_reason: null });
  });

  it('a different request under the same key is refused and changes nothing', async () => {
    await expect(
      asAdmin(() =>
        withIdempotency(deps.db, 'test', 'nested-key', 'other-hash', async () => {
          await deps.db.query('UPDATE brands SET name = $2 WHERE id = $1', [brandId, 'Nope']);
          return {};
        }),
      ),
    ).rejects.toBeInstanceOf(IdempotencyConflict);
    expect(await nameOf()).toBe('Inner');
  });
});

describe('through MCP tools', () => {
  it('parallel duplicates of a write tool run once and both get the same answer', async () => {
    const auditCount = async () =>
      (
        await deps.owner.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM audit_log WHERE action LIKE 'brand.pause%' AND brand_id = $1",
          [brandId],
        )
      ).rows[0]!.n;
    const before = await auditCount();
    const args = {
      brand: 'idem-brand',
      reason: 'storm warning',
      idempotency_key: 'pause-key-0001',
    };
    const [a, b] = await Promise.all([
      mcp.call('pause_brand', args),
      mcp.call('pause_brand', args),
    ]);
    expect(a.error, a.text).toBe(false);
    expect(b.error, b.text).toBe(false);
    expect([a.body.idempotent_replay, b.body.idempotent_replay].filter(Boolean)).toHaveLength(1);
    expect(await auditCount()).toBe(before + 1);
  });

  it('a tool that fails mid-way leaves no key, so the same key can be retried', async () => {
    const r = await mcp.call('set_policy', {
      brand: 'idem-brand',
      policy: { banned_words: ['ok'], autonomy: 'drafts_only' },
      idempotency_key: 'policy-key-0001',
    });
    expect(r.error, r.text).toBe(false);
    const missing = await mcp.call('pause_brand', {
      brand: 'no-such-brand',
      reason: 'x',
      idempotency_key: 'pause-key-0002',
    });
    expect(missing.error).toBe(true);
    expect(await keyRow('pause-key-0002')).toBeUndefined();
  });
});
