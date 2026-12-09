/**
 * SSRF gate for URLs a platform hands back (upload URLs, pagination links): every adapter that
 * follows one refuses a host outside that platform's domains and never calls it.
 */
import { describe, expect, it } from 'vitest';
import { LinkedInAdapter } from '../../src/adapters/linkedin.js';
import { PinterestAdapter } from '../../src/adapters/pinterest.js';
import { TikTokAdapter } from '../../src/adapters/tiktok.js';
import { TRUSTED_HOSTS, trustedUrl } from '../../src/adapters/trusted-url.js';
import { YouTubeAdapter } from '../../src/adapters/youtube.js';
import { MetaConnect } from '../../src/connect/platforms.js';
import { image, rejection, request, video } from '../adapter-req.js';
import { fixture, type Call } from '../fake-fetch.js';

/** Addresses a hostile or broken response might hand back. */
const HOSTILE = [
  'http://169.254.169.254/latest/meta-data/',
  'https://169.254.169.254/u/1',
  'https://127.0.0.1/u/1',
  'https://[::1]/u/1',
  'https://localhost/u/1',
  'https://postgres:5432/u/1',
  'https://evil.example/u/1',
  'file:///etc/passwd',
  'gopher://redis:6379/_FLUSHALL',
];

const hosts = (calls: Call[]) => calls.map((c) => c.url.hostname);

describe('trustedUrl', () => {
  it('accepts the platform domains and their subdomains over https only', () => {
    expect(trustedUrl('https://www.linkedin.com/dms-uploads/x', TRUSTED_HOSTS.linkedin, 't')).toBe(
      'https://www.linkedin.com/dms-uploads/x',
    );
    expect(trustedUrl('https://linkedin.com/x', TRUSTED_HOSTS.linkedin, 't')).toBeTruthy();
    expect(trustedUrl('https://open-upload.tiktokapis.com/u', TRUSTED_HOSTS.tiktok, 't')).toBe(
      'https://open-upload.tiktokapis.com/u',
    );
    expect(
      trustedUrl('https://www.googleapis.com:443/upload?id=1', TRUSTED_HOSTS.youtube, 't'),
    ).toBe('https://www.googleapis.com/upload?id=1');
    for (const ok of [
      'https://pinterest-media-upload.s3-accelerate.amazonaws.com/',
      'https://pinterest-media-upload.s3.amazonaws.com/',
      'https://pinterest-media-upload.s3.us-east-1.amazonaws.com/',
    ])
      expect(trustedUrl(ok, TRUSTED_HOSTS.pinterest, 't')).toBe(ok);
  });

  it.each([
    ...HOSTILE,
    'http://www.linkedin.com/x', // not https
    'https://www.linkedin.com:8443/x', // another port
    'https://user:pw@www.linkedin.com/x', // credentials in the URL
    'https://linkedin.com.evil.example/x', // suffix trick
    'https://evillinkedin.com/x', // no dot before the domain
    'https://www.linkedin.com@evil.example/x', // userinfo trick
    'not a url',
    '',
  ])('refuses %s', (raw) => {
    expect(() => trustedUrl(raw, TRUSTED_HOSTS.linkedin, 'LinkedIn upload')).toThrow(
      expect.objectContaining({ code: 'untrusted_url', kind: 'invalid' }),
    );
  });

  it('refuses values that are not strings and S3 buckets that are not Pinterest', () => {
    for (const v of [undefined, null, 42, {}, ['https://www.linkedin.com/']])
      expect(() => trustedUrl(v, TRUSTED_HOSTS.linkedin, 'x')).toThrow(/not a URL/);
    for (const v of [
      'https://attacker-bucket.s3.amazonaws.com/',
      'https://pinterest-media-upload.s3.amazonaws.com.evil.example/',
      'https://xpinterest-media-upload.s3.amazonaws.com/',
    ])
      expect(() => trustedUrl(v, TRUSTED_HOSTS.pinterest, 'x')).toThrow(/outside its own domains/);
  });
});

