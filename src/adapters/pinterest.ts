import { trustedUrl, TRUSTED_HOSTS } from './trusted-url.js';
import { randomBytes } from 'node:crypto';
import {
  AdapterError,
  call,
  elapsedSince,
  httpKind,
  idOf,
  readJson,
  sameText,
  type AdapterCapabilities,
  type FetchFn,
  type HealthResult,
  type MetricsSnapshot,
  type PlatformAdapter,
  type PublishAccount,
  type PublishedRef,
  type PublishMediaItem,
  type PublishRequest,
  type PublishResult,
  type ReconcileResult,
} from './types.js';

/**
 * Pinterest API v5 pins on a board (account remoteId = board id).
 * Source of every field and limit: Pinterest's OpenAPI description v5.32
 * (https://github.com/pinterest/api-description, v5/openapi.yaml): PinCreate (title ≤ 100,
 * description ≤ 800, link ≤ 2048, alt_text ≤ 500), media sources image_url,
 * multiple_image_urls (2–5 items) and video_id; POST /media + multipart upload; GET /media/{id}
 * status registered | processing | succeeded | failed.
 *
 * Trial access writes to https://api-sandbox.pinterest.com/v5 (pins never reach the public
 * board); analytics are production-only ("x-sandbox: disabled").
 */

export const PIN_RECHECK_MS = 20_000;
const VIDEO_TIMEOUT_MS = 2 * 3_600_000;
const PIECE = 8 * 1024 * 1024;

/** Title: the post title, else the caption's first line, cut to 100. */
export function pinTitle(title: string | undefined, caption: string): string {
  return (title ?? caption.split('\n').find((l) => l.trim()) ?? '').trim().slice(0, 100);
}

/**
 * multipart/form-data body streamed piece by piece from storage, so a large video is never held
 * in memory whole. Fields first, then the file (S3 POST policy order).
 */
export function streamingMultipart(
  fields: Record<string, string>,
  item: PublishMediaItem,
): { body: ReadableStream<Uint8Array>; contentType: string; length: number } {
  const boundary = `----gsm${randomBytes(12).toString('hex')}`;
  const head = Buffer.from(
    Object.entries(fields)
      .map(
        ([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
      )
      .join('') +
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="video.mp4"\r\nContent-Type: ${item.mime}\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  let pos = -1;
  const body = new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      if (pos === -1) {
        ctrl.enqueue(new Uint8Array(head));
        pos = 0;
        return;
      }
      if (pos >= item.bytes) {
        ctrl.enqueue(new Uint8Array(tail));
        ctrl.close();
        return;
      }
      const end = Math.min(pos + PIECE, item.bytes);
      ctrl.enqueue(new Uint8Array(await item.readRange(pos, end)));
      pos = end;
    },
  });
  return {
    body,
    contentType: `multipart/form-data; boundary=${boundary}`,
    length: head.length + item.bytes + tail.length,
  };
}

export class PinterestAdapter implements PlatformAdapter {
  readonly platform = 'pinterest';

  /** @param base API root: sandbox until Standard access (connect/providers.ts pinterestBase). */
  constructor(
    private readonly fetchFn: FetchFn,
    private readonly base: () => string,
  ) {}

  get capabilities(): AdapterCapabilities {
    const sandbox = this.base().includes('api-sandbox');
    return {
      delete: { supported: true },
      metrics: sandbox
        ? {
            supported: false,
            reason:
              'Pinterest Trial access posts to the sandbox, which has no analytics; Standard access enables them.',
            docUrl: 'https://github.com/pinterest/api-description/blob/main/v5/openapi.yaml',
          }
        : { supported: true },
    };
  }

  private headers(token: string) {
    return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  }

  private fail(status: number, body: Record<string, unknown>, what: string): AdapterError {
    const msg = `${what}: ${String(body.message ?? body.raw ?? `HTTP ${status}`).slice(0, 300)}`;
    const kind = httpKind(status);
    const fix =
      kind === 'auth' || kind === 'permission'
        ? 'Reconnect Pinterest: get_connect_link with platform="pinterest".'
        : kind === 'rate_limited'
          ? 'Pinterest rate limit; it will retry later.'
          : kind === 'retryable'
            ? 'Will retry automatically.'
            : 'Pinterest rejected the pin. Fix what the message says and retry_post.';
    return new AdapterError(
      kind,
      msg,
      fix,
      kind === 'rate_limited' ? 15 * 60_000 : undefined,
      `pinterest_${String(body.code ?? status)}`,
    );
  }

