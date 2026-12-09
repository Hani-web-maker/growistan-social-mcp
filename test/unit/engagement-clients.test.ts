/**
 * Engagement clients against fixtures shaped like each platform's documented responses: the
 * request (method, URL, parameters, auth) and how the reply is read, plus error mapping.
 */
import { describe, expect, it } from 'vitest';
import { Graph } from '../../src/adapters/meta/graph.js';
import { AdapterError, type PublishAccount } from '../../src/adapters/types.js';
import {
  FacebookEngagement,
  GbpEngagement,
  InstagramEngagement,
  LinkedInOrgEngagement,
  ThreadsEngagement,
  YouTubeEngagement,
} from '../../src/engagement/clients.js';
import { buildEngagement, engagementSupport } from '../../src/engagement/registry.js';
import { loadConfig } from '../../src/config.js';
import { testEnv } from '../helpers.js';

interface Seen {
  method: string;
  url: URL;
  body: string;
  auth: string | null;
  headers: Headers;
}
function fake(...replies: Array<[number, unknown]>) {
  const seen: Seen[] = [];
  const fetchFn = (async (input: string | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seen.push({
      method: init?.method ?? 'GET',
      url: new URL(String(input)),
      body: init?.body ? String(init.body) : '',
      auth: headers.get('authorization'),
      headers,
    });
    const [status, body] = replies.shift() ?? [500, { error: 'no fixture' }];
    return new Response(body === null ? null : JSON.stringify(body), { status });
  }) as typeof fetch;
  return { fetchFn, seen };
}
const acct = (remoteId: string): PublishAccount => ({ id: 'a1', remoteId, token: 'tok', meta: {} });

describe('Facebook', () => {
  it('lists comments with author, parent and hidden state; marks the page’s own', async () => {
    const { fetchFn, seen } = fake([
      200,
      {
        data: [
          {
            id: '9_2',
            message: 'Thanks!',
            from: { id: 'page1', name: 'Brand' },
            created_time: '2026-12-08T10:00:00+0000',
            parent: { id: '9_1' },
            is_hidden: false,
          },
          {
            id: '9_1',
            message: 'Price?',
            from: { id: 'u1', name: 'Ali' },
            created_time: '2026-12-08T09:00:00+0000',
            is_hidden: true,
          },
        ],
      },
    ]);
    const fb = new FacebookEngagement(new Graph('v24.0', fetchFn));
    const out = await fb.listComments(acct('page1'), 'page1_9');
    expect(seen[0]!.url.pathname).toBe('/v24.0/page1_9/comments');
    expect(seen[0]!.url.searchParams.get('filter')).toBe('stream');
    expect(seen[0]!.url.searchParams.get('fields')).toContain('is_hidden');
    expect(seen[0]!.auth).toBe('Bearer tok');
    expect(out).toEqual([
      expect.objectContaining({
        remoteId: '9_2',
        parentRemoteId: '9_1',
        mine: true,
        authorName: 'Brand',
      }),
      expect.objectContaining({
        remoteId: '9_1',
        parentRemoteId: null,
        mine: false,
        hidden: true,
        text: 'Price?',
      }),
    ]);
    expect(out[1]!.createdAt.toISOString()).toBe('2026-12-08T09:00:00.000Z');
  });
  it('replies and hides through the comment edge', async () => {
    const { fetchFn, seen } = fake([200, { id: '9_3' }], [200, { success: true }]);
    const fb = new FacebookEngagement(new Graph('v24.0', fetchFn));
    expect(await fb.replyToComment(acct('page1'), { remoteId: '9_1' }, 'Hi Ali')).toBe('9_3');
    await fb.hideComment(acct('page1'), '9_1', true);
    expect(seen.map((s) => [s.method, s.url.pathname, s.body])).toEqual([
      ['POST', '/v24.0/9_1/comments', 'message=Hi+Ali'],
      ['POST', '/v24.0/9_1', 'is_hidden=true'],
    ]);
  });
  it('maps a missing permission to a reconnect error', async () => {
    const { fetchFn } = fake([
      403,
      { error: { message: '(#200) Requires pages_manage_engagement', code: 200 } },
    ]);
    const fb = new FacebookEngagement(new Graph('v24.0', fetchFn));
    const err = await fb.hideComment(acct('p'), 'c', true).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AdapterError);
    expect((err as AdapterError).needsReconnect).toBe(true);
  });
});

