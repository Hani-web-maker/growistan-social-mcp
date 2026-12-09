/**
 * The publishing load scenario (#44): many brands, every platform, all posts due in the
 * same minute, several worker processes racing for the same queue, and the faults a real
 * day brings (slow APIs, transient errors, a response lost after the post went out, and a
 * worker that dies holding claims).
 *
 * Platforms are fakes that keep their own record of every post they accepted, so the run can
 * check from the platform's side that nothing went out twice and nothing was dropped.
 * Everything else is the production code: the Postgres queue, the claim and lease functions,
 * RLS, the Publisher state machine and its reconcile path.
 */
import { createHash, randomUUID } from 'node:crypto';
import { AdapterRegistry } from '../../src/adapters/registry.js';
import {
  AdapterError,
  type AdapterCapabilities,
  type MetricsSnapshot,
  type PlatformAdapter,
  type PublishRequest,
  type PublishResult,
  type ReconcileResult,
} from '../../src/adapters/types.js';
import type { Deps } from '../../src/context.js';
import { createPool } from '../../src/db/pool.js';
import { setPolicy, upsertBrand } from '../../src/services/brands.js';
import { Publisher } from '../../src/worker/publisher.js';
import { claude, human, makeDeps, roleUrl, seedAccount, type TestDeps } from '../helpers.js';

/** The eight platforms a brand can hold at once (X stays off by default; Threads is Meta's). */
export const PLATFORMS = [
  'facebook',
  'instagram',
  'linkedin',
  'linkedin_org',
  'gbp',
  'youtube',
  'tiktok',
  'pinterest',
] as const;

/** Every approval flag set as if the platforms had all approved the app. */
export const LIVE_ENV: Record<string, string> = {
  META_APP_REVIEW: 'approved',
  LINKEDIN_CMA_ACCESS: 'approved',
  GBP_API_ACCESS: 'approved',
  YOUTUBE_API_AUDIT: 'approved',
  TIKTOK_AUDIT: 'approved',
  PINTEREST_ACCESS: 'approved',
  TIKTOK_CLIENT_KEY: 'tt-key',
  TIKTOK_CLIENT_SECRET: 'tt-secret',
  LINKEDIN_ORG_CLIENT_ID: 'lio-id',
  LINKEDIN_ORG_CLIENT_SECRET: 'lio-secret',
  PINTEREST_APP_ID: 'pin-id',
  PINTEREST_APP_SECRET: 'pin-secret',
};

