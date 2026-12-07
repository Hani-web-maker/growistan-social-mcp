import nodemailer from 'nodemailer';
import type { Config } from '../config.js';
import type { Logger } from './logger.js';

export type Alerter = (
  subject: string,
  body: string,
  meta?: Record<string, unknown>,
) => Promise<void>;

/** Error alerts: always logged at error level; emailed when SMTP_URL and ALERT_EMAIL_TO are set. */
export function createAlerter(cfg: Config, log: Logger): Alerter {
  const transport =
    cfg.SMTP_URL && cfg.ALERT_EMAIL_TO ? nodemailer.createTransport(cfg.SMTP_URL) : null;
  return async (subject, body, meta) => {
    log.error({ alert: true, ...meta }, `${subject}: ${body}`);
    if (!transport) return;
    try {
      await transport.sendMail({
        from: cfg.ALERT_EMAIL_FROM,
        to: cfg.ALERT_EMAIL_TO,
        subject: `[growistan-social] ${subject}`,
        text: body,
      });
    } catch (err) {
      log.error({ err }, 'alert email failed');
    }
  };
}
