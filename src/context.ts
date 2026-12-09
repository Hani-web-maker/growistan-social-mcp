import type { Config } from './config.js';
import type { Db } from './db/pool.js';
import type { Actor } from './domain.js';
import type { Encryptor } from './lib/crypto.js';
import type { Logger } from './lib/logger.js';
import type { Mailer } from './lib/mailer.js';
import type { Storage } from './media/storage.js';
import type { AdapterRegistry } from './adapters/registry.js';
import type { EngagementRegistry } from './engagement/registry.js';

export type FetchFn = typeof fetch;

/** Process-wide dependencies. Everything outbound goes through `fetchFn` (tests use fixtures). */
export interface Deps {
  cfg: Config;
  db: Db;
  enc: Encryptor;
  log: Logger;
  storage: Storage;
  fetchFn: FetchFn;
  adapters: AdapterRegistry;
  /** Comment and review clients per platform (#35). */
  engagement: EngagementRegistry;
  now: () => Date;
  /** Wakes the worker when something becomes due now (pg NOTIFY). */
  notifyDue?: () => Promise<void>;
  /** Email to people (approval links); undefined when SMTP is not configured. */
  mail?: Mailer;
}

/** Who is calling, and which brands they may touch. */
export interface Caller {
  actor: Actor;
  /** Admins: 'all'. Team members: the brands they belong to (RLS enforces it as well). */
  brandAccess: 'all' | string[];
  /** Role the current tool needs on the brand it acts on (set per tool call). */
  need?: 'viewer' | 'manager' | 'owner';
}
