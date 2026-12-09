import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';

const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const entries = (text: string) =>
  new Map(
    text
      .split('\n')
      .filter((l) => /^[A-Z][A-Z0-9_]*=/.test(l))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)] as const),
  );

const template = entries(read('deploy/.env.production.template'));
const example = entries(read('.env.example'));

/** Names that hold a secret: the template must leave every one of them empty. */
const SECRET =
  /PASSWORD|SECRET|TOKEN|ENCRYPTION_KEYS|PASSPHRASE|ACCESS_KEY_ID|CLIENT_ID|CLIENT_KEY|APP_ID|CONFIG_ID|SMTP_URL/;

describe('deploy/.env.production.template', () => {
  it('has every setting .env.example has, and no others', () => {
    expect([...template.keys()].sort()).toEqual([...example.keys()].sort());
  });

  it('leaves every secret empty, so install.sh generates or asks for it', () => {
    const filled = [...template].filter(
      ([k, v]) => SECRET.test(k) && v !== '' && k !== 'ENCRYPTION_ACTIVE_KEY_ID',
    );
    expect(filled).toEqual([]);
  });

  it('is a valid production configuration once the required secrets are added', () => {
    const env = Object.fromEntries(template);
    const cfg = loadConfig({
      ...env,
      GOOGLE_CLIENT_ID: 'id.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'template-check-secret',
      ENCRYPTION_KEYS: `k1:${Buffer.alloc(32, 1).toString('base64')}`,
      SESSION_SECRET: 'x'.repeat(64),
      DATABASE_URL: 'postgres://gsm_app:p@postgres:5432/growistan',
      REDIS_URL: 'redis://redis:6379',
      S3_ENDPOINT: 'http://garage:3900',
    });
    expect(cfg.PUBLIC_BASE_URL).toBe('https://social.growistan.com');
    expect(cfg.LEGAL_ENTITY_NAME).toBe('Growistan Venture');
    expect(cfg.META_APP_REVIEW).toBe('development');
    expect(cfg.X_ENABLED).toBe(false);
  });
});
