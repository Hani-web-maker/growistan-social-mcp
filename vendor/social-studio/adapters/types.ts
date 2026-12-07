import type { Profile } from '../types';

export type FetchFn = typeof fetch;

export interface PublishMedia {
  /** Local JPEG path (uploaded directly to Facebook and LinkedIn). */
  path: string;
  /** Instagram-safe JPEG path. */
  igPath: string;
  /** Public HTTPS URLs; Instagram and Ayrshare fetch the image from here. */
  publicUrl?: string;
  igPublicUrl?: string;
}

export interface PublishInput {
  profile: Profile;
  /** Decrypted token for the profile, when it has one. */
  token?: string;
  text: string;
  media?: PublishMedia;
}

export interface PublishResult {
  remoteId: string;
  postUrl?: string;
}

/** A failed publish. `retryable` decides whether the scheduler tries again. */
export class PublishError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'PublishError';
  }
}

export interface Adapter {
  publish(input: PublishInput): Promise<PublishResult>;
}

/** Retry on rate limits and server errors; not on bad input or bad auth. */
export function retryableHttp(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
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
