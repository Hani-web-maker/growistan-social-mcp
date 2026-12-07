import { randomBytes } from 'node:crypto';
import {
  AdapterError,
  type PlatformAdapter,
  type PublishRequest,
  type PublishResult,
  type ReconcileResult,
} from './types.js';

/**
 * Test platform (ENABLE_MOCK_PLATFORM=true only). Records what it "published" in memory.
 * `#fail` in a caption forces a retryable failure, `#fatal` a permanent one, `#authfail` an
 * auth failure (account needs reconnect).
 */
export class MockAdapter implements PlatformAdapter {
  readonly platform = 'mock';
  readonly published: Array<{ remoteId: string; caption: string; media: number; at: Date }> = [];

  constructor(private readonly baseUrl: string) {}

  async publish(req: PublishRequest): Promise<PublishResult> {
    if (typeof req.checkpoint.post_id === 'string')
      return {
        remoteId: req.checkpoint.post_id,
        url: `${this.baseUrl}/mock/${req.checkpoint.post_id}`,
      };
    const c = req.content.caption;
    if (/#fatal\b/i.test(c))
      throw new AdapterError(
        'invalid',
        'Mock: permanent failure (#fatal in caption).',
        'Remove #fatal.',
      );
    if (/#authfail\b/i.test(c))
      throw new AdapterError('auth', 'Mock: token revoked (#authfail).', 'Reconnect the account.');
    if (/#fail\b/i.test(c))
      throw new AdapterError(
        'retryable',
        'Mock: temporary failure (#fail in caption).',
        'Will retry.',
      );
    for (const m of req.media) await m.load();
    await req.saveCheckpoint({ publish_call_at: new Date().toISOString() });
    const id = `mock_${randomBytes(6).toString('hex')}`;
    this.published.push({ remoteId: id, caption: c, media: req.media.length, at: new Date() });
    await req.saveCheckpoint({ post_id: id });
    return { remoteId: id, url: `${this.baseUrl}/mock/${id}` };
  }

  async reconcile(req: PublishRequest): Promise<ReconcileResult> {
    if (typeof req.checkpoint.post_id === 'string')
      return { state: 'published', result: { remoteId: req.checkpoint.post_id } };
    if (!req.checkpoint.publish_call_at) return { state: 'not_published' };
    return { state: 'unknown', reason: 'Mock crash after the publish call.' };
  }
}
