import { pino, type Logger } from 'pino';
import { scrubSecrets } from './secrets.js';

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

export function createLogger(level: string, destination?: pino.DestinationStream): Logger {
  const opts: pino.LoggerOptions = {
    level,
    base: { svc: 'growistan-social-mcp' },
    redact: { paths: REDACT, censor: '[redacted]' },
    timestamp: pino.stdTimeFunctions.isoTime,
    // Value-based scrubbing on top of the key-based redaction above (src/lib/secrets.ts).
    hooks: { streamWrite: scrubSecrets },
  };
  return destination ? pino(opts, destination) : pino(opts);
}

export type { Logger };
