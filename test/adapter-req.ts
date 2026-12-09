/** Publish requests and media items for adapter contract tests (fixtures only, no network). */
import { expect } from 'vitest';
import {
  AdapterError,
  type PublishContent,
  type PublishMediaItem,
  type PublishRequest,
} from '../src/adapters/types.js';

export type TestRequest = PublishRequest & { saved: Record<string, unknown>; order: string[] };

export function image(i = 0, over: Partial<PublishMediaItem> = {}): PublishMediaItem {
  const bytes = Buffer.from(`img${i}`);
  return {
    mediaId: `m${i}`,
    kind: 'image',
    url: `https://media.test/r/m${i}.jpg`,
    mime: 'image/jpeg',
    width: 1080,
    height: 1080,
    bytes: bytes.length,
    load: async () => bytes,
    readRange: async (a, b) => bytes.subarray(a, b),
    ...over,
  };
}

export function video(size: number, over: Partial<PublishMediaItem> = {}): PublishMediaItem {
  const file = Buffer.alloc(size, 7);
  return {
    mediaId: 'v1',
    kind: 'video',
    url: 'https://media.test/r/v1.mp4',
    mime: 'video/mp4',
    width: 1080,
    height: 1920,
    bytes: size,
    durationMs: 12_000,
    coverUrl: 'https://media.test/r/v1-cover.jpg',
    load: async () => file,
    readRange: async (a, b) => file.subarray(a, b),
    loadCover: async () => Buffer.from('jpeg'),
    ...over,
  };
}

/**
 * A request whose checkpoint saves are recorded. `order` logs "save:<keys>" entries so a test can
 * prove publish_call_at was saved before the irreversible call (the fixture appends "call:<key>").
 */
export function request(
  content: PublishContent,
  media: PublishMediaItem[] = [],
  checkpoint: Record<string, unknown> = {},
  account: Partial<PublishRequest['account']> = {},
): TestRequest {
  const saved: Record<string, unknown> = { ...checkpoint };
  const order: string[] = [];
  return {
    account: { id: 'acc', remoteId: 'R1', token: 'tok', meta: {}, ...account },
    content,
    media,
    attemptStartedAt: new Date(Date.now() - 5_000),
    checkpoint: saved,
    saveCheckpoint: async (p) => {
      order.push(`save:${Object.keys(p).join(',')}`);
      Object.assign(saved, p);
    },
    saved,
    order,
  };
}

/** The AdapterError a promise rejects with (fails the test if it resolves or throws another type). */
export async function rejection(p: Promise<unknown>): Promise<AdapterError> {
  const e = await p.then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(AdapterError);
  return e as AdapterError;
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