describe('Instagram', () => {
  it('lists comments and their replies, newest first', async () => {
    const { fetchFn, seen } = fake([
      200,
      {
        data: [
          {
            id: '17_1',
            text: 'Love it',
            username: 'sara',
            timestamp: '2026-12-08T09:00:00+0000',
            hidden: false,
            from: { id: 'u9', username: 'sara' },
            replies: {
              data: [
                {
                  id: '17_2',
                  text: 'Thank you!',
                  username: 'brand',
                  timestamp: '2026-12-08T11:00:00+0000',
                  from: { id: 'ig1', username: 'brand' },
                },
              ],
            },
          },
        ],
      },
    ]);
    const ig = new InstagramEngagement(new Graph('v24.0', fetchFn));
    const out = await ig.listComments(acct('ig1'), 'media1');
    expect(seen[0]!.url.pathname).toBe('/v24.0/media1/comments');
    expect(seen[0]!.url.searchParams.get('fields')).toContain('replies{');
    expect(out.map((c) => [c.remoteId, c.parentRemoteId, c.mine, c.authorName])).toEqual([
      ['17_2', '17_1', true, 'brand'],
      ['17_1', null, false, 'sara'],
    ]);
  });
  it('replies on /replies and hides with hide=true', async () => {
    const { fetchFn, seen } = fake([200, { id: '17_9' }], [200, { success: true }]);
    const ig = new InstagramEngagement(new Graph('v24.0', fetchFn));
    expect(await ig.replyToComment(acct('ig1'), { remoteId: '17_1' }, 'Thanks')).toBe('17_9');
    await ig.hideComment(acct('ig1'), '17_1', false);
    expect(seen.map((s) => [s.url.pathname, s.body])).toEqual([
      ['/v24.0/17_1/replies', 'message=Thanks'],
      ['/v24.0/17_1', 'hide=false'],
    ]);
  });
});

describe('Threads', () => {
  it('reads the conversation; a reply to the post itself is top-level', async () => {
    const { fetchFn, seen } = fake([
      200,
      {
        data: [
          {
            id: 'r1',
            text: 'Where?',
            username: 'x',
            timestamp: '2026-12-08T09:00:00+0000',
            hide_status: 'NOT_HUSHED',
            is_reply_owned_by_me: false,
            replied_to: { id: 'm1' },
          },
          {
            id: 'r2',
            text: 'Lahore',
            username: 'brand',
            timestamp: '2026-12-08T10:00:00+0000',
            hide_status: 'NOT_HUSHED',
            is_reply_owned_by_me: true,
            replied_to: { id: 'r1' },
          },
          {
            id: 'r3',
            text: 'spam',
            username: 'y',
            timestamp: '2026-12-08T10:00:00+0000',
            hide_status: 'HIDDEN',
          },
        ],
      },
    ]);
    const th = new ThreadsEngagement(fetchFn);
    const out = await th.listComments(acct('th1'), 'm1');
    expect(seen[0]!.url.href).toContain('https://graph.threads.com/v1.0/m1/conversation');
    expect(out.map((c) => [c.remoteId, c.parentRemoteId, c.mine, c.hidden])).toEqual([
      ['r1', null, false, false],
      ['r2', 'r1', true, false],
      ['r3', null, false, true],
    ]);
  });
  it('replies with a container then publish, and hides with manage_reply', async () => {
    const { fetchFn, seen } = fake(
      [200, { id: 'cont1' }],
      [200, { id: 'pub1' }],
      [200, { success: true }],
    );
    const th = new ThreadsEngagement(fetchFn);
    expect(await th.replyToComment(acct('th1'), { remoteId: 'r1' }, 'In Lahore')).toBe('pub1');
    await th.hideComment(acct('th1'), 'r3', true);
    expect(seen.map((s) => [s.method, s.url.pathname, s.body])).toEqual([
      ['POST', '/v1.0/me/threads', 'media_type=TEXT&text=In+Lahore&reply_to_id=r1'],
      ['POST', '/v1.0/me/threads_publish', 'creation_id=cont1'],
      ['POST', '/v1.0/r3/manage_reply', 'hide=true'],
    ]);
  });
  it('a container without an id is a retryable unclear outcome', async () => {
    const th = new ThreadsEngagement(fake([200, {}]).fetchFn);
    const err = await th.replyToComment(acct('t'), { remoteId: 'r' }, 'x').catch((e: unknown) => e);
    expect((err as AdapterError).kind).toBe('retryable');
  });
});

