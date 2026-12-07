import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fakeFetch, json } from '../test-helpers';
import type { Profile } from '../types';
import { AyrshareClient } from './ayrshare';
import { LinkedInClient, toLittleText } from './linkedin';
import { MetaClient } from './meta';
import { PublishError } from './types';

const cfg = { appId: 'app', appSecret: 'shh', graphVersion: 'v24.0' };
const page: Profile = {
  id: 'p',
  platform: 'facebook',
  name: 'Page',
  remoteId: '111',
  connectedAt: '',
};
const ig: Profile = {
  id: 'i',
  platform: 'instagram',
  name: '@shop',
  remoteId: '222',
  connectedAt: '',
};

function tmpImage(): string {
  const dir = mkdtempSync(join(tmpdir(), 'img-'));
  const path = join(dir, 'a.jpg');
  writeFileSync(path, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  return path;
}

describe('Meta: Facebook', () => {
  it('uploads a photo to the Page and returns the post URL', async () => {
    const f = fakeFetch([
      (u) => (u.endsWith('/111/photos') ? json({ id: 'ph1', post_id: '111_999' }) : undefined),
    ]);
    const client = new MetaClient(cfg, f);
    const path = tmpImage();
    const r = await client.publishFacebook({
      profile: page,
      token: 'tok',
      text: 'Hi',
      media: { path, igPath: path },
    });
    expect(r).toEqual({ remoteId: '111_999', postUrl: 'https://www.facebook.com/111_999' });
    expect(f.calls[0]!.url).toBe('https://graph.facebook.com/v24.0/111/photos');
    const body = f.calls[0]!.init!.body as FormData;
    expect(body.get('caption')).toBe('Hi');
    expect(body.get('source')).toBeInstanceOf(Blob);
  });

  it('posts text to the feed', async () => {
    const f = fakeFetch([(u) => (u.endsWith('/111/feed') ? json({ id: '111_5' }) : undefined)]);
    const r = await new MetaClient(cfg, f).publishFacebook({
      profile: page,
      token: 'tok',
      text: 'Text only',
    });
    expect(r.remoteId).toBe('111_5');
    expect(String(f.calls[0]!.init!.body)).toContain('message=Text+only');
  });

  it('treats an expired token as permanent and says to reconnect', async () => {
    const f = fakeFetch([
      () => json({ error: { message: 'Session has expired', code: 190 } }, 400),
    ]);
    const err = await new MetaClient(cfg, f)
      .publishFacebook({ profile: page, token: 'tok', text: 'x' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PublishError);
    expect((err as PublishError).retryable).toBe(false);
    expect((err as PublishError).message).toMatch(/reconnect/);
  });

  it('retries on rate limits', async () => {
    const f = fakeFetch([() => json({ error: { message: 'Too many calls', code: 4 } }, 400)]);
    const err = await new MetaClient(cfg, f)
      .publishFacebook({ profile: page, token: 'tok', text: 'x' })
      .catch((e: unknown) => e);
    expect((err as PublishError).retryable).toBe(true);
  });
});

describe('Meta: Instagram', () => {
  it('creates a container, waits for FINISHED, publishes, and reads the permalink', async () => {
    let polls = 0;
    const f = fakeFetch([
      (u, i) => (u.endsWith('/222/media') && i?.method === 'POST' ? json({ id: 'c1' }) : undefined),
      (u) => {
        if (!u.includes('/c1?')) return undefined;
        polls += 1;
        return json({ status_code: polls < 2 ? 'IN_PROGRESS' : 'FINISHED' });
      },
      (u) => (u.endsWith('/222/media_publish') ? json({ id: 'm1' }) : undefined),
      (u) =>
        u.includes('/m1?') ? json({ permalink: 'https://www.instagram.com/p/abc/' }) : undefined,
    ]);
    const client = new MetaClient(cfg, f, async () => {});
    const r = await client.publishInstagram({
      profile: ig,
      token: 'tok',
      text: 'Caption',
      media: { path: 'x', igPath: 'x', igPublicUrl: 'https://tunnel.example/media/a.jpg' },
    });
    expect(r).toEqual({ remoteId: 'm1', postUrl: 'https://www.instagram.com/p/abc/' });
    expect(String(f.calls[0]!.init!.body)).toContain(
      'image_url=https%3A%2F%2Ftunnel.example%2Fmedia%2Fa.jpg',
    );
    expect(polls).toBe(2);
  });

  it('refuses without a public image URL, with a clear fix', async () => {
    const err = await new MetaClient(cfg, fakeFetch([]))
      .publishInstagram({ profile: ig, token: 'tok', text: 'x', media: { path: 'x', igPath: 'x' } })
      .catch((e: unknown) => e);
    expect((err as PublishError).message).toMatch(/PUBLIC_BASE_URL/);
    expect((err as PublishError).retryable).toBe(false);
  });

  it('lists Pages with their Instagram accounts across pages of results', async () => {
    const f = fakeFetch([
      (u) =>
        u.includes('/me/accounts') && !u.includes('after=')
          ? json({
              data: [
                {
                  id: '1',
                  name: 'A',
                  access_token: 't1',
                  instagram_business_account: { id: '9', username: 'a_ig' },
                },
              ],
              paging: { next: 'https://graph.facebook.com/v24.0/me/accounts?after=x' },
            })
          : undefined,
      (u) =>
        u.includes('after=x')
          ? json({ data: [{ id: '2', name: 'B', access_token: 't2' }] })
          : undefined,
    ]);
    const pages = await new MetaClient(cfg, f).listPages('user');
    expect(pages).toEqual([
      { id: '1', name: 'A', accessToken: 't1', instagram: { id: '9', username: 'a_ig' } },
      { id: '2', name: 'B', accessToken: 't2' },
    ]);
  });
});

describe('LinkedIn', () => {
  const li = { clientId: 'c', clientSecret: 's', apiVersion: '202606' };
  const person: Profile = {
    id: 'l',
    platform: 'linkedin',
    name: 'Me',
    remoteId: 'urn:li:person:abc',
    connectedAt: '',
  };

  it('escapes reserved characters and keeps hashtags clickable', () => {
    expect(toLittleText('Call (24/7) #Plumbing @ home')).toBe(
      'Call \\(24/7\\) {hashtag|\\#|Plumbing} \\@ home',
    );
  });

  it('uploads the image, then creates the post with the version header', async () => {
    const f = fakeFetch([
      (u) =>
        u.includes('/rest/images?action=initializeUpload')
          ? json({
              value: { uploadUrl: 'https://upload.linkedin.example/u1', image: 'urn:li:image:1' },
            })
          : undefined,
      (u) =>
        u === 'https://upload.linkedin.example/u1'
          ? new Response(null, { status: 201 })
          : undefined,
      (u) =>
        u.endsWith('/rest/posts')
          ? new Response(null, { status: 201, headers: { 'x-restli-id': 'urn:li:share:7' } })
          : undefined,
    ]);
    const path = tmpImage();
    const r = await new LinkedInClient(li, f).publish({
      profile: person,
      token: 'tok',
      text: 'Hi',
      media: { path, igPath: path },
    });
    expect(r).toEqual({
      remoteId: 'urn:li:share:7',
      postUrl: 'https://www.linkedin.com/feed/update/urn:li:share:7/',
    });
    const postCall = f.calls[2]!;
    expect((postCall.init!.headers as Record<string, string>)['LinkedIn-Version']).toBe('202606');
    const body = JSON.parse(String(postCall.init!.body)) as Record<string, unknown>;
    expect(body.author).toBe('urn:li:person:abc');
    expect(body.content).toEqual({ media: { id: 'urn:li:image:1' } });
  });

  it('points at the version setting when LinkedIn rejects the version', async () => {
    const f = fakeFetch([() => json({ message: 'Requested version 202606 is not active' }, 426)]);
    const err = await new LinkedInClient(li, f)
      .publish({ profile: person, token: 'tok', text: 'x' })
      .catch((e: unknown) => e);
    expect((err as PublishError).message).toMatch(/LINKEDIN_API_VERSION/);
  });
});

describe('Ayrshare', () => {
  const ayr: Profile = {
    id: 'a',
    platform: 'ayrshare',
    name: 'Ayrshare · tiktok',
    remoteId: 'linkedin',
    connectedAt: '',
  };

  it('posts to the one platform and returns its URL', async () => {
    const f = fakeFetch([
      (u) =>
        u.endsWith('/api/post')
          ? json({
              status: 'success',
              postIds: [{ platform: 'linkedin', id: 'x1', postUrl: 'https://lnkd.in/x1' }],
            })
          : undefined,
    ]);
    const r = await new AyrshareClient({ apiKey: 'k' }, f).publish({ profile: ayr, text: 'Hello' });
    expect(r).toEqual({ remoteId: 'x1', postUrl: 'https://lnkd.in/x1' });
    expect(JSON.parse(String(f.calls[0]!.init!.body))).toEqual({
      post: 'Hello',
      platforms: ['linkedin'],
    });
  });

  it('surfaces Ayrshare error messages', async () => {
    const f = fakeFetch([
      () => json({ status: 'error', errors: [{ message: 'Duplicate post' }] }, 400),
    ]);
    const err = await new AyrshareClient({ apiKey: 'k' }, f)
      .publish({ profile: ayr, text: 'x' })
      .catch((e: unknown) => e);
    expect((err as PublishError).message).toMatch(/Duplicate post/);
    expect((err as PublishError).retryable).toBe(false);
  });
});
