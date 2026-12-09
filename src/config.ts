import { z } from 'zod';
import { registerSecret, urlPassword } from './lib/secrets.js';

const bool = z
  .enum(['true', 'false', '1', '0', ''])
  .default('false')
  .transform((v) => v === 'true' || v === '1');

const csvWithDefault = (def: string) =>
  z
    .string()
    .default(def)
    .transform((v) =>
      v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    );
const csv = csvWithDefault('');

/** Where a platform stands with its API approval (src/rules/access.ts). */
const approval = (def: 'pending' | 'development' | 'approved') =>
  z.enum(['pending', 'development', 'approved']).default(def);

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() ? v.trim() : undefined));

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** Public origin of this server, no trailing slash, e.g. https://social.growistan.com */
  PUBLIC_BASE_URL: z
    .string()
    .url()
    .transform((v) => v.replace(/\/+$/, '')),

  DATABASE_URL: z.string().min(1),
  REDIS_URL: optionalString,

  /** Comma-separated `id:base64key` pairs. Each key is 32 random bytes. */
  ENCRYPTION_KEYS: z.string().min(1),
  /** Key id used for new ciphertexts; the others stay readable for rotation. */
  ENCRYPTION_ACTIVE_KEY_ID: z.string().min(1),
  /** Secret for signing cookies and CSRF tokens (≥ 32 chars). */
  SESSION_SECRET: z.string().min(32),

  ALLOWED_GOOGLE_EMAILS: csv,
  GOOGLE_CLIENT_ID: optionalString,
  GOOGLE_CLIENT_SECRET: optionalString,

  /** Redirect URIs an MCP client may register (exact), plus loopback is always allowed. */
  OAUTH_ALLOWED_REDIRECT_URIS: csvWithDefault(
    'https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback',
  ),
  OAUTH_ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).default(3600),
  OAUTH_REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).default(30),

  S3_ENDPOINT: optionalString,
  S3_REGION: z.string().default('garage'),
  S3_ACCESS_KEY_ID: optionalString,
  S3_SECRET_ACCESS_KEY: optionalString,
  S3_FORCE_PATH_STYLE: bool,
  S3_BUCKET_PRIVATE: z.string().default('growistan-media-private'),
  S3_BUCKET_PUBLIC: z.string().default('media.growistan.com'),
  /** Public origin that serves S3_BUCKET_PUBLIC, e.g. https://media.growistan.com */
  MEDIA_PUBLIC_BASE_URL: z
    .string()
    .url()
    .transform((v) => v.replace(/\/+$/, '')),
  MEDIA_MAX_IMAGE_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(30 * 1024 * 1024),
  MEDIA_MAX_VIDEO_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(1024 * 1024 * 1024),

  META_APP_ID: optionalString,
  META_APP_SECRET: optionalString,
  META_LOGIN_CONFIG_ID: optionalString,
  /**
   * Meta App Review state (src/rules/access.ts). `development` (the default): the app is in
   * Development mode, only people with a role on it can connect. `approved`: Live mode.
   * `pending`: no live calls at all.
   */
  META_APP_REVIEW: z.enum(['pending', 'development', 'approved']).default('development'),
  // Verified 2026-12-08 (developers.facebook.com/docs/graph-api/changelog/): v26.0 introduced
  // 2026-07-29, available until TBD; v27.0 (2026-11-04) is the latest. Raise after testing.
  META_GRAPH_VERSION: z
    .string()
    .regex(/^v\d+\.\d+$/)
    .default('v26.0'),

  LINKEDIN_CLIENT_ID: optionalString,
  LINKEDIN_CLIENT_SECRET: optionalString,
  // Verified 2026-12-08 (learn.microsoft.com/en-us/linkedin/marketing/versioning): versions are
  // supported for at least one year; latest is 202611, so 202609 is active until at least 2027-09.
  LINKEDIN_API_VERSION: z
    .string()
    .regex(/^\d{6}$/)
    .default('202609'),

  /**
   * LinkedIn company pages need the Community Management API, which LinkedIn only grants to an
   * app that has no other product: a second LinkedIn app (docs/setup/PLATFORMS.md).
   */
  LINKEDIN_ORG_CLIENT_ID: optionalString,
  LINKEDIN_ORG_CLIENT_SECRET: optionalString,
  LINKEDIN_CMA_ACCESS: approval('pending'),

  /** Google Business Profile: the same Google OAuth client; API access is granted per project. */
  GBP_API_ACCESS: approval('pending'),
  /** YouTube: the same Google OAuth client. Until the API audit, uploads are private. */
  YOUTUBE_API_AUDIT: approval('development'),

  TIKTOK_CLIENT_KEY: optionalString,
  TIKTOK_CLIENT_SECRET: optionalString,
  /** Until TikTok's audit, posts are private (SELF_ONLY) and few users can connect. */
  TIKTOK_AUDIT: approval('pending'),

  PINTEREST_APP_ID: optionalString,
  PINTEREST_APP_SECRET: optionalString,
  /** `development` = Trial access: writes go to the Pinterest sandbox. */
  PINTEREST_ACCESS: approval('pending'),

  THREADS_APP_ID: optionalString,
  THREADS_APP_SECRET: optionalString,
  /** `development`: only Threads testers of the app can connect. */
  THREADS_APP_REVIEW: approval('development'),

  /** X is off unless switched on (paid API; owner's decision). */
  X_ENABLED: bool,
  X_CLIENT_ID: optionalString,
  X_CLIENT_SECRET: optionalString,

  /** Shown on /legal/* pages (the privacy policy, terms and data-deletion pages). */
  LEGAL_ENTITY_NAME: z.string().min(1).max(200).default('Growistan Ventures'),
  /** Contact address on the legal pages; without it they point to growistan.com. */
  LEGAL_CONTACT_EMAIL: z
    .string()
    .email()
    .optional()
    .or(z.literal('').transform(() => undefined)),

  /** Engage the global kill switch from the environment (cannot be cleared by Claude). */
  GLOBAL_KILL_SWITCH: bool,
  /** Enables the `mock` platform for demos and end-to-end tests. Never in production. */
  ENABLE_MOCK_PLATFORM: bool,

  MCP_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(120),
  /** Per client IP, before any authentication or database work: every public endpoint. */
  IP_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(300),
  /** Per client IP on sign-in, token, registration, connect and approval endpoints. */
  IP_AUTH_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(30),
  WORKER_POLL_MS: z.coerce.number().int().min(250).default(5000),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
  /** Video conversions run at the same time (each uses VIDEO_THREADS cores). */
  VIDEO_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(1),
  VIDEO_THREADS: z.coerce.number().int().min(1).max(16).default(2),
  /** Wall-clock limit for one conversion; the process is killed after it. */
  VIDEO_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(10_000)
    .default(25 * 60_000),
  /** Address-space limit for ffmpeg (prlimit --as). */
  VIDEO_MEMORY_MB: z.coerce.number().int().min(256).default(4096),
  /** Scratch directory for conversions (deleted after each job). Default: the OS temp dir. */
  VIDEO_TMP_DIR: optionalString,
  /** Chromium for render_graphic. Default: Playwright's browser (PLAYWRIGHT_BROWSERS_PATH). */
  GRAPHICS_CHROMIUM_PATH: optionalString,
  /** Chromium's own OS sandbox; needs unprivileged user namespaces in the container. */
  GRAPHICS_SANDBOX: bool,
  GRAPHICS_TIMEOUT_MS: z.coerce.number().int().min(2000).default(20_000),
  GRAPHICS_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(2),

  SMTP_URL: optionalString,
  ALERT_EMAIL_TO: optionalString,
  ALERT_EMAIL_FROM: z.string().default('alerts@growistan.com'),
  /** Sender of emails to people (approval links). Default: ALERT_EMAIL_FROM. */
  MAIL_FROM: optionalString,

  /** Bearer token for GET /metrics (Prometheus). Unset: /metrics answers 404. */
  METRICS_TOKEN: optionalString.refine((v) => v === undefined || v.length >= 24, {
    message: 'METRICS_TOKEN must be at least 24 characters.',
  }),
  /** Daily ops email to ALERT_EMAIL_TO at this local hour (0–23) in OPS_TIMEZONE; -1 turns it off. */
  OPS_EMAIL_HOUR: z.coerce.number().int().min(-1).max(23).default(8),
  OPS_TIMEZONE: z.string().default('Asia/Karachi'),
});

