/**
 * The adapter contract every platform implements.
 *
 * Exactly-once support: before the irreversible call (the one that makes a post visible),
 * an adapter saves a checkpoint `{ publish_call_at }`. If the worker crashes, `reconcile`
 * uses the checkpoint: no marker → definitely not published (safe to retry); marker plus a
 * remote id → published; marker but no proof → the adapter searches the platform, and if it
 * still cannot tell, returns `unknown` so a human decides (we never risk a double post).
 *
 * Long platform-side steps (video processing) never block: the adapter checks once and throws
 * `defer` with a retry delay; the worker comes back later and the checkpoint resumes the flow.
 *
 * validate lives in src/rules (data-driven); listComments/reply arrive with the manager tools.
 */
import { scrubSecrets } from '../lib/secrets.js';

export type FetchFn = typeof fetch;

export interface PublishAccount {
  id: string;
  remoteId: string;
  token: string;
  meta: Record<string, unknown>;
}

export interface PublishMediaItem {
  mediaId: string;
  kind: 'image' | 'video';
  /** Public HTTPS URL of the platform rendition (Instagram fetches from here). */
  url: string;
  mime: string;
  width: number;
  height: number;
  /** Size of the rendition in bytes. */
  bytes: number;
  /** Videos: duration of the rendition. */
  durationMs?: number;
  /** Videos: public URL of the cover frame (JPEG). */
  coverUrl?: string;
  /** The whole rendition (images; small files). */
  load: () => Promise<Buffer>;
  /** Bytes [start, end) of the rendition: chunked video uploads read one part at a time. */
  readRange: (start: number, end: number) => Promise<Buffer>;
  /** Videos: the cover JPEG bytes. */
  loadCover?: () => Promise<Buffer>;
}

export interface PublishContent {
  caption: string;
  title?: string;
  link?: string;
  first_comment?: string;
  alt_text?: string;
  /** Video format ("feed", "reel", "carousel_item") the media was rendered for. */
  format?: string;
  /** TikTok / YouTube visibility chosen for the post (TikTok has no default). */
  privacy?: 'public' | 'followers' | 'friends' | 'private' | 'unlisted';
  /** TikTok interactions to allow (all off unless set). */
  interactions?: { comments?: boolean; duet?: boolean; stitch?: boolean };
  /** Google Business Profile call-to-action button. */
  call_to_action?: string;
}

export interface PublishRequest {
  account: PublishAccount;
  content: PublishContent;
  media: PublishMediaItem[];
  checkpoint: Record<string, unknown>;
  saveCheckpoint: (patch: Record<string, unknown>) => Promise<void>;
  attemptStartedAt: Date;
}

export interface PublishResult {
  remoteId: string;
  url?: string;
  warnings?: string[];
}

export type ReconcileResult =
  | { state: 'published'; result: PublishResult }
  | { state: 'not_published' }
  | { state: 'unknown'; reason: string };

export type HealthResult = { ok: true } | { ok: false; needsReconnect: boolean; message: string };

/** Whether a platform supports an operation; when not, why and where that is documented. */
export type Support = { supported: true } | { supported: false; reason: string; docUrl: string };

export interface AdapterCapabilities {
  delete: Support;
  metrics: Support;
}

/** What a published post is, for metrics lookups (the metric names differ by media type). */
export interface PublishedRef {
  remoteId: string;
  kind: 'text' | 'image' | 'video';
  format?: string;
}

/**
 * One metrics reading. The normalised fields are filled where the platform reports an
 * equivalent; `raw` keeps the platform's own metric names and values.
 */
export interface MetricsSnapshot {
  views?: number;
  reach?: number;
  reactions?: number;
  comments?: number;
  shares?: number;
  saves?: number;
  clicks?: number;
  raw: Record<string, number>;
}

export interface PlatformAdapter {
  readonly platform: string;
  readonly capabilities: AdapterCapabilities;
  publish(req: PublishRequest): Promise<PublishResult>;
  reconcile(req: PublishRequest): Promise<ReconcileResult>;
  /** Remove a published post. Only called when capabilities.delete.supported. Idempotent: gone = done. */
  delete?(account: PublishAccount, remoteId: string): Promise<void>;
  /** Current metrics of a published post. Only called when capabilities.metrics.supported. */
  getMetrics?(account: PublishAccount, ref: PublishedRef): Promise<MetricsSnapshot>;
  checkHealth?(account: PublishAccount): Promise<HealthResult>;
}

export type AdapterErrorKind =
  | 'retryable' // network, 5xx, timeouts: retry at 2, 10, 30 min
  | 'rate_limited' // platform throttling: retry after retryAfterMs
  | 'defer' // not ready yet (e.g. IG still processing): check again soon, no attempt used
  | 'auth' // token expired/revoked: account needs reconnect, no retry
  | 'permission' // missing permission/role: account needs reconnect, no retry
  | 'invalid'; // the content was rejected: no retry, fix the post

export class AdapterError extends Error {
  constructor(
    readonly kind: AdapterErrorKind,
    message: string,
    readonly fix: string,
    readonly retryAfterMs?: number,
    readonly code?: string,
  ) {
    super(scrubSecrets(message));
    this.name = 'AdapterError';
  }

  get retryable(): boolean {
    return this.kind === 'retryable' || this.kind === 'rate_limited' || this.kind === 'defer';
  }

  get needsReconnect(): boolean {
    return this.kind === 'auth' || this.kind === 'permission';
  }
}

export async function readJson(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { raw: text.slice(0, 500) };
  }
}

/** Wrap a fetch so network failures become retryable AdapterErrors. */
export async function call(
  fetchFn: FetchFn,
  input: string | URL,
  init: RequestInit | undefined,
  what: string,
): Promise<Response> {
  try {
    return await fetchFn(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(60_000) });
  } catch (err) {
    throw new AdapterError(
      'retryable',
      `${what}: network error (${(err as Error).message}).`,
      'Will retry automatically.',
    );
  }
}

/**
 * The id from a successful platform reply. A 2xx without one is treated as an unclear outcome:
 * retryable, so the worker reconciles (publish_call_at is already saved) instead of storing
 * "undefined" as the remote id.
 */
export function idOf(value: unknown, what: string): string {
  if ((typeof value === 'string' && value) || typeof value === 'number') return String(value);
  throw new AdapterError(
    'retryable',
    `${what}: the platform replied without an id.`,
    'Will check whether the post exists before trying again.',
  );
}

/** Milliseconds since an ISO timestamp saved in a checkpoint (Infinity if absent). */
export function elapsedSince(iso: unknown, now = Date.now()): number {
  return typeof iso === 'string' ? now - new Date(iso).getTime() : Number.POSITIVE_INFINITY;
}

export function httpKind(status: number): AdapterErrorKind {
  if (status === 401) return 'auth';
  if (status === 403) return 'permission';
  if (status === 429) return 'rate_limited';
  if (status === 408 || status >= 500) return 'retryable';
  return 'invalid';
}

/** Caption comparison used when reconciling (platforms may trim or normalise whitespace). */
export function sameText(a: string | undefined, b: string): boolean {
  const n = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').trim();
  return a !== undefined && n(a) === n(b);
}
