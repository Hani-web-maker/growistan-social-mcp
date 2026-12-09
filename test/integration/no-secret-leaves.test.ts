/**
 * Security gate "no secret leaves the server": a platform that echoes our app secret or an
 * account token back in an error must not get either value out through a web page, a tool
 * result, a stored error or a log line. Every path below goes through the real code.
 */
import { Writable } from 'node:stream';
import request from 'supertest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AdapterError,
  type AdapterCapabilities,
  type MetricsSnapshot,
  type PlatformAdapter,
  type PublishRequest,
  type PublishResult,
} from '../../src/adapters/types.js';
import { AdapterRegistry } from '../../src/adapters/registry.js';
import { tx } from '../../src/db/pool.js';
import { createApp } from '../../src/http/app.js';
import { createLogger } from '../../src/lib/logger.js';
import { buildMcpServer } from '../../src/mcp/server.js';
import { createConnectLink, upsertAccount } from '../../src/services/accounts.js';
import { setPolicy, upsertBrand } from '../../src/services/brands.js';
import { createPost } from '../../src/services/posts.js';
import { Publisher } from '../../src/worker/publisher.js';
import { asAdmin, claude, human, makeDeps, type TestDeps } from '../helpers.js';

const APP_SECRET = 'meta-app-secret-never-leaves-0123';
const PAGE_TOKEN = 'EAAG-page-token-never-leaves-4567';
const SHORT_USER = 'short-lived-user-token-89ab';

/** Echoes the token it was given, the way a careless platform error might. */
class EchoAdapter implements PlatformAdapter {
  readonly platform = 'mock';
  readonly capabilities: AdapterCapabilities = {
    delete: { supported: true },
    metrics: { supported: true },
  };
  async publish(req: PublishRequest): Promise<PublishResult> {
    throw new AdapterError(
      'invalid',
      `Rejected request with access_token=${req.account.token} (token ${req.account.token})`,
      'Fix it.',
    );
  }
  async reconcile() {
    return { state: 'not_published' as const };
  }
  async delete() {}
  async getMetrics(): Promise<MetricsSnapshot> {
    return { raw: {} };
  }
}

const logged: string[] = [];
let deps: TestDeps;
let client: Client;

beforeAll(async () => {
  deps = await makeDeps({
    env: { META_APP_SECRET: APP_SECRET },
    registry: new AdapterRegistry().register(new EchoAdapter()),
    fetchFn: async (input) => {
      const url = new URL(String(input));
      if (url.searchParams.get('grant_type') === 'fb_exchange_token') {
        // A hostile or buggy response that quotes the whole request back.
        return new Response(
          JSON.stringify({ error: { message: `Bad request: ${url.toString()}`, code: 100 } }),
          { status: 400 },
        );
      }
      return new Response(JSON.stringify({ access_token: SHORT_USER }));
    },
  });
  deps.clock.now = new Date();
  const sink = new Writable({
    write(chunk: Buffer, _e, cb) {
      logged.push(chunk.toString());
      cb();
    },
  });
  deps.log = createLogger('debug', sink);
  deps.worker.log = deps.log;
  const server = buildMcpServer(deps, claude);
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'leak-test', version: '1.0.0' });
  await Promise.all([server.connect(a), client.connect(b)]);
});
afterAll(async () => {
  await client.close();
  await deps.close();
});

function assertClean(text: string) {
  for (const s of [APP_SECRET, PAGE_TOKEN, SHORT_USER]) expect(text).not.toContain(s);
}

describe('no secret leaves the server', () => {
  it('a failed Meta token exchange that echoes the request shows neither secret', async () => {
    const { app } = createApp(deps);
    await upsertBrand(deps, claude, { slug: 'leaky', name: 'Leaky', timezone: 'Asia/Karachi' });
    const link = new URL(String((await createConnectLink(deps, claude, 'leaky', 'facebook')).url));
    const dialog = await request(app).get(link.pathname + link.search);
    const state = new URL(dialog.headers.location!).searchParams.get('state')!;
    const cb = await request(app).get(`/connect/meta/callback?state=${state}&code=c1`);
    expect(cb.status).toBeGreaterThanOrEqual(400);
    expect(cb.text).toContain('Bad request');
    expect(cb.text).toContain('[redacted]');
    assertClean(cb.text);
    assertClean(logged.join(''));
  });

  it('a publish error quoting the account token is clean in the database, the tool and the logs', async () => {
    const r = await upsertBrand(deps, claude, {
      slug: 'echo',
      name: 'Echo',
      timezone: 'Asia/Karachi',
    });
    const brandId = (r.brand as { brand_id: string }).brand_id;
    await setPolicy(deps, human, brandId, { autonomy: 'full_auto', min_minutes_between_posts: 0 });
    await asAdmin(() =>
      tx(deps.db, (c) =>
        upsertAccount(c, deps, {
          brandId,
          platform: 'mock',
          remoteId: 'echo-1',
          displayName: 'Echo account',
          token: PAGE_TOKEN,
        }),
      ),
    );
    const p = await createPost(deps, claude, {
      brand: 'echo',
      caption: 'Hello',
      media_ids: [],
      targets: ['mock'],
      per_platform: {},
      when: { type: 'now' },
    });
    await new Publisher(deps.worker, async () => undefined).tick();

    const stored = await deps.owner.query<{ error_message: string }>(
      'SELECT error_message FROM post_targets WHERE post_id = $1',
      [p.post_id],
    );
    expect(stored.rows[0]!.error_message).toContain('[redacted]');
    assertClean(JSON.stringify(stored.rows));

    const res = (await client.callTool({
      name: 'get_post',
      arguments: { post_id: p.post_id },
    })) as { content: Array<{ text: string }> };
    expect(res.content[0]!.text).toContain('access_token=[redacted]');
    assertClean(res.content[0]!.text);

    const audit = await deps.owner.query('SELECT * FROM audit_log');
    assertClean(JSON.stringify(audit.rows));
    assertClean(logged.join(''));
  });
});