describe('YouTube', () => {
  it('lists comment threads and replies, marking the channel’s own', async () => {
    const { fetchFn, seen } = fake([
      200,
      {
        items: [
          {
            snippet: {
              topLevelComment: {
                id: 'yt1',
                snippet: {
                  textOriginal: 'Nice video',
                  authorDisplayName: 'Bilal',
                  authorChannelId: { value: 'UCx' },
                  publishedAt: '2026-12-08T09:00:00Z',
                },
              },
            },
            replies: {
              comments: [
                {
                  id: 'yt1.r',
                  snippet: {
                    textOriginal: 'Thanks!',
                    authorDisplayName: 'Brand',
                    authorChannelId: { value: 'UCbrand' },
                    publishedAt: '2026-12-08T10:00:00Z',
                  },
                },
              ],
            },
          },
        ],
      },
    ]);
    const yt = new YouTubeEngagement(fetchFn);
    const out = await yt.listComments(acct('UCbrand'), 'vid1');
    expect(seen[0]!.url.pathname).toBe('/youtube/v3/commentThreads');
    expect(Object.fromEntries(seen[0]!.url.searchParams)).toMatchObject({
      part: 'snippet,replies',
      videoId: 'vid1',
      order: 'time',
    });
    expect(out.map((c) => [c.remoteId, c.parentRemoteId, c.mine])).toEqual([
      ['yt1', null, false],
      ['yt1.r', 'yt1', true],
    ]);
  });
  it('replies with comments.insert and hides with setModerationStatus', async () => {
    const { fetchFn, seen } = fake([200, { id: 'yt1.r2' }], [204, null]);
    const yt = new YouTubeEngagement(fetchFn);
    expect(await yt.replyToComment(acct('UC'), { remoteId: 'yt1' }, 'Thank you')).toBe('yt1.r2');
    await yt.hideComment(acct('UC'), 'yt1', true);
    expect(JSON.parse(seen[0]!.body)).toEqual({
      snippet: { parentId: 'yt1', textOriginal: 'Thank you' },
    });
    expect(seen[1]!.url.searchParams.get('moderationStatus')).toBe('rejected');
  });
  it('maps 429 to rate_limited and 401 to auth', async () => {
    const yt = new YouTubeEngagement(
      fake([429, { error: { message: 'quota' } }], [401, { error: { message: 'bad token' } }])
        .fetchFn,
    );
    expect(
      ((await yt.listComments(acct('U'), 'v').catch((e: unknown) => e)) as AdapterError).kind,
    ).toBe('rate_limited');
    expect(
      ((await yt.listComments(acct('U'), 'v').catch((e: unknown) => e)) as AdapterError).kind,
    ).toBe('auth');
  });
});

