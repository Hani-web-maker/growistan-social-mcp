import { AdapterError, call, readJson, type AdapterErrorKind, type FetchFn } from '../types.js';

/**
 * Meta Graph API client shared by the Facebook and Instagram adapters.
 * Error classification is carried over from social-studio: token errors (190) and permission
 * errors (10, 200–299) never retry; throttling (4, 17, 32, 613) waits; 1/2 and 5xx retry.
 * Docs: https://developers.facebook.com/docs/graph-api/guides/error-handling
 */

export interface GraphErrorBody {
  message?: string;
  code?: number;
  error_subcode?: number;
  type?: string;
  is_transient?: boolean;
}

export function classifyGraph(status: number, err: GraphErrorBody | undefined): AdapterErrorKind {
  const code = err?.code;
  if (code === 190 || code === 102) return 'auth';
  if (code === 10 || (code !== undefined && code >= 200 && code < 300)) return 'permission';
  if (code === 4 || code === 17 || code === 32 || code === 613 || code === 80001 || code === 80002)
    return 'rate_limited';
  if (code === 9007) return 'defer'; // IG: media not ready for publishing
  if (code === 1 || code === 2 || err?.is_transient) return 'retryable';
  if (code === 100 || code === 368 || code === 506 || code === 1609005) return 'invalid';
  if (status === 401) return 'auth';
  if (status === 403) return 'permission';
  if (status === 429) return 'rate_limited';
  if (status === 408 || status >= 500) return 'retryable';
  return 'invalid';
}

const FIX: Record<AdapterErrorKind, string> = {
  auth: 'Reconnect the account: call get_connect_link for this brand and platform, and have the owner open it.',
  permission:
    'The Meta app is missing a permission, or the person who connected has no role on the app / Page. Reconnect after fixing (see docs/setup/META-APP.md).',
  rate_limited: 'Meta is throttling us; the post will retry automatically.',
  defer: 'Instagram is still processing the media; checking again shortly.',
  retryable: 'Temporary Meta error; the post will retry automatically.',
  invalid:
    'Meta rejected the content. Fix the post (see message) and call retry_post or create a new post.',
};

export function graphError(
  status: number,
  body: Record<string, unknown>,
  what: string,
): AdapterError {
  const err = body.error as GraphErrorBody | undefined;
  const kind = classifyGraph(status, err);
  const msg = `${what}: ${err?.message ?? `HTTP ${status}`}${err?.code ? ` (code ${err.code}${err.error_subcode ? `/${err.error_subcode}` : ''})` : ''}`;
  const retryAfter = kind === 'rate_limited' ? 15 * 60_000 : kind === 'defer' ? 60_000 : undefined;
  return new AdapterError(
    kind,
    msg,
    FIX[kind],
    retryAfter,
    err?.code ? `meta_${err.code}` : `http_${status}`,
  );
}

/** Part size for rupload uploads: bounds memory per upload. */
export const RUPLOAD_PART_BYTES = 32 * 1024 * 1024;

export class Graph {
  constructor(
    readonly version: string,
    private readonly fetchFn: FetchFn,
  ) {}

  url(path: string): string {
    return `https://graph.facebook.com/${this.version}${path}`;
  }

  async get(
    path: string,
    token: string,
    params: Record<string, string>,
    what: string,
  ): Promise<Record<string, unknown>> {
    const u = new URL(this.url(path));
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    const res = await call(
      this.fetchFn,
      u,
      { headers: { Authorization: `Bearer ${token}` } },
      what,
    );
    const body = await readJson(res);
    if (!res.ok || body.error) throw graphError(res.status, body, what);
    return body;
  }

  async post(
    path: string,
    token: string,
    params: Record<string, string> | FormData,
    what: string,
  ): Promise<Record<string, unknown>> {
    const body = params instanceof FormData ? params : new URLSearchParams(params);
    const res = await call(
      this.fetchFn,
      this.url(path),
      { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body },
      what,
    );
    const json = await readJson(res);
    if (!res.ok || json.error) throw graphError(res.status, json, what);
    return json;
  }

  /** POST to graph-video.facebook.com (chunked video uploads go to this host). */
  async postVideo(
    path: string,
    token: string,
    params: Record<string, string> | FormData,
    what: string,
  ): Promise<Record<string, unknown>> {
    const body = params instanceof FormData ? params : new URLSearchParams(params);
    const res = await call(
      this.fetchFn,
      `https://graph-video.facebook.com/${this.version}${path}`,
      { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body },
      what,
    );
    const json = await readJson(res);
    if (!res.ok || json.error) throw graphError(res.status, json, what);
    return json;
  }

  /**
   * Upload bytes to Meta's resumable upload host (rupload.facebook.com), used by Facebook
   * Reels and Instagram resumable video containers. `offset` + `file_size` headers say where
   * this body starts in the file, so an interrupted upload is resent from the same session.
   */
  /**
   * Send a whole file to rupload in parts read one at a time (never the whole video in
   * memory). Each part carries its byte offset; Meta's Reels guide resumes an interrupted
   * upload the same way, by sending from the offset again.
   */
  async ruploadFile(
    path: string,
    token: string,
    file: { bytes: number; readRange(start: number, end: number): Promise<Buffer> },
    what: string,
  ): Promise<void> {
    for (let start = 0; start < file.bytes; start += RUPLOAD_PART_BYTES) {
      const end = Math.min(file.bytes, start + RUPLOAD_PART_BYTES);
      await this.rupload(path, token, await file.readRange(start, end), start, file.bytes, what);
    }
  }

  async rupload(
    path: string,
    token: string,
    body: Buffer,
    offset: number,
    fileSize: number,
    what: string,
  ): Promise<Record<string, unknown>> {
    const res = await call(
      this.fetchFn,
      `https://rupload.facebook.com${path}`,
      {
        method: 'POST',
        headers: {
          Authorization: `OAuth ${token}`,
          offset: String(offset),
          file_size: String(fileSize),
          'Content-Type': 'application/octet-stream',
        },
        body: new Uint8Array(body),
        signal: AbortSignal.timeout(15 * 60_000),
      },
      what,
    );
    const json = await readJson(res);
    // rupload reports failures as { debug_info: { retriable, type, message } }.
    const dbg = json.debug_info as { retriable?: boolean; message?: string } | undefined;
    if (dbg) {
      throw new AdapterError(
        dbg.retriable ? 'retryable' : 'invalid',
        `${what}: ${dbg.message ?? 'upload failed'}`,
        dbg.retriable
          ? 'Will retry the upload automatically.'
          : 'Meta rejected the video file. Re-export it as MP4 (H.264/AAC) and post again.',
        undefined,
        'meta_upload',
      );
    }
    if (!res.ok || json.error) throw graphError(res.status, json, what);
    return json;
  }

  async delete(path: string, token: string, what: string): Promise<void> {
    const res = await call(
      this.fetchFn,
      this.url(path),
      { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } },
      what,
    );
    const json = await readJson(res);
    if (!res.ok || json.error) throw graphError(res.status, json, what);
  }
}