export type Config = z.infer<typeof EnvSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid environment configuration:\n${issues.join('\n')}`);
  }
  const cfg = parsed.data;
  // Everything secret in the config is scrubbed from any text that leaves the process.
  for (const s of [
    cfg.SESSION_SECRET,
    cfg.GOOGLE_CLIENT_SECRET,
    cfg.S3_SECRET_ACCESS_KEY,
    cfg.META_APP_SECRET,
    cfg.LINKEDIN_CLIENT_SECRET,
    cfg.LINKEDIN_ORG_CLIENT_SECRET,
    cfg.TIKTOK_CLIENT_SECRET,
    cfg.PINTEREST_APP_SECRET,
    cfg.THREADS_APP_SECRET,
    cfg.X_CLIENT_SECRET,
    urlPassword(cfg.DATABASE_URL),
    urlPassword(cfg.REDIS_URL),
    ...cfg.ENCRYPTION_KEYS.split(',').map((p) => p.slice(p.indexOf(':') + 1).trim()),
  ])
    registerSecret(s);
  if (cfg.NODE_ENV === 'production') {
    if (cfg.ENABLE_MOCK_PLATFORM)
      throw new Error('ENABLE_MOCK_PLATFORM must be false in production.');
    if (!cfg.PUBLIC_BASE_URL.startsWith('https://')) {
      throw new Error('PUBLIC_BASE_URL must be https:// in production.');
    }
    if (cfg.ALLOWED_GOOGLE_EMAILS.length === 0) {
      throw new Error('ALLOWED_GOOGLE_EMAILS must list at least one approver in production.');
    }
  }
  return cfg;
}

/** The MCP resource URL. Must equal what the user types into Claude, exactly. */
export function mcpResourceUrl(cfg: Pick<Config, 'PUBLIC_BASE_URL'>): string {
  return `${cfg.PUBLIC_BASE_URL}/mcp`;
}