/** Deterministic 0..1 from a string, so a run's faults are the same every time. */
function unit(s: string): number {
  return createHash('sha256').update(s).digest().readUInt32BE(0) / 0x1_0000_0000;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What every fake platform accepted, shared so the checks can see all of them at once. */
export class PlatformLedger {
  /** (account id, caption) -> remote ids accepted for it. More than one is a double post. */
  readonly posts = new Map<string, string[]>();
  readonly byNonce = new Map<string, string>();
  /** performance.now() of every accepted post. */
  readonly acceptedAt: number[] = [];
  calls = 0;
  transientFailures = 0;
  lostResponses = 0;
  reconciles = 0;

  accept(platform: string, accountId: string, caption: string, nonce: string): string {
    const id = `${platform}_${randomUUID().slice(0, 12)}`;
    const key = `${accountId}|${caption}`;
    this.posts.set(key, [...(this.posts.get(key) ?? []), id]);
    this.byNonce.set(nonce, id);
    this.acceptedAt.push(performance.now());
    return id;
  }
}

export interface Faults {
  /** Share of first attempts that fail with a retryable error before anything is sent. */
  transient: number;
  /** Share of first attempts whose post goes out but whose response is lost. */
  lostResponse: number;
  /** API latency range in ms. */
  latency: [number, number];
}

/**
 * A platform API under load. The publish call stores a nonce in the checkpoint before it
 * sends (as the real adapters store the upload id or the call time), so reconcile can ask
 * "did this go out?" the way the real adapters look up their own post.
 */
export class LoadAdapter implements PlatformAdapter {
  readonly capabilities: AdapterCapabilities = {
    delete: { supported: true },
    metrics: { supported: true },
  };
  private readonly failedOnce = new Set<string>();

  constructor(
    readonly platform: string,
    private readonly ledger: PlatformLedger,
    private readonly faults: Faults,
  ) {}

  async publish(req: PublishRequest): Promise<PublishResult> {
    const key = `${this.platform}|${req.account.id}|${req.content.caption}`;
    const [lo, hi] = this.faults.latency;
    await sleep(lo + Math.floor(unit(`lat|${key}|${this.ledger.calls}`) * (hi - lo)));
    this.ledger.calls += 1;
    const first = !this.failedOnce.has(key);
    if (first && unit(`transient|${key}`) < this.faults.transient) {
      this.failedOnce.add(key);
      this.ledger.transientFailures += 1;
      throw new AdapterError('retryable', `${this.platform}: 503 Service Unavailable`, 'Retry.');
    }
    const nonce = randomUUID();
    await req.saveCheckpoint({ publish_call_at: new Date().toISOString(), nonce });
    const id = this.ledger.accept(this.platform, req.account.id, req.content.caption, nonce);
    if (first && unit(`lost|${key}`) < this.faults.lostResponse) {
      this.failedOnce.add(key);
      this.ledger.lostResponses += 1;
      // The post is live but the answer never arrived (a dropped connection).
      throw new Error('socket hang up');
    }
    await req.saveCheckpoint({ post_id: id });
    return { remoteId: id };
  }

  async reconcile(req: PublishRequest): Promise<ReconcileResult> {
    this.ledger.reconciles += 1;
    if (typeof req.checkpoint.post_id === 'string')
      return { state: 'published', result: { remoteId: req.checkpoint.post_id } };
    const nonce = req.checkpoint.nonce;
    const id = typeof nonce === 'string' ? this.ledger.byNonce.get(nonce) : undefined;
    return id ? { state: 'published', result: { remoteId: id } } : { state: 'not_published' };
  }

  async delete(): Promise<void> {}
  async getMetrics(): Promise<MetricsSnapshot> {
    return { raw: {} };
  }
}

export interface LoadOptions {
  brands: number;
  postsPerBrand: number;
  workers: number;
  /** Targets the dead worker claims before it dies; half of them it had already sent. */
  zombieClaims: number;
  faults: Faults;
}

export interface LoadResult {
  brands: number;
  posts: number;
  targets: number;
  workers: number;
  concurrencyPerWorker: number;
  wallMs: number;
  /** Wall time until every target whose first attempt succeeded was published. */
  firstPassMs: number;
  targetsPerSecond: number;
  /**
   * Wall time from "all due" until the platform accepted each post sent in the first pass
   * (before any retry delay or lease expiry): p50 / p95 / max.
   */
  latency: { p50: number; p95: number; max: number };
  ticks: number;
  clockAdvances: number;
  platformCalls: number;
  transientFailures: number;
  lostResponses: number;
  reconciles: number;
  zombieClaims: number;
  statuses: Record<string, number>;
  /** Targets the platform holds more than one post for. Must be 0. */
  doublePosts: number;
  /** Targets the platform holds no post for. Must be 0. */
  missing: number;
  /** Targets whose stored remote id is not the platform's id. Must be 0. */
  mismatched: number;
  duplicateRemoteIds: number;
  postsNotPublished: number;
  auditPublishRows: number;
}

function pct(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}

/** Brands, accounts and posts. Posts go in with SQL: the queue is what is under test. */
async function seed(deps: TestDeps, o: LoadOptions, due: Date): Promise<number> {
  const brandIds: string[] = [];
  for (let b = 0; b < o.brands; b++) {
    const slug = `load-${String(b).padStart(3, '0')}`;
    const r = await upsertBrand(deps, claude, { slug, name: slug, timezone: 'Asia/Karachi' });
    const id = (r.brand as { brand_id: string }).brand_id;
    await setPolicy(deps, human, id, { autonomy: 'full_auto', min_minutes_between_posts: 0 });
    for (const p of PLATFORMS) await seedAccount(deps, id, p, `${p}-${slug}`);
    brandIds.push(id);
  }
  const r = await deps.owner.query<{ n: string }>(
    `WITH b AS (SELECT id AS brand_id, row_number() OVER (ORDER BY id) AS bn
                  FROM brands WHERE id = ANY($1::uuid[])),
          p AS (
            INSERT INTO posts (brand_id, status, caption, when_spec, scheduled_at, created_by)
            SELECT b.brand_id, 'scheduled', 'Load post ' || b.bn || '-' || g,
                   jsonb_build_object('type', 'at', 'at', $2::timestamptz), $2, 'load-test'
              FROM b, generate_series(1, $3::int) g
            RETURNING id, brand_id, caption),
          t AS (
            INSERT INTO post_targets (post_id, brand_id, account_id, platform, status, content,
                                      scheduled_at, next_attempt_at)
            SELECT p.id, p.brand_id, a.id, a.platform, 'scheduled',
                   jsonb_build_object('caption', p.caption, 'media_ids', '[]'::jsonb), $2, $2
              FROM p JOIN accounts a ON a.brand_id = p.brand_id
            RETURNING 1)
     SELECT count(*) AS n FROM t`,
    [brandIds, due, o.postsPerBrand],
  );
  return Number(r.rows[0]!.n);
}

/**
 * A worker that claimed targets and died: its lease runs out and the live workers must work
 * out, per target, whether it had already sent the post.
 */
async function zombie(deps: TestDeps, ledger: PlatformLedger, n: number): Promise<void> {
  if (n === 0) return;
  const now = deps.clock.now;
  const r = await deps.worker.db.query<{
    id: string;
    account_id: string;
    platform: string;
    content: { caption: string };
  }>('SELECT * FROM worker_claim_due($1, $2, $3, $4)', [
    'worker:dead',
    now,
    n,
    new Date(now.getTime() + 10 * 60_000),
  ]);
  let i = 0;
  for (const t of r.rows) {
    if (i++ % 2 === 1) continue;
    const nonce = randomUUID();
    ledger.accept(t.platform, t.account_id, t.content.caption, nonce);
    await deps.owner.query('UPDATE post_targets SET checkpoint = $2 WHERE id = $1', [
      t.id,
      JSON.stringify({ publish_call_at: now.toISOString(), nonce }),
    ]);
  }
}

/** Move the fake clock to the next moment anything becomes due (a retry or a lease). */
async function advance(deps: TestDeps): Promise<boolean> {
  const r = await deps.owner.query<{ at: Date | null }>(
    `SELECT min(at) AS at FROM (
       SELECT next_attempt_at AS at FROM post_targets WHERE status IN ('scheduled', 'retry_wait')
       UNION ALL
       SELECT lease_until FROM post_targets WHERE status = 'publishing') x`,
  );
  const at = r.rows[0]?.at;
  if (!at) return false;
  deps.clock.now = new Date(Math.max(deps.clock.now.getTime(), at.getTime()) + 1000);
  return true;
}

export async function runLoad(o: LoadOptions): Promise<LoadResult> {
  const ledger = new PlatformLedger();
  const registry = new AdapterRegistry();
  for (const p of PLATFORMS) registry.register(new LoadAdapter(p, ledger, o.faults));
  const deps = await makeDeps({ env: LIVE_ENV, registry });
  const pools: Deps['db'][] = [];
  try {
    const due = new Date('2026-12-07T09:00:00Z');
    deps.clock.now = new Date(due.getTime() - 60_000);
    const targets = await seed(deps, o, due);
    deps.clock.now = new Date(due.getTime() + 20_000); // all of them due, in the same minute
    await zombie(deps, ledger, o.zombieClaims);

    // Each worker is its own process in production: its own pool and its own worker id.
    const publishers = Array.from({ length: o.workers }, () => {
      const db = createPool(roleUrl(deps.cfg.DATABASE_URL, 'gsm_worker'));
      pools.push(db);
      return new Publisher({ ...deps.worker, db }, async () => undefined);
    });

    const before = ledger.acceptedAt.length; // the dead worker's sends
    const start = performance.now();
    let ticks = 0;
    let advances = 0;
    let firstPassMs = 0;
    for (;;) {
      const handled = await Promise.all(
        publishers.map(async (p) => {
          let total = 0;
          for (;;) {
            const n = await p.tick();
            ticks += 1;
            total += n;
            if (n === 0) return total;
          }
        }),
      );
      if (advances === 0) firstPassMs = performance.now() - start;
      if (handled.every((n) => n === 0) && !(await advance(deps))) break;
      if (handled.every((n) => n === 0)) advances += 1;
      if (advances > 50) throw new Error('load run did not converge');
    }
    const wallMs = performance.now() - start;

    const rows = await deps.owner.query<{
      id: string;
      account_id: string;
      status: string;
      remote_id: string | null;
      caption: string;
    }>(
      "SELECT id, account_id, status, remote_id, content->>'caption' AS caption FROM post_targets",
    );
    const statuses: Record<string, number> = {};
    let doublePosts = 0;
    let missing = 0;
    let mismatched = 0;
    for (const t of rows.rows) {
      statuses[t.status] = (statuses[t.status] ?? 0) + 1;
      const onPlatform = ledger.posts.get(`${t.account_id}|${t.caption}`) ?? [];
      if (onPlatform.length > 1) doublePosts += 1;
      if (onPlatform.length === 0) missing += 1;
      if (onPlatform.length === 1 && onPlatform[0] !== t.remote_id) mismatched += 1;
    }
    const dup = await deps.owner.query<{ n: string }>(
      `SELECT count(*) AS n FROM (SELECT remote_id FROM post_targets WHERE remote_id IS NOT NULL
         GROUP BY remote_id HAVING count(*) > 1) d`,
    );
    const postsLeft = await deps.owner.query<{ n: string }>(
      "SELECT count(*) AS n FROM posts WHERE status <> 'published'",
    );
    const audits = await deps.owner.query<{ n: string }>(
      "SELECT count(*) AS n FROM audit_log WHERE action = 'post.publish' AND result = 'ok'",
    );
    const posts = await deps.owner.query<{ n: string }>('SELECT count(*) AS n FROM posts');
    const firstPassEnd = start + firstPassMs;
    const publishedAt = ledger.acceptedAt
      .slice(before)
      .filter((t) => t <= firstPassEnd)
      .map((t) => t - start)
      .sort((a, b) => a - b);
    return {
      brands: o.brands,
      posts: Number(posts.rows[0]!.n),
      targets,
      workers: o.workers,
      concurrencyPerWorker: deps.cfg.WORKER_CONCURRENCY,
      wallMs: Math.round(wallMs),
      firstPassMs: Math.round(firstPassMs),
      targetsPerSecond: Math.round((targets / wallMs) * 1000 * 10) / 10,
      latency: {
        p50: Math.round(pct(publishedAt, 50)),
        p95: Math.round(pct(publishedAt, 95)),
        max: Math.round(publishedAt.at(-1) ?? 0),
      },
      ticks,
      clockAdvances: advances,
      platformCalls: ledger.calls,
      transientFailures: ledger.transientFailures,
      lostResponses: ledger.lostResponses,
      reconciles: ledger.reconciles,
      zombieClaims: o.zombieClaims,
      statuses,
      doublePosts,
      missing,
      mismatched,
      duplicateRemoteIds: Number(dup.rows[0]!.n),
      postsNotPublished: Number(postsLeft.rows[0]!.n),
      auditPublishRows: Number(audits.rows[0]!.n),
    };
  } finally {
    await Promise.all(pools.map((p) => p.end()));
    await deps.close();
  }
}
