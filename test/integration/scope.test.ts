/**
 * The RLS scope plumbing (#24, 100% on RLS): narrowing rules, pinned transactions, the
 * callback form of connect() that pool.query uses, and a scope that cannot be applied
 * (the client is destroyed, never reused with a stale scope).
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  asActor,
  currentScope,
  inOneTransaction,
  narrowTo,
  principalOf,
  withScope,
} from '../../src/db/scope.js';
import { makeDeps, type TestDeps } from '../helpers.js';

let deps: TestDeps;
beforeAll(async () => {
  deps = await makeDeps();
});
afterAll(async () => deps.close());

const setting = async (name: string) =>
  (await deps.db.query<{ v: string }>('SELECT current_setting($1, true) AS v', [name])).rows[0]!.v;

describe('narrowTo', () => {
  it('needs a scope and a uuid, and never switches brands within one call', async () => {
    expect(() => narrowTo(randomUUID())).toThrow(/outside a database scope/);
    await withScope({ user: 'a@example.com' }, async () => {
      expect(() => narrowTo('not-a-uuid')).toThrow(/brand uuid/);
      const b = randomUUID();
      narrowTo(b);
      narrowTo(b); // same brand again is fine
      expect(() => narrowTo(randomUUID())).toThrow(/already scoped to another brand/);
      expect(await setting('app.brand_id')).toBe(b);
    });
  });
});

describe('principals', () => {
  it('uses the email when there is one, else the id, lower-cased', async () => {
    expect(principalOf({ id: 'Client-1', email: 'Approver@Example.com ' })).toBe(
      'approver@example.com',
    );
    expect(principalOf({ id: ' System:Worker ' })).toBe('system:worker');
    // asActor reuses an identical scope (keeping a narrowing) and replaces a different one.
    await withScope({ user: 'approver@example.com' }, async () => {
      const b = randomUUID();
      narrowTo(b);
      await asActor({ id: 'c', email: 'approver@example.com' }, async () => {
        expect(currentScope()?.brandId).toBe(b);
      });
      await asActor({ id: 'other@example.com' }, async () => {
        expect(currentScope()).toEqual({ user: 'other@example.com' });
      });
    });
  });
});

describe('inOneTransaction', () => {
  it('outside any scope runs with an empty principal (RLS sees no tenant rows)', async () => {
    const v = await inOneTransaction(deps.db, async (c) => {
      const r = await c.query<{ v: string }>("SELECT current_setting('app.user', true) AS v");
      return r.rows[0]!.v;
    });
    expect(v).toBe('');
  });

  it('nests on the same client, and pool.query inside it joins the transaction', async () => {
    await withScope({ user: 'approver@example.com' }, async () => {
      await expect(
        inOneTransaction(deps.db, async (outer) => {
          const pid = (await outer.query<{ p: number }>('SELECT pg_backend_pid() AS p')).rows[0]!.p;
          await inOneTransaction(deps.db, async (inner) => {
            const again = (await inner.query<{ p: number }>('SELECT pg_backend_pid() AS p'))
              .rows[0]!.p;
            expect(again).toBe(pid);
          });
          // pool.query borrows through the callback form of connect(): same client too.
          const viaPool = (await deps.db.query<{ p: number }>('SELECT pg_backend_pid() AS p'))
            .rows[0]!.p;
          expect(viaPool).toBe(pid);
          await deps.db.query('CREATE TEMP TABLE scope_probe (x int)');
          throw new Error('roll back');
        }),
      ).rejects.toThrow('roll back');
      // Rolled back: the temp table never existed outside the transaction.
      await expect(deps.db.query('SELECT * FROM scope_probe')).rejects.toThrow(/does not exist/);
    });
  });

  it('a scope that cannot be applied fails the query and destroys the client', async () => {
    // Postgres rejects NUL bytes in text, so applying this principal fails.
    await withScope({ user: 'bad\u0000user' }, async () => {
      await expect(deps.db.query('SELECT 1')).rejects.toThrow();
      await expect(deps.db.connect()).rejects.toThrow();
    });
    // The pool is healthy afterwards and the next borrower gets a clean scope.
    await withScope({ user: 'approver@example.com' }, async () => {
      expect(await setting('app.user')).toBe('approver@example.com');
    });
    expect(await setting('app.user')).toBe('');
  });

  it('a pinned client whose scope cannot be re-applied fails the query (callback form)', async () => {
    await withScope({ user: 'approver@example.com' }, async () => {
      await expect(
        inOneTransaction(deps.db, async () => {
          const s = currentScope()!;
          s.user = 'bad\u0000user';
          await deps.db.query('SELECT 1');
        }),
      ).rejects.toThrow();
    });
  });

  it('the callback form of connect() hands back a release function in every outcome', async () => {
    type Cb = Parameters<typeof deps.db.connect>[0];
    const viaCallback = () =>
      new Promise<{ err: Error | undefined; ok: boolean }>((resolve) => {
        (deps.db.connect as (cb: NonNullable<Cb>) => void)((err, client, done) => {
          if (client) void client.query('SELECT 1');
          done();
          resolve({ err, ok: Boolean(client) });
        });
      });
    // Unpinned, good scope: a client, released through done().
    await withScope({ user: 'approver@example.com' }, async () => {
      expect(await viaCallback()).toEqual({ err: undefined, ok: true });
    });
    // Unpinned, scope cannot be applied: an error and a no-op done().
    await withScope({ user: 'bad\u0000user' }, async () => {
      const r = await viaCallback();
      expect(r.ok).toBe(false);
      expect(r.err).toBeInstanceOf(Error);
    });
    // Pinned: the transaction's client, and a done() that does not release it.
    await withScope({ user: 'approver@example.com' }, async () => {
      await inOneTransaction(deps.db, async (c) => {
        expect(await viaCallback()).toEqual({ err: undefined, ok: true });
        expect((await c.query<{ x: number }>('SELECT 1 AS x')).rows[0]!.x).toBe(1);
      });
    });
    // Pinned, scope cannot be re-applied: an error and a no-op done().
    await withScope({ user: 'approver@example.com' }, async () => {
      await expect(
        inOneTransaction(deps.db, async () => {
          currentScope()!.user = 'bad\u0000user';
          const r = await viaCallback();
          expect(r.ok).toBe(false);
          throw r.err;
        }),
      ).rejects.toBeInstanceOf(Error);
    });
  });

  it("a borrowed client's 'error' event does not crash the process", async () => {
    const c = await deps.db.connect();
    try {
      expect(() => c.emit('error', new Error('connection reset'))).not.toThrow();
    } finally {
      c.release(true);
    }
  });
});
