/** Metrics readers and deletion in the platform adapters (#16, #17). Fixtures only. */
import { describe, expect, it } from 'vitest';
import { LinkedInAdapter } from '../../src/adapters/linkedin.js';
import { FacebookAdapter } from '../../src/adapters/meta/facebook.js';
import { Graph } from '../../src/adapters/meta/graph.js';
import { normalise, parseInsights, summaryCount } from '../../src/adapters/meta/insights.js';
import { InstagramAdapter } from '../../src/adapters/meta/instagram.js';
import { MockAdapter } from '../../src/adapters/mock.js';
import { fixture, graphErr } from '../fake-fetch.js';

const account = { id: 'a', remoteId: 'R1', token: 'tok', meta: {} };

describe('insights parsing', () => {
  it('reads the last value, total_value, numeric strings, and sums breakdown objects', () => {
    expect(
      parseInsights({
        data: [
          { name: 'post_media_view', values: [{ value: 5 }, { value: 120 }] },
          { name: 'reach', total_value: { value: 80 } },
          { name: 'by_type', values: [{ value: { like: 3, love: 2 } }] },
          { name: 'text', values: [{ value: '42' }] },
          { name: 'junk', values: [{ value: 'n/a' }] },
          { values: [{ value: 1 }] },
        ],
      }),
    ).toEqual({ post_media_view: 120, reach: 80, by_type: 5, text: 42 });
    expect(parseInsights({})).toEqual({});
  });

  it('normalises with the first name present and keeps raw', () => {
    expect(normalise({ a: 1, b: 2 }, { views: ['x', 'b', 'a'], reach: ['zz'] })).toEqual({
      views: 2,
      raw: { a: 1, b: 2 },
    });
    expect(summaryCount({ reactions: { summary: { total_count: 9 } } }, 'reactions')).toBe(9);
    expect(summaryCount({ shares: { count: 4 } }, 'shares')).toBe(4);
    expect(summaryCount({}, 'comments')).toBeUndefined();
  });
});

describe('Facebook metrics and delete', () => {
  it('reads post insights plus counts for photo/text posts', async () => {
    const f = fixture([
      [
        'GET /P_1/insights',
        (c) => {
          // post_clicks is deprecated (invalid metric since 2026-06-15): never requested.
          expect(c.url.searchParams.get('metric')).toBe(
            'post_media_view,post_total_media_view_unique',
          );
          return {
            data: [
              { name: 'post_media_view', values: [{ value: 300 }] },
              { name: 'post_total_media_view_unique', values: [{ value: 210 }] },
            ],
          };
        },
      ],
      [
        'GET /P_1',
        () => ({
          shares: { count: 3 },
          reactions: { summary: { total_count: 25 } },
          comments: { summary: { total_count: 4 } },
        }),
      ],
    ]);
    const m = await new FacebookAdapter(new Graph('v26.0', f.fetchFn)).getMetrics(account, {
      remoteId: 'P_1',
      kind: 'image',
    });
    expect(m.clicks).toBeUndefined();
    expect(m).toMatchObject({
      views: 300,
      reach: 210,
      reactions: 25,
      comments: 4,
      shares: 3,
    });
  });

  it('reads video insights for feed videos and reels', async () => {
    const f = fixture([
      [
        'GET /V1/video_insights',
        (c) =>
          c.url.searchParams.get('metric')!.startsWith('blue_reels')
            ? {
                data: [
                  { name: 'blue_reels_play_count', values: [{ value: 900 }] },
                  { name: 'post_impressions_unique', values: [{ value: 700 }] },
                ],
              }
            : { data: [{ name: 'total_video_views', values: [{ value: 50 }] }] },
      ],
    ]);
    const fb = new FacebookAdapter(new Graph('v26.0', f.fetchFn));
    expect(
      await fb.getMetrics(account, { remoteId: 'V1', kind: 'video', format: 'reel' }),
    ).toMatchObject({ views: 900, reach: 700 });
    expect(
      await fb.getMetrics(account, { remoteId: 'V1', kind: 'video', format: 'feed' }),
    ).toMatchObject({ views: 50 });
  });

  it('deletes, and treats an already-missing post as deleted', async () => {
    let gone = false;
    const f = fixture([
      [
        'DELETE /P_1',
        () => {
          if (gone) return graphErr(100, 400, 'Object with ID does not exist (subcode 33)');
          gone = true;
          return { success: true };
        },
      ],
      ['DELETE /P_2', () => graphErr(200, 403, 'Permission error')],
    ]);
    const fb = new FacebookAdapter(new Graph('v26.0', f.fetchFn));
    await fb.delete(account, 'P_1');
    await fb.delete(account, 'P_1');
    await expect(fb.delete(account, 'P_2')).rejects.toMatchObject({ kind: 'permission' });
    expect(fb.capabilities.delete.supported).toBe(true);
  });
});

describe('Instagram metrics and delete', () => {
  it('reads views/reach/likes/comments/shares/saved', async () => {
    const f = fixture([
      [
        'GET /IGM/insights',
        () => ({
          data: [
            'views',
            'reach',
            'likes',
            'comments',
            'shares',
            'saved',
            'total_interactions',
          ].map((name, i) => ({
            name,
            values: [{ value: (i + 1) * 10 }],
          })),
        }),
      ],
      ['DELETE /IGM', () => ({ success: true })],
      ['DELETE /GONE', () => graphErr(100, 400, 'Object does not exist')],
    ]);
    const ig = new InstagramAdapter(new Graph('v26.0', f.fetchFn));
    expect(
      await ig.getMetrics(account, { remoteId: 'IGM', kind: 'video', format: 'reel' }),
    ).toMatchObject({
      views: 10,
      reach: 20,
      reactions: 30,
      comments: 40,
      shares: 50,
      saves: 60,
    });
    await ig.delete(account, 'IGM');
    await ig.delete(account, 'GONE');
  });
});

describe('LinkedIn and mock', () => {
  it('LinkedIn deletes (404 = already gone) and declares metrics unsupported', async () => {
    const f = fixture([
      ['DELETE /rest/posts/urn%3Ali%3Ashare%3A1', () => new Response(null, { status: 404 })],
    ]);
    const li = new LinkedInAdapter('202611', f.fetchFn);
    await li.delete(account, 'urn:li:share:1');
    expect(li.capabilities.delete.supported).toBe(true);
    expect('getMetrics' in li).toBe(false);
  });

  it('mock metrics are deterministic and stop after deletion', async () => {
    const m = new MockAdapter('https://x.test');
    const a = await m.getMetrics(account, { remoteId: 'mock_00000000abcd', kind: 'text' });
    const b = await m.getMetrics(account, { remoteId: 'mock_00000000abcd', kind: 'text' });
    expect(a).toEqual(b);
    await m.delete(account, 'mock_00000000abcd');
    await m.delete(account, 'mock_00000000abcd');
    expect(m.deleted).toEqual(['mock_00000000abcd']);
    await expect(
      m.getMetrics(account, { remoteId: 'mock_00000000abcd', kind: 'text' }),
    ).rejects.toMatchObject({ code: 'post_gone' });
  });
});