  private async api(path: string, token: string, init: RequestInit, what: string) {
    const res = await call(
      this.fetchFn,
      `${this.base()}${path}`,
      { ...init, headers: { ...this.headers(token), ...(init.headers as Record<string, string>) } },
      what,
    );
    const json = await readJson(res);
    if (!res.ok) throw this.fail(res.status, json, what);
    return json;
  }

  /** Register, upload and wait for a video (checkpointed: a retry never uploads twice). */
  private async video(req: PublishRequest, item: PublishMediaItem): Promise<string> {
    const cp = req.checkpoint;
    if (typeof cp.media_id !== 'string') {
      const reg = await this.api(
        '/media',
        req.account.token,
        { method: 'POST', body: JSON.stringify({ media_type: 'video' }) },
        'Pinterest video register',
      );
      const fields = (reg.upload_parameters ?? {}) as Record<string, string>;
      const mp = streamingMultipart(fields, item);
      const up = await call(
        this.fetchFn,
        trustedUrl(reg.upload_url, TRUSTED_HOSTS.pinterest, 'Pinterest video upload'),
        {
          method: 'POST',
          headers: { 'Content-Type': mp.contentType, 'Content-Length': String(mp.length) },
          body: mp.body,
          duplex: 'half',
        } as RequestInit,
        'Pinterest video upload',
      );
      if (!up.ok) throw this.fail(up.status, await readJson(up), 'Pinterest video upload');
      await req.saveCheckpoint({
        media_id: idOf(reg.media_id, 'Pinterest video register'),
        media_uploaded_at: new Date().toISOString(),
      });
    }
    const s = await this.api(
      `/media/${encodeURIComponent(String(req.checkpoint.media_id))}`,
      req.account.token,
      {},
      'Pinterest video status',
    );
    if (s.status === 'succeeded') return String(req.checkpoint.media_id);
    if (s.status === 'failed') {
      await req.saveCheckpoint({ media_id: null });
      throw new AdapterError(
        'invalid',
        'Pinterest could not process the video.',
        'Check the video (MP4/MOV, H.264) and retry_post.',
      );
    }
    if (elapsedSince(req.checkpoint.media_uploaded_at) > VIDEO_TIMEOUT_MS)
      throw new AdapterError(
        'invalid',
        'Pinterest has not processed the video after 2 hours.',
        'retry_post later or use a shorter video.',
      );
    throw new AdapterError(
      'defer',
      `Pinterest is processing the video (${String(s.status)}).`,
      'Checking again shortly.',
      PIN_RECHECK_MS,
    );
  }

  async publish(req: PublishRequest): Promise<PublishResult> {
    if (typeof req.checkpoint.pin_id === 'string') return this.result(req.checkpoint.pin_id);
    const [first] = req.media;
    if (!first)
      throw new AdapterError('invalid', 'A pin needs an image or a video.', 'Attach media.');
    let media_source: Record<string, unknown>;
    if (first.kind === 'video') {
      const id = await this.video(req, first);
      media_source = {
        source_type: 'video_id',
        media_id: id,
        ...(first.coverUrl
          ? { cover_image_url: first.coverUrl }
          : { cover_image_key_frame_time: 1 }),
      };
    } else if (req.media.length === 1) {
      media_source = { source_type: 'image_url', url: first.url };
    } else {
      media_source = {
        source_type: 'multiple_image_urls',
        items: req.media.map((m) => ({ url: m.url })),
      };
    }
    const c = req.content;
    const title = pinTitle(c.title, c.caption);
    const body = {
      board_id: req.account.remoteId,
      ...(title ? { title } : {}),
      description: c.caption.slice(0, 800),
      ...(c.link ? { link: c.link } : {}),
      ...(c.alt_text && first.kind === 'image' ? { alt_text: c.alt_text.slice(0, 500) } : {}),
      media_source,
    };
    await req.saveCheckpoint({ publish_call_at: new Date().toISOString() });
    const pin = await this.api(
      '/pins',
      req.account.token,
      { method: 'POST', body: JSON.stringify(body) },
      'Pinterest pin',
    );
    const pinId = idOf(pin.id, 'Pinterest pin');
    await req.saveCheckpoint({ pin_id: pinId });
    return this.result(pinId);
  }

