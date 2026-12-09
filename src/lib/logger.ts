import { pino, type Logger } from 'pino';

/** Field names whose values must never reach a log line. */
const REDACT = [
  'access_token',
  'refresh_token',
  'client_secret',
  'token',
  'authorization',
  'password',
  'code_verifier',
  '*.access_token',
  '*.refresh_token',
  '*.client_secret',
  '*.token',
  '*.authorization',
  'req.headers.authorization',
  'req.headers.cookie',
];

export function createLogger(level: string): Logger {
  return pino({
    level,
    base: { svc: 'growistan-social-mcp' },
    redact: { paths: REDACT, censor: '[redacted]' },
    timestamp: pino.stdTimeFunctions.isoTime,
  });
}

export type { Logger };
