import { Redis } from 'ioredis';
import { buildRegistry } from './adapters/registry.js';
import { loadConfig, type Config } from './config.js';
import type { Deps } from './context.js';
import { createPool } from './db/pool.js';
import { Encryptor } from './lib/crypto.js';
import { createLogger } from './lib/logger.js';
import { MemoryStorage, S3Storage, type Storage } from './media/storage.js';
import { DUE_CHANNEL } from './worker/run.js';
import { createMailer } from './lib/mailer.js';
import { buildEngagement } from './engagement/registry.js';

export interface Runtime {
  deps: Deps;
  redis: Redis | null;
  close: () => Promise<void>;
}

export async function bootstrap(cfg: Config = loadConfig()): Promise<Runtime> {
  const log = createLogger(cfg.LOG_LEVEL);
  // Runtime roles (gsm_app / gsm_worker) cannot migrate; `migrate-cli` runs first as the owner.
  const db = createPool(cfg.DATABASE_URL);
  db.on('error', (err) => log.warn({ err: err.message }, 'idle database connection lost'));

  let storage: Storage;
  if (cfg.S3_ENDPOINT) storage = new S3Storage(cfg);
  else if (cfg.NODE_ENV === 'production') throw new Error('S3_ENDPOINT is required in production.');
  else {
    log.warn('S3_ENDPOINT not set: using in-memory media storage (development only).');
    storage = new MemoryStorage(cfg.MEDIA_PUBLIC_BASE_URL);
  }

  const redis = cfg.REDIS_URL
    ? new Redis(cfg.REDIS_URL, {
        maxRetriesPerRequest: 2,
        enableOfflineQueue: false,
        lazyConnect: false,
      })
    : null;
  redis?.on('error', (err) => log.warn({ err: err.message }, 'redis error'));

  const fetchFn: typeof fetch = (input, init) =>
    fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(60_000) });
  const mail = createMailer(cfg);
  const deps: Deps = {
    ...(mail ? { mail } : {}),
    cfg,
    db,
    enc: new Encryptor(cfg.ENCRYPTION_KEYS, cfg.ENCRYPTION_ACTIVE_KEY_ID),
    log,
    storage,
    fetchFn,
    adapters: buildRegistry(cfg, fetchFn),
    engagement: buildEngagement(cfg, fetchFn),
    now: () => new Date(),
    notifyDue: async () => {
      await db.query(`NOTIFY ${DUE_CHANNEL}`).catch(() => undefined);
    },
  };
  return {
    deps,
    redis,
    close: async () => {
      redis?.disconnect();
      await db.end();
    },
  };
}
