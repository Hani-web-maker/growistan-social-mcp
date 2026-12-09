import { randomBytes } from 'node:crypto';
import pg from 'pg';
import sharp from 'sharp';
import { AdapterRegistry } from '../src/adapters/registry.js';
import { MockAdapter } from '../src/adapters/mock.js';
import { loadConfig, type Config } from '../src/config.js';
import type { Caller, Deps, FetchFn } from '../src/context.js';
import { migrate } from '../src/db/migrate.js';
import { Encryptor } from '../src/lib/crypto.js';
import { createLogger } from '../src/lib/logger.js';
import { MemoryStorage } from '../src/media/storage.js';

export const TEST_KEY = randomBytes(32).toString('base64');

export function testEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    PUBLIC_BASE_URL: 'http://localhost:3999',
    MEDIA_PUBLIC_BASE_URL: 'https://media.test',
    DATABASE_URL:
      process.env.TEST_DATABASE_URL ?? 'postgres://postgres:test@localhost:5432/gsm_test',
    ENCRYPTION_KEYS: `k1:${TEST_KEY}`,
    ENCRYPTION_ACTIVE_KEY_ID: 'k1',
    SESSION_SECRET: 'x'.repeat(40),
    ALLOWED_GOOGLE_EMAILS: 'approver@example.com',
    GOOGLE_CLIENT_ID: 'google-client',
    GOOGLE_CLIENT_SECRET: 'google-secret',
    META_APP_ID: 'meta-app',
    META_APP_SECRET: 'meta-secret',
    LINKEDIN_CLIENT_ID: 'li-client',
    LINKEDIN_CLIENT_SECRET: 'li-secret',
    ENABLE_MOCK_PLATFORM: 'true',
    ...extra,
  };
}

/** A fresh, empty database schema for one test file. */
export async function freshDb(cfg: Config): Promise<pg.Pool> {
  const admin = new pg.Pool({ connectionString: cfg.DATABASE_URL, max: 1 });
  await admin.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await admin.end();
  const db = new pg.Pool({ connectionString: cfg.DATABASE_URL, max: 10 });
  await migrate(db);
  return db;
}

export interface TestDeps extends Deps {
  storage: MemoryStorage;
  mock: MockAdapter;
  clock: { now: Date };
}

export async function makeDeps(
  opts: { env?: Record<string, string>; fetchFn?: FetchFn; registry?: AdapterRegistry } = {},
): Promise<TestDeps> {
  const cfg = loadConfig(testEnv(opts.env));
  const db = await freshDb(cfg);
  const clock = { now: new Date('2026-12-07T09:00:00Z') };
  const mock = new MockAdapter(cfg.PUBLIC_BASE_URL);
  const registry = opts.registry ?? new AdapterRegistry();
  if (!opts.registry) registry.register(mock);
  return {
    cfg,
    db,
    enc: new Encryptor(cfg.ENCRYPTION_KEYS, cfg.ENCRYPTION_ACTIVE_KEY_ID),
    log: createLogger('silent'),
    storage: new MemoryStorage(),
    fetchFn:
      opts.fetchFn ??
      (async () => {
        throw new Error('Unexpected network call in test');
      }),
    adapters: registry,
    now: () => clock.now,
    mock,
    clock,
  };
}

export const claude: Caller = {
  actor: {
    id: 'claude-client-1',
    type: 'claude',
    email: 'approver@example.com',
    requestId: 'req-1',
  },
  brandAccess: 'all',
};

export const human: Caller = {
  actor: { id: 'approver@example.com', type: 'human', email: 'approver@example.com' },
  brandAccess: 'all',
};

export async function jpeg(width = 1200, height = 900, color = '#3366cc'): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: color } })
    .jpeg()
    .toBuffer();
}

export async function png(width: number, height: number): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 4, background: { r: 10, g: 200, b: 30, alpha: 0.5 } },
  })
    .png()
    .toBuffer();
}

/** Insert an account directly (as if connected), with an encrypted token. */
export async function seedAccount(
  deps: Deps,
  brandId: string,
  platform: string,
  remoteId = `${platform}-1`,
): Promise<string> {
  const { upsertAccount } = await import('../src/services/accounts.js');
  const { tx } = await import('../src/db/pool.js');
  const row = await tx(deps.db, (c) =>
    upsertAccount(c, deps, {
      brandId,
      platform,
      remoteId,
      displayName: `${platform} account`,
      token: `tok-${platform}`,
    }),
  );
  return row.id;
}
