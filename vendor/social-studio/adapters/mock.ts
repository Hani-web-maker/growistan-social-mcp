import { randomBytes } from 'node:crypto';
import { PublishError, type Adapter } from './types';

/**
 * Test profile: "publishes" to a local page at /mock/<id>. Lets the team test the whole
 * create → schedule → publish → retry loop with no accounts at all.
 *
 * Put #fail in a caption to force a retryable failure, #fatal for a permanent one.
 */
export function mockAdapter(baseUrl: string): Adapter {
  return {
    async publish({ text }) {
      if (/#fatal\b/i.test(text))
        throw new PublishError('Mock: permanent failure (#fatal in caption).', false);
      if (/#fail\b/i.test(text))
        throw new PublishError('Mock: temporary failure (#fail in caption).', true);
      const id = randomBytes(6).toString('hex');
      return { remoteId: `mock_${id}`, postUrl: `${baseUrl}/mock/mock_${id}` };
    },
  };
}
