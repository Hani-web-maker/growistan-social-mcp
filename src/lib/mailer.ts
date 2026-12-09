import nodemailer from 'nodemailer';
import type { Config } from '../config.js';

export interface Mail {
  to: string[];
  subject: string;
  text: string;
}

/** Sends one message; throws on failure. Absent when SMTP_URL is not set. */
export type Mailer = (m: Mail) => Promise<void>;

/** SMTP mailer for messages to people (approval links). Error alerts use lib/alerts.ts. */
export function createMailer(cfg: Config): Mailer | undefined {
  if (!cfg.SMTP_URL) return undefined;
  const transport = nodemailer.createTransport(cfg.SMTP_URL);
  return async (m) => {
    await transport.sendMail({
      from: cfg.MAIL_FROM ?? cfg.ALERT_EMAIL_FROM,
      to: m.to,
      subject: m.subject,
      text: m.text,
    });
  };
}