describe('adapters never follow an untrusted upload or paging URL', () => {
  it.each(HOSTILE)('TikTok upload_url %s', async (bad) => {
    const ok = (data: Record<string, unknown>) => ({ data, error: { code: 'ok', message: '' } });
    const { calls, fetchFn } = fixture([
      [
        'POST /v2/post/publish/creator_info/query/',
        () =>
          ok({
            privacy_level_options: ['SELF_ONLY'],
            max_video_post_duration_sec: 180,
          }),
      ],
      ['POST /v2/post/publish/video/init/', () => ok({ publish_id: 'p1', upload_url: bad })],
    ]);
    const e = await rejection(
      new TikTokAdapter(fetchFn, () => false).publish(
        request({ caption: 'x', privacy: 'private' }, [video(1024)]),
      ),
    );
    expect(e.code).toBe('untrusted_url');
    expect(hosts(calls).every((h) => h.endsWith('tiktokapis.com'))).toBe(true);
  });

  it('TikTok refuses an untrusted upload_url saved in the checkpoint', async () => {
    const ok = (data: Record<string, unknown>) => ({ data, error: { code: 'ok', message: '' } });
    const { calls, fetchFn } = fixture([
      [
        'POST /v2/post/publish/creator_info/query/',
        () => ok({ privacy_level_options: ['SELF_ONLY'], max_video_post_duration_sec: 180 }),
      ],
    ]);
    const r = request({ caption: 'x', privacy: 'private' }, [video(1024)], {
      publish_id: 'p1',
      upload_url: 'https://169.254.169.254/u/1',
      upload_url_at: new Date().toISOString(),
      chunks_done: 0,
      publish_call_at: new Date().toISOString(),
    });
    const e = await rejection(new TikTokAdapter(fetchFn, () => false).publish(r));
    expect(e.code).toBe('untrusted_url');
    expect(hosts(calls)).not.toContain('169.254.169.254');
  });

  it.each(HOSTILE)('YouTube session location %s (our token is never sent there)', async (bad) => {
    const { calls, fetchFn } = fixture([
      [
        'POST /upload/youtube/v3/videos',
        () => new Response('{}', { status: 200, headers: { location: bad } }),
      ],
    ]);
    const r = request({ caption: 'x', privacy: 'public' }, [video(1024)]);
    const e = await rejection(new YouTubeAdapter(fetchFn).publish(r));
    expect(e.code).toBe('untrusted_url');
    expect(calls).toHaveLength(1);
    // A checkpointed session URL is checked again before it is probed.
    const again = request({ caption: 'x' }, [video(1024)], {
      upload_url: bad,
      upload_started_at: new Date().toISOString(),
    });
    expect((await rejection(new YouTubeAdapter(fetchFn).reconcile(again))).code).toBe(
      'untrusted_url',
    );
    expect(calls).toHaveLength(1);
  });

  it.each(HOSTILE)('LinkedIn image uploadUrl %s', async (bad) => {
    const { calls, fetchFn } = fixture([
      ['POST /rest/images', () => ({ value: { uploadUrl: bad, image: 'urn:li:image:1' } })],
    ]);
    const a = new LinkedInAdapter('202609', fetchFn);
    const e = await rejection(
      a.publish(request({ caption: 'x' }, [image(0)], {}, { remoteId: 'urn:li:person:1' })),
    );
    expect(e.code).toBe('untrusted_url');
    expect(hosts(calls)).toEqual(['api.linkedin.com']);
  });

  it.each(HOSTILE)('Pinterest video upload_url %s', async (bad) => {
    const { calls, fetchFn } = fixture([
      ['POST /v5/media', () => ({ media_id: 'M1', upload_url: bad, upload_parameters: {} })],
    ]);
    const a = new PinterestAdapter(fetchFn, () => 'https://api.pinterest.com/v5');
    const e = await rejection(
      a.publish(request({ caption: 'x' }, [video(1024)], {}, { remoteId: 'B' })),
    );
    expect(e.code).toBe('untrusted_url');
    expect(hosts(calls)).toEqual(['api.pinterest.com']);
  });

  it.each(HOSTILE)('Meta Page listing paging.next %s (the user token stays home)', async (bad) => {
    const { calls, fetchFn } = fixture([
      [
        'GET /me/accounts',
        () => ({
          data: [{ id: 'P1', name: 'Page', access_token: 'page-token-0001' }],
          paging: { next: bad },
        }),
      ],
    ]);
    const meta = new MetaConnect('app', 'secret', 'v24.0', undefined, fetchFn);
    const e = await rejection(meta.listPages('user-token-0001'));
    expect(e.code).toBe('untrusted_url');
    expect(hosts(calls)).toEqual(['graph.facebook.com']);
  });

  it('Meta follows a genuine next page', async () => {
    let n = 0;
    const { calls, fetchFn } = fixture([
      [
        'GET /me/accounts',
        () =>
          ++n === 1
            ? {
                data: [{ id: 'P1', name: 'One', access_token: 'page-token-0001' }],
                paging: { next: 'https://graph.facebook.com/v24.0/me/accounts?after=abc' },
              }
            : { data: [{ id: 'P2', name: 'Two', access_token: 'page-token-0002' }] },
      ],
    ]);
    const meta = new MetaConnect('app', 'secret', 'v24.0', undefined, fetchFn);
    expect((await meta.listPages('user-token-0001')).map((p) => p.id)).toEqual(['P1', 'P2']);
    expect(calls[1]!.url.searchParams.get('after')).toBe('abc');
  });
});
