/** Value-based secret scrubbing (src/lib/secrets.ts), the last line of "no secret leaves". */
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { AdapterError } from '../../src/adapters/types.js';
import { loadConfig } from '../../src/config.js';
import { ToolError } from '../../src/lib/errors.js';
import { createLogger } from '../../src/lib/logger.js';
import {
  forgetTokensForTests,
  registerSecret,
  registerToken,
  scrubSecrets,
  urlPassword,
} from '../../src/lib/secrets.js';
import { testEnv } from '../helpers.js';

describe('scrubSecrets', () => {
  it('replaces registered secrets and tokens wherever they appear', () => {
    registerSecret('configured-secret-value-1');
    registerToken('EAAB-runtime-token-0001');
    expect(
      scrubSecrets(
        'a configured-secret-value-1 b EAAB-runtime-token-0001 c EAAB-runtime-token-0001',
      ),
    ).toBe('a [redacted] b [redacted] c [redacted]');
  });

  it('ignores values too short to be secrets, and empty ones', () => {
    registerSecret('short');
    registerToken('tiny');
    registerSecret(undefined);
    registerToken(null);
    expect(scrubSecrets('short tiny')).toBe('short tiny');
  });

  it('redacts credential-shaped parameters whatever their value', () => {
    expect(
      scrubSecrets(
        'GET /oauth/access_token?client_id=1&client_secret=abc&code=x&fb_exchange_token=zz',
      ),
    ).toBe(
      'GET /oauth/access_token?client_id=1&client_secret=[redacted]&code=x&fb_exchange_token=[redacted]',
    );
    expect(scrubSecrets('{"access_token":"t0k","name":"x"}')).toBe(
      '{"access_token":"[redacted]","name":"x"}',
    );
    expect(scrubSecrets('Authorization: Bearer abcdefgh1234')).toBe(
      'Authorization: Bearer [redacted]',
    );
  });

  it('keeps a bounded set of runtime tokens, oldest dropped first', () => {
    forgetTokensForTests();
    for (let i = 0; i < 5001; i += 1) registerToken(`bounded-token-${String(i).padStart(5, '0')}`);
    registerToken('bounded-token-05000'); // already known: no change
    expect(scrubSecrets('bounded-token-00000')).toBe('bounded-token-00000');
    expect(scrubSecrets('bounded-token-00001')).toBe('[redacted]');
    expect(scrubSecrets('bounded-token-05000')).toBe('[redacted]');
    forgetTokensForTests();
  });

  it('reads the password out of a connection URL', () => {
    expect(urlPassword('postgres://u:p%40ss@h/db')).toBe('p@ss');
    expect(urlPassword('postgres://u@h/db')).toBeUndefined();
    expect(urlPassword('not a url')).toBeUndefined();
    expect(urlPassword(undefined)).toBeUndefined();
  });
});

describe('where secrets are registered and scrubbed', () => {
  it('loadConfig registers every configured secret', () => {
    const cfg = loadConfig(
      testEnv({
        META_APP_SECRET: 'meta-app-secret-for-scrub-test',
        LINKEDIN_CLIENT_SECRET: 'linkedin-secret-for-scrub-test',
        DATABASE_URL: 'postgres://app:db-password-for-scrub@localhost:5432/x',
      }),
    );
    const text = [
      cfg.META_APP_SECRET,
      cfg.LINKEDIN_CLIENT_SECRET,
      'db-password-for-scrub',
      cfg.SESSION_SECRET,
      cfg.ENCRYPTION_KEYS.split(',')[0]!.split(':')[1],
    ].join(' ');
    expect(scrubSecrets(text)).toBe(Array(5).fill('[redacted]').join(' '));
  });

  it('error messages are scrubbed when created; log lines when written', async () => {
    registerToken('echoed-token-abcdef-0001');
    expect(new ToolError('x', 'bad echoed-token-abcdef-0001').message).toBe('bad [redacted]');
    expect(new AdapterError('invalid', 'bad echoed-token-abcdef-0001', 'f').message).toBe(
      'bad [redacted]',
    );
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const log = createLogger('info', sink);
    log.info({ detail: 'echoed-token-abcdef-0001' }, 'platform said client_secret=xyz');
    log.flush();
    await new Promise((r) => setImmediate(r));
    expect(lines.join('')).not.toContain('echoed-token-abcdef-0001');
    expect(lines.join('')).not.toContain('client_secret=xyz');
    expect(lines.join('')).toContain('[redacted]');
  });
});
