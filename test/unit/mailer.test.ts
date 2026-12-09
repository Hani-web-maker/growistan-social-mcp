import { createServer, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { Config } from '../../src/config.js';
import { createMailer } from '../../src/lib/mailer.js';

/** A minimal SMTP server: records the message, or refuses recipients when `refuse` is set. */
function smtpServer(refuse = false): Promise<{ server: Server; port: number; data: string[] }> {
  const data: string[] = [];
  const server = createServer((sock) => {
    let inData = false;
    let buf = '';
    sock.write('220 test ESMTP\r\n');
    sock.on('data', (chunk) => {
      buf += chunk.toString();
      let i: number;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            sock.write('250 queued\r\n');
          } else data.push(line);
          continue;
        }
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === 'EHLO' || cmd === 'HELO') sock.write('250 test\r\n');
        else if (cmd === 'MAIL') sock.write('250 ok\r\n');
        else if (cmd === 'RCPT') sock.write(refuse ? '550 no such user\r\n' : '250 ok\r\n');
        else if (cmd === 'DATA') {
          inData = true;
          sock.write('354 go\r\n');
        } else if (cmd === 'QUIT') {
          sock.write('221 bye\r\n');
          sock.end();
        } else sock.write('250 ok\r\n');
      }
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: typeof addr === 'object' && addr ? addr.port : 0, data });
    }),
  );
}

let open: Server | undefined;
afterEach(() => {
  open?.close();
  open = undefined;
});

const cfg = (over: Partial<Config>) =>
  ({ ALERT_EMAIL_FROM: 'alerts@growistan.com', ...over }) as unknown as Config;

describe('createMailer', () => {
  it('is absent without SMTP_URL', () => {
    expect(createMailer(cfg({}))).toBeUndefined();
  });

  it('sends from MAIL_FROM to every recipient', async () => {
    const s = await smtpServer();
    open = s.server;
    const send = createMailer(
      cfg({
        SMTP_URL: `smtp://127.0.0.1:${s.port}?ignoreTLS=true`,
        MAIL_FROM: 'social@growistan.com',
      }),
    )!;
    await send({
      to: ['a@example.com', 'b@example.com'],
      subject: 'Approve a post',
      text: 'Hello',
    });
    const msg = s.data.join('\n');
    expect(msg).toContain('From: social@growistan.com');
    expect(msg).toContain('To: a@example.com, b@example.com');
    expect(msg).toContain('Subject: Approve a post');
    expect(msg).toContain('Hello');
  });

  it('throws when the server refuses the recipient', async () => {
    const s = await smtpServer(true);
    open = s.server;
    const send = createMailer(cfg({ SMTP_URL: `smtp://127.0.0.1:${s.port}?ignoreTLS=true` }))!;
    await expect(send({ to: ['x@example.com'], subject: 'S', text: 'T' })).rejects.toThrow(
      /no such user|recipients/i,
    );
  });
});
