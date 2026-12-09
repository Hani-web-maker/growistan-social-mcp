/**
 * One post fanned out to Business Profile, Threads and X through the real publisher and
 * adapters (recorded API shapes, no network): per-platform options reach the adapters, and a
 * platform that refuses leaves the others published (partially_published).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildRegistry } from '../../src/adapters/registry.js';
import { loadConfig } from '../../src/config.js';
import { setPolicy, upsertBrand } from '../../src/services/brands.js';
import { importMedia } from '../../src/services/media.js';
import { createPost, getPost } from '../../src/services/posts.js';
import { Publisher } from '../../src/worker/publisher.js';
import { claude, human, jpeg, makeDeps, seedAccount, testEnv, type TestDeps } from '../helpers.js';

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

interface Seen {
  method: string;
  url: URL;
  body: Record<string, unknown>;
}
const seen: Seen[] = [];
const ENV = { GBP_API_ACCESS: 'approved', THREADS_APP_REVIEW: 'approved', X_ENABLED: 'true' };
const LOC = 'accounts/1/locations/2';

let deps: TestDeps;
let mediaId: string;

async function route(s: Seen): Promise<Response> {
  const p = s.url.pathname;
  if (s.url.host === 'mybusiness.googleapis.com' && p === `/v4/${LOC}/localPosts`)
    return json({
      name: `${LOC}/localPosts/LP1`,
      searchUrl: 'https://local.google.com/lp1',
      state: 'LIVE',
    });
  if (s.url.host === 'graph.threads.com') {
    if (s.method === 'POST' && p === '/v1.0/TH1/threads') return json({ id: 'TC1' });
    if (s.method === 'GET' && p === '/v1.0/TC1') return json({ status: 'FINISHED' });
    if (s.method === 'POST' && p === '/v1.0/TH1/threads_publish') return json({ id: 'TP1' });
    if (s.method === 'GET' && p === '/v1.0/TP1')
      return json({ permalink: 'https://www.threads.com/@bakery/post/TP1' });
  }
  if (s.url.host === 'api.x.com') {
    if (p === '/2/media/upload/initialize') return json({ data: { id: 'XM1' } });
    if (p === '/2/media/upload/XM1/append') return new Response(null, { status: 204 });
    if (p === '/2/media/upload/XM1/finalize') return json({ data: { id: 'XM1' } });
    if (p === '/2/tweets')
      return json(
        {
          title: 'Forbidden',
          detail: 'You are not allowed to create a Tweet with duplicate content.',
        },
        403,
      );
  }
  throw new Error(`unexpected ${s.method} ${s.url}`);
}

beforeAll(async () => {
  const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body =
      init?.body instanceof URLSearchParams
        ? Object.fromEntries(init.body)
        : typeof init?.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
    const s = { method: init?.method ?? 'GET', url, body };
    seen.push(s);
    return route(s);
  };
  deps = await makeDeps({
    env: ENV,
    fetchFn,
    registry: buildRegistry(loadConfig(testEnv(ENV)), fetchFn),
  });
  deps.clock.now = new Date();
  const r = await upsertBrand(deps, claude, {
    slug: 'fanout',
    name: 'Fan Out Bakery',
    timezone: 'Europe/London',
  });
  const id = (r.brand as { brand_id: string }).brand_id;
  await setPolicy(deps, human, id, { autonomy: 'full_auto', min_minutes_between_posts: 0 });
  await seedAccount(deps, id, 'gbp', LOC);
  await seedAccount(deps, id, 'threads', 'TH1');
  await seedAccount(deps, id, 'x', 'X1');
  await deps.owner.query("UPDATE accounts SET status = 'active'");
  const m = await importMedia(deps, claude, {
    brand: 'fanout',
    source: { type: 'base64', data: (await jpeg(1200, 1200)).toString('base64') },
  });
  mediaId = (m.media as Array<{ media_id: string }>)[0]!.media_id;
});
afterAll(async () => deps.close());

describe('fan-out to the new platforms', () => {
  it('publishes with each platform’s options and reports the refusal of one', async () => {
    const post = await createPost(deps, claude, {
      brand: 'fanout',
      caption: 'Sourdough is back this Saturday.',
      link: 'https://bakery.test/order',
      media_ids: [mediaId],
      targets: ['gbp', 'threads', 'x'],
      per_platform: { gbp: { call_to_action: 'ORDER' } },
      when: { type: 'now' },
    });
    expect(post.status).toBe('scheduled');
    await new Publisher(deps.worker, async () => undefined).tick();

    const p = await getPost(deps, claude, String(post.post_id));
    expect(p.status).toBe('partially_published');
    const byPlatform = Object.fromEntries(
      (p.targets as Array<{ platform: string; status: string; url?: string; error?: unknown }>).map(
        (t) => [t.platform, t],
      ),
    );
    expect(byPlatform.gbp).toMatchObject({
      status: 'published',
      url: 'https://local.google.com/lp1',
    });
    expect(byPlatform.threads).toMatchObject({
      status: 'published',
      url: 'https://www.threads.com/@bakery/post/TP1',
    });
    expect(byPlatform.x!.status).toBe('failed');
    expect(JSON.stringify(byPlatform.x)).toMatch(/identical post/);

    const gbp = seen.find((s) => s.url.pathname.endsWith('/localPosts'))!;
    expect(gbp.body).toMatchObject({
      topicType: 'STANDARD',
      callToAction: { actionType: 'ORDER', url: 'https://bakery.test/order' },
      media: [
        {
          mediaFormat: 'PHOTO',
          sourceUrl: expect.stringMatching(/^https:\/\/media\.test\/.+\.jpg$/),
        },
      ],
    });
    const th = seen.find((s) => s.method === 'POST' && s.url.pathname === '/v1.0/TH1/threads')!;
    expect(th.body).toMatchObject({
      media_type: 'IMAGE',
      text: 'Sourdough is back this Saturday.',
    });
    // The rendition each platform got fits its own rules (X: ≤ 5 MB JPEG).
    const xInit = seen.find((s) => s.url.pathname === '/2/media/upload/initialize')!;
    expect(xInit.body).toMatchObject({ media_type: 'image/jpeg', media_category: 'tweet_image' });
    expect(Number(xInit.body.total_bytes)).toBeLessThan(5 * 1024 * 1024);
  });
});
