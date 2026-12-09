/** SSRF-safe download and the S3 storage layer, against in-process HTTP servers (no network). */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { isPublicAddress, safeFetch } from '../../src/media/safe-fetch.js';
import { MemoryStorage, S3Storage } from '../../src/media/storage.js';
import { testEnv } from '../helpers.js';

function serve(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; base: string }> {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    });
  });
}

describe('isPublicAddress', () => {
  it.each([
    ['8.8.8.8', true],
    ['1.1.1.1', true],
    ['2606:4700:4700::1111', true],
    ['127.0.0.1', false],
    ['10.1.2.3', false],
    ['172.20.0.1', false],
    ['192.168.1.1', false],
    ['169.254.169.254', false], // cloud metadata
    ['100.64.0.1', false],
    ['0.0.0.0', false],
    ['::1', false],
    ['fe80::1', false],
    ['fd00::1', false],
    ['::ffff:127.0.0.1', false],
    ['::ffff:8.8.8.8', true],
    ['::ffff:7f00:1', false],
    ['not-an-ip', false],
  ])('%s → %s', (ip, expected) => {
    expect(isPublicAddress(ip)).toBe(expected);
  });
});

describe('safeFetch', () => {
  let srv: { server: Server; base: string };
  beforeAll(async () => {
    srv = await serve((req, res) => {
      if (req.url === '/ok') {
        res.writeHead(200, { 'content-type': 'image/jpeg' });
        res.end(Buffer.alloc(1000, 1));
      } else if (req.url === '/big') {
        res.writeHead(200, { 'content-length': '999999' });
        res.end(Buffer.alloc(999999));
      } else if (req.url === '/stream-big') {
        res.writeHead(200);
        res.write(Buffer.alloc(3000));
        res.end(Buffer.alloc(3000));
      } else if (req.url?.startsWith('/redirect/')) {
        const n = Number(req.url.split('/')[2]);
        res.writeHead(302, { location: n > 0 ? `/redirect/${n - 1}` : '/ok' });
        res.end();
      } else if (req.url === '/to-metadata') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' });
        res.end();
      } else if (req.url === '/no-location') {
        res.writeHead(302);
        res.end();
      } else if (req.url === '/slow') {
        setTimeout(() => res.end('late'), 2000);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
  });
  afterAll(() => new Promise<void>((r) => srv.server.close(() => r())));
  const local = { maxBytes: 5000, allowHttp: true, allowPrivate: true };

  it('downloads and reports the content type', async () => {
    const r = await safeFetch(`${srv.base}/ok`, local);
    expect(r.body.length).toBe(1000);
    expect(r.contentType).toBe('image/jpeg');
  });

  it('blocks private addresses by default (including 127.0.0.1)', async () => {
    await expect(
      safeFetch(`${srv.base}/ok`, { maxBytes: 5000, allowHttp: true }),
    ).rejects.toMatchObject({ code: 'url_blocked' });
  });

  it('blocks hostnames that resolve to private addresses (DNS rebinding guard)', async () => {
    await expect(
      safeFetch('https://innocent.example/x', {
        maxBytes: 10,
        resolve: async () => ['8.8.8.8', '10.0.0.5'],
      }),
    ).rejects.toMatchObject({ code: 'url_blocked' });
    await expect(
      safeFetch('https://nothing.example/x', { maxBytes: 10, resolve: async () => [] }),
    ).rejects.toMatchObject({
      code: 'url_unresolvable',
    });
  });

  it('re-checks every redirect hop', async () => {
    await expect(
      safeFetch(`${srv.base}/to-metadata`, {
        maxBytes: 5000,
        allowHttp: true,
        resolve: async () => ['127.0.0.1'],
        allowPrivate: false,
      }),
    ).rejects.toMatchObject({ code: 'url_blocked' });
  });

  it('follows up to 3 redirects, not more', async () => {
    expect((await safeFetch(`${srv.base}/redirect/2`, local)).finalUrl).toBe(`${srv.base}/ok`);
    await expect(safeFetch(`${srv.base}/redirect/5`, local)).rejects.toMatchObject({
      code: 'url_too_many_redirects',
    });
    await expect(safeFetch(`${srv.base}/no-location`, local)).rejects.toMatchObject({
      code: 'url_bad_redirect',
    });
  });

  it('caps size by header and while streaming', async () => {
    await expect(safeFetch(`${srv.base}/big`, local)).rejects.toMatchObject({
      code: 'media_too_large',
    });
    await expect(safeFetch(`${srv.base}/stream-big`, local)).rejects.toMatchObject({
      code: 'media_too_large',
    });
  });

  it('times out', async () => {
    await expect(safeFetch(`${srv.base}/slow`, { ...local, timeoutMs: 200 })).rejects.toMatchObject(
      { code: 'url_timeout' },
    );
  });

  it('reports HTTP errors and bad URLs', async () => {
    await expect(safeFetch(`${srv.base}/missing`, local)).rejects.toMatchObject({
      code: 'url_http_error',
    });
    await expect(safeFetch('not a url', local)).rejects.toMatchObject({ code: 'url_invalid' });
    await expect(safeFetch('ftp://x.example/a', local)).rejects.toMatchObject({
      code: 'url_invalid',
    });
    await expect(safeFetch(`${srv.base}/ok`, { maxBytes: 10 })).rejects.toMatchObject({
      code: 'url_invalid',
    }); // http not allowed
    await expect(safeFetch('https://user:pw@x.example/a', local)).rejects.toMatchObject({
      code: 'url_invalid',
    });
  });

  it('reports connection failures', async () => {
    await expect(safeFetch('http://127.0.0.1:1/x', local)).rejects.toMatchObject({
      code: 'url_fetch_failed',
    });
  });
});

describe('S3Storage (path-style, S3-compatible)', () => {
  const objects = new Map<string, { body: Buffer; type: string; cache?: string }>();
  let srv: { server: Server; base: string };
  beforeAll(async () => {
    srv = await serve((req, res) => {
      const key = decodeURIComponent(new URL(req.url!, 'http://x').pathname);
      expect(req.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=test-key\//);
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (req.method === 'PUT') {
          objects.set(key, {
            body: Buffer.concat(chunks),
            type: String(req.headers['content-type']),
            cache: req.headers['cache-control'],
          });
          res.writeHead(200, { etag: '"e"' });
          return res.end();
        }
        if (req.method === 'HEAD') {
          res.writeHead(key === '/private-bucket' || key === '/private-bucket/' ? 200 : 404);
          return res.end();
        }
        if (req.method === 'DELETE') {
          objects.delete(key);
          res.writeHead(204);
          return res.end();
        }
        const o = objects.get(key);
        if (!o) {
          res.writeHead(404, { 'content-type': 'application/xml' });
          return res.end('<Error><Code>NoSuchKey</Code></Error>');
        }
        res.writeHead(200, { 'content-type': o.type, 'content-length': String(o.body.length) });
        res.end(o.body);
      });
    });
  });
  afterAll(() => new Promise<void>((r) => srv.server.close(() => r())));

  const storage = () =>
    new S3Storage(
      loadConfig(
        testEnv({
          S3_ENDPOINT: srv.base,
          S3_ACCESS_KEY_ID: 'test-key',
          S3_SECRET_ACCESS_KEY: 'test-secret',
          S3_FORCE_PATH_STYLE: 'true',
          S3_BUCKET_PRIVATE: 'private-bucket',
          S3_BUCKET_PUBLIC: 'public-bucket',
          MEDIA_PUBLIC_BASE_URL: 'https://media.example',
        }),
      ),
    );

  it('stores private and public objects in their buckets', async () => {
    const s = storage();
    await s.putPrivate('a/orig.jpg', Buffer.from('original'), 'image/jpeg');
    const url = await s.putPublic('b/r.jpg', Buffer.from('rendition'), 'image/jpeg');
    expect(url).toBe('https://media.example/b/r.jpg');
    expect(objects.get('/private-bucket/a/orig.jpg')?.body.toString()).toBe('original');
    expect(objects.get('/public-bucket/b/r.jpg')?.cache).toContain('immutable');
    expect((await s.getPrivate('a/orig.jpg')).toString()).toBe('original');
    expect((await s.getPublic('b/r.jpg')).toString()).toBe('rendition');
    await s.deletePublic('b/r.jpg');
    expect(objects.has('/public-bucket/b/r.jpg')).toBe(false);
    await expect(s.getPublic('b/r.jpg')).rejects.toThrow();
  });

  it('reports health from the private bucket', async () => {
    expect(await storage().healthy()).toBe(true);
    const bad = new S3Storage(
      loadConfig(
        testEnv({
          S3_ENDPOINT: srv.base,
          S3_ACCESS_KEY_ID: 'test-key',
          S3_SECRET_ACCESS_KEY: 's',
          S3_FORCE_PATH_STYLE: 'true',
          S3_BUCKET_PRIVATE: 'nope',
        }),
      ),
    );
    expect(await bad.healthy()).toBe(false);
  });

  it('requires credentials', () => {
    expect(() => new S3Storage(loadConfig(testEnv({ S3_ENDPOINT: srv.base })))).toThrow(/required/);
  });
});

describe('MemoryStorage', () => {
  it('round-trips and reports missing keys', async () => {
    const m = new MemoryStorage('https://m.test');
    await m.putPrivate('k', Buffer.from('x'), 'text/plain');
    expect((await m.getPrivate('k')).toString()).toBe('x');
    expect(await m.putPublic('p', Buffer.from('y'), 'text/plain')).toBe('https://m.test/p');
    await m.deletePublic('p');
    await expect(m.getPublic('p')).rejects.toThrow();
    await expect(m.getPrivate('none')).rejects.toThrow();
    expect(await m.healthy()).toBe(true);
  });
});