describe('Google Business Profile', () => {
  it('lists reviews with star ratings and existing replies', async () => {
    const { fetchFn, seen } = fake([
      200,
      {
        reviews: [
          {
            reviewId: 'rv1',
            reviewer: { displayName: 'Hina' },
            starRating: 'TWO',
            comment: 'Late',
            createTime: '2026-12-08T09:00:00Z',
          },
          {
            reviewId: 'rv2',
            reviewer: { displayName: 'Omar' },
            starRating: 'FIVE',
            comment: 'Great',
            createTime: '2026-12-07T09:00:00Z',
            reviewReply: { comment: 'Thanks Omar' },
          },
        ],
      },
    ]);
    const gbp = new GbpEngagement(fetchFn);
    const out = await gbp.listReviews(acct('accounts/1/locations/2'));
    expect(seen[0]!.url.href).toContain(
      'https://mybusiness.googleapis.com/v4/accounts/1/locations/2/reviews',
    );
    expect(out.map((r) => [r.remoteId, r.rating, r.replyText])).toEqual([
      ['rv1', 2, null],
      ['rv2', 5, 'Thanks Omar'],
    ]);
  });
  it('replies with PUT …/reply', async () => {
    const { fetchFn, seen } = fake([200, { comment: 'Sorry Hina' }]);
    await new GbpEngagement(fetchFn).replyToReview(
      acct('accounts/1/locations/2'),
      'rv1',
      'Sorry Hina',
    );
    expect(seen[0]!.method).toBe('PUT');
    expect(seen[0]!.url.pathname).toBe('/v4/accounts/1/locations/2/reviews/rv1/reply');
    expect(JSON.parse(seen[0]!.body)).toEqual({ comment: 'Sorry Hina' });
  });
});

describe('LinkedIn company pages', () => {
  it('lists comments with the versioned headers and replies as the organization', async () => {
    const { fetchFn, seen } = fake(
      [
        200,
        {
          elements: [
            {
              $URN: 'urn:li:comment:(urn:li:share:1,5)',
              actor: 'urn:li:person:p',
              message: { text: 'Hiring?' },
              created: { time: 1765184400000 },
            },
          ],
        },
      ],
      [201, { $URN: 'urn:li:comment:(urn:li:share:1,6)' }],
    );
    const li = new LinkedInOrgEngagement('202511', fetchFn);
    const out = await li.listComments(acct('urn:li:organization:9'), 'urn:li:share:1');
    expect(seen[0]!.url.pathname).toBe(
      `/rest/socialActions/${encodeURIComponent('urn:li:share:1')}/comments`,
    );
    expect(seen[0]!.headers.get('linkedin-version')).toBe('202511');
    expect(out[0]).toMatchObject({
      remoteId: 'urn:li:comment:(urn:li:share:1,5)',
      mine: false,
      text: 'Hiring?',
    });
    const id = await li.replyToComment(
      acct('urn:li:organization:9'),
      { remoteId: out[0]!.remoteId, postRemoteId: 'urn:li:share:1' },
      'Yes, see our careers page',
    );
    expect(id).toBe('urn:li:comment:(urn:li:share:1,6)');
    expect(JSON.parse(seen[1]!.body)).toEqual({
      actor: 'urn:li:organization:9',
      object: 'urn:li:share:1',
      parentComment: 'urn:li:comment:(urn:li:share:1,5)',
      message: { text: 'Yes, see our careers page' },
    });
  });
  it('a refused reply asks for a page admin to reconnect', async () => {
    const li = new LinkedInOrgEngagement(
      '202511',
      fake([403, { message: 'Not enough permissions' }]).fetchFn,
    );
    const err = (await li
      .replyToComment(acct('o'), { remoteId: 'c', postRemoteId: 'p' }, 'x')
      .catch((e: unknown) => e)) as AdapterError;
    expect(err.kind).toBe('permission');
    expect(err.fix).toContain('page admin');
  });
});

describe('registry', () => {
  it('knows what each platform supports and explains the rest', () => {
    const reg = buildEngagement(
      loadConfig(testEnv()),
      (async () => new Response('{}')) as typeof fetch,
    );
    expect(engagementSupport(reg, 'facebook')).toMatchObject({
      comments: { supported: true },
      hide: { supported: true },
      reviews: { supported: false },
    });
    expect(engagementSupport(reg, 'gbp')).toMatchObject({
      reviews: { supported: true },
      comments: { supported: false },
    });
    expect(engagementSupport(reg, 'linkedin_org').hide).toMatchObject({ supported: false });
    const tt = engagementSupport(reg, 'tiktok').comments;
    expect(tt.supported).toBe(false);
    expect(tt.supported ? '' : tt.docUrl).toContain('developers.tiktok.com');
    expect(engagementSupport(reg, 'myspace').comments).toMatchObject({
      supported: false,
      docUrl: '',
    });
    expect(reg.has('mock')).toBe(true); // tests run with ENABLE_MOCK_PLATFORM
  });
});