  private result(id: string): PublishResult {
    const sandbox = this.base().includes('api-sandbox');
    return {
      remoteId: id,
      ...(sandbox
        ? {
            warnings: [
              'Created in the Pinterest sandbox (Trial access): it is not on the public board.',
            ],
          }
        : { url: `https://www.pinterest.com/pin/${id}/` }),
    };
  }

  /** The board's pins are listable: a crash mid-call is settled exactly. */
  async reconcile(req: PublishRequest): Promise<ReconcileResult> {
    if (typeof req.checkpoint.pin_id === 'string')
      return { state: 'published', result: this.result(req.checkpoint.pin_id) };
    if (!req.checkpoint.publish_call_at) return { state: 'not_published' };
    const json = await this.api(
      `/boards/${encodeURIComponent(req.account.remoteId)}/pins?page_size=25`,
      req.account.token,
      {},
      'Pinterest board pins',
    );
    const since = req.attemptStartedAt.getTime() - 60_000;
    const hit = (
      (json.items ?? []) as Array<{ id: string; description?: string; created_at?: string }>
    ).find(
      (p) =>
        sameText(p.description, req.content.caption.slice(0, 800)) &&
        (!p.created_at || new Date(`${p.created_at.replace(/Z?$/, 'Z')}`).getTime() >= since),
    );
    if (!hit) return { state: 'not_published' };
    await req.saveCheckpoint({ pin_id: hit.id });
    return { state: 'published', result: this.result(hit.id) };
  }

  async delete(account: PublishAccount, remoteId: string): Promise<void> {
    const res = await call(
      this.fetchFn,
      `${this.base()}/pins/${encodeURIComponent(remoteId)}`,
      { method: 'DELETE', headers: this.headers(account.token) },
      'Pinterest delete',
    );
    if (!res.ok && res.status !== 404)
      throw this.fail(res.status, await readJson(res), 'Pinterest delete');
  }

  async getMetrics(account: PublishAccount, ref: PublishedRef): Promise<MetricsSnapshot> {
    const day = (d: Date) => d.toISOString().slice(0, 10);
    const end = new Date();
    const start = new Date(end.getTime() - 89 * 86_400_000);
    const types =
      ref.kind === 'video'
        ? 'IMPRESSION,SAVE,PIN_CLICK,OUTBOUND_CLICK,VIDEO_MRC_VIEW'
        : 'IMPRESSION,SAVE,PIN_CLICK,OUTBOUND_CLICK';
    const json = await this.api(
      `/pins/${encodeURIComponent(ref.remoteId)}/analytics?start_date=${day(start)}&end_date=${day(end)}&metric_types=${types}`,
      account.token,
      {},
      'Pinterest analytics',
    );
    // Response keyed by app type ("all") → summary_metrics.
    const all = (json.all ?? Object.values(json)[0] ?? {}) as {
      summary_metrics?: Record<string, number>;
    };
    const s = all.summary_metrics ?? {};
    const raw: Record<string, number> = {};
    for (const [k, v] of Object.entries(s)) if (typeof v === 'number') raw[k] = v;
    return {
      ...(raw.IMPRESSION !== undefined ? { views: raw.IMPRESSION } : {}),
      ...(raw.SAVE !== undefined ? { saves: raw.SAVE } : {}),
      ...(raw.OUTBOUND_CLICK !== undefined ? { clicks: raw.OUTBOUND_CLICK } : {}),
      raw,
    };
  }

  async checkHealth(account: PublishAccount): Promise<HealthResult> {
    const res = await call(
      this.fetchFn,
      `${this.base()}/boards/${encodeURIComponent(account.remoteId)}`,
      { headers: this.headers(account.token) },
      'Pinterest health',
    );
    if (res.ok) return { ok: true };
    const json = await readJson(res);
    if (res.status === 404)
      return {
        ok: false,
        needsReconnect: true,
        message: 'The board no longer exists or is no longer shared with this login.',
      };
    const err = this.fail(res.status, json, 'Pinterest health');
    return { ok: false, needsReconnect: err.needsReconnect, message: err.message };
  }
}
