import { randomBytes } from 'node:crypto';
import pg from 'pg';
import sharp from 'sharp';
import { AdapterRegistry } from '../src/adapters/registry.js';
import { MockAdapter } from '../src/adapters/mock.js';
import { loadConfig, type Config } from '../src/config.js';
import type { Caller, Deps, FetchFn } from '../src/context.js';
import { migrate, provisionRoles } from '../src/db/migrate.js';
import { createPool } from '../src/db/pool.js';
import { withScope } from '../src/db/scope.js';
import { Encryptor } from '../src/lib/crypto.js';
import { createLogger } from '../src/lib/logger.js';
import { MemoryStorage } from '../src/media/storage.js';
import { buildEngagement } from '../src/engagement/registry.js';
import { MockEngagement } from '../src/engagement/mock.js';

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
    IP_RATE_LIMIT_PER_MINUTE: '100000',
    IP_AUTH_RATE_LIMIT_PER_MINUTE: '100000',
    ...extra,
  };
}

const RUNTIME_PASSWORD = 'test-runtime-role-password';

/** Connection URL for one of the runtime roles on the test database. */
export function roleUrl(ownerUrl: string, role: 'gsm_app' | 'gsm_worker'): string {
  const u = new URL(ownerUrl);
  u.username = role;
  u.password = RUNTIME_PASSWORD;
  return u.toString();
}

/**
 * A fresh, empty schema for one test file, migrated by the owner. Returns three pools:
 * `app` (gsm_app, RLS enforced, what the server uses), `worker` (gsm_worker) and `owner`
 * (bypasses RLS; for test setup/inspection only, never handed to code under test).
 */
export async function freshDb(
  cfg: Config,
): Promise<{ app: pg.Pool; worker: pg.Pool; owner: pg.Pool }> {
  const owner = new pg.Pool({ connectionString: cfg.DATABASE_URL, max: 3 });
  await owner.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(owner);
  const appUrl = roleUrl(cfg.DATABASE_URL, 'gsm_app');
  const workerUrl = roleUrl(cfg.DATABASE_URL, 'gsm_worker');
  await provisionRoles(owner, { appUrl, workerUrl, admins: cfg.ALLOWED_GOOGLE_EMAILS });
  return {
    app: createPool(appUrl),
    worker: createPool(workerUrl),
    owner,
  };
}

export interface TestDeps extends Deps {
  /** The same dependencies as the worker process sees them (gsm_worker role). */
  worker: Deps;
  /** Owner pool: bypasses RLS. Only for arranging and inspecting test data. */
  owner: pg.Pool;
  /** Close all pools. */
  close: () => Promise<void>;
  storage: MemoryStorage;
  mock: MockAdapter;
  /** In-memory comments and reviews for the mock platform. */
  mockEngagement: MockEngagement;
  clock: { now: Date };
}

export async function makeDeps(
  opts: { env?: Record<string, string>; fetchFn?: FetchFn; registry?: AdapterRegistry } = {},
): Promise<TestDeps> {
  const cfg = loadConfig(testEnv(opts.env));
  const pools = await freshDb(cfg);
  const clock = { now: new Date('2026-12-07T09:00:00Z') };
  const mock = new MockAdapter(cfg.PUBLIC_BASE_URL);
  const registry = opts.registry ?? new AdapterRegistry();
  if (!opts.registry) registry.register(mock);
  const fetchFn: FetchFn =
    opts.fetchFn ??
    (async () => {
      throw new Error('Unexpected network call in test');
    });
  const engagement = buildEngagement(cfg, fetchFn);
  const mockEngagement = new MockEngagement();
  engagement.set('mock', mockEngagement);
  const base: Deps = {
    engagement,
    cfg,
    db: pools.app,
    enc: new Encryptor(cfg.ENCRYPTION_KEYS, cfg.ENCRYPTION_ACTIVE_KEY_ID),
    log: createLogger(process.env.TEST_LOG ?? 'silent'),
    storage: new MemoryStorage(),
    fetchFn,
    adapters: registry,
    now: () => clock.now,
  };
  return {
    ...base,
    storage: base.storage as MemoryStorage,
    worker: { ...base, db: pools.worker },
    owner: pools.owner,
    close: async () => {
      await Promise.all([pools.app.end(), pools.worker.end(), pools.owner.end()]);
    },
    mock,
    mockEngagement,
    clock,
  };
}

/** Run test setup code as an agency admin (the test callers' email), under RLS. */
export function asAdmin<T>(fn: () => Promise<T>): Promise<T> {
  return withScope({ user: 'approver@example.com' }, fn);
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
  const row = await asAdmin(() =>
    tx(deps.db, (c) =>
      upsertAccount(c, deps, {
        brandId,
        platform,
        remoteId,
        displayName: `${platform} account`,
        token: `tok-${platform}`,
      }),
    ),
  );
  return row.id;
}
