import type { AyrshareConfig } from '../config';
import {
  PublishError,
  readJson,
  retryableHttp,
  type Adapter,
  type FetchFn,
  type PublishInput,
  type PublishResult,
} from './types';

const API = 'https://api.ayrshare.com/api';

/**
 * Ayrshare: one API key, every platform linked in the Ayrshare dashboard (TikTok,
 * YouTube, Pinterest, X, Threads, Google Business, LinkedIn Pages …) without our own
 * app reviews. Media must be a public URL. VERIFY: field names and plan limits.
 */
export class AyrshareClient {
  constructor(
    private readonly cfg: AyrshareConfig,
    private readonly fetchFn: FetchFn = fetch,
  ) {}

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.cfg.apiKey}`,
      'Content-Type': 'application/json',
      ...(this.cfg.profileKey ? { 'Profile-Key': this.cfg.profileKey } : {}),
    };
  }

  /** Platforms currently linked in the Ayrshare account (e.g. ["facebook","tiktok"]). */
  async linkedPlatforms(): Promise<string[]> {
    const res = await this.fetchFn(`${API}/user`, { headers: this.headers() });
    const body = await readJson(res);
    if (!res.ok) throw new Error(`Ayrshare: ${String(body.message ?? `HTTP ${res.status}`)}`);
    const list = body.activeSocialAccounts;
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
  }

  async publish(input: PublishInput): Promise<PublishResult> {
    const { profile, text, media } = input;
    if (media && !media.publicUrl) {
      throw new PublishError(
        'Ayrshare downloads images from a public URL. Set PUBLIC_BASE_URL (cloudflared tunnel) and retry.',
        false,
      );
    }
    const platform = profile.remoteId;
    const res = await this.fetchFn(`${API}/post`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        post: text,
        platforms: [platform],
        ...(media?.publicUrl
          ? { mediaUrls: [platform === 'instagram' ? media.igPublicUrl : media.publicUrl] }
          : {}),
      }),
    });
    const body = await readJson(res);
    if (!res.ok || body.status === 'error') {
      const errors = Array.isArray(body.errors)
        ? (body.errors as Array<{ message?: string }>)
            .map((e) => e.message)
            .filter(Boolean)
            .join('; ')
        : '';
      throw new PublishError(
        `Ayrshare ${platform}: ${errors || String(body.message ?? `HTTP ${res.status}`)}`,
        retryableHttp(res.status),
      );
    }
    const ids = Array.isArray(body.postIds) ? (body.postIds as Array<Record<string, unknown>>) : [];
    const mine = ids.find((p) => p.platform === platform) ?? ids[0];
    const remoteId = String(mine?.id ?? body.id ?? 'ayrshare');
    const postUrl = typeof mine?.postUrl === 'string' ? mine.postUrl : undefined;
    return { remoteId, ...(postUrl ? { postUrl } : {}) };
  }
}

export function ayrshareAdapter(client: AyrshareClient): Adapter {
  return { publish: (i) => client.publish(i) };
}
