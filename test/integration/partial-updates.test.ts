/** Partial updates through MCP keep everything that was not mentioned (regression). */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { claude, human, jpeg, makeDeps, seedAccount, type TestDeps } from '../helpers.js';
import { at, connectAs, type TestClient } from '../mcp-client.js';

let deps: TestDeps;
let mcp: TestClient;
let owner: TestClient;

beforeAll(async () => {
  deps = await makeDeps();
  deps.clock.now = new Date('2026-12-08T06:00:00Z');
  mcp = await connectAs(deps, claude);
  owner = await connectAs(deps, human);
  const b = await mcp.call('upsert_brand', {
    slug: 'partial',
    name: 'Partial',
    timezone: 'Asia/Karachi',
  });
  await seedAccount(deps, String(at(b.body, 'brand', 'brand_id')), 'mock');
});
afterAll(async () => {
  await mcp.close();
  await owner.close();
  await deps.close();
});

it('set_policy with one field leaves the others as they were', async () => {
  const first = await owner.call('set_policy', {
    brand: 'partial',
    policy: { autonomy: 'full_auto', banned_words: ['cheap'], min_minutes_between_posts: 15 },
  });
  expect(first.error, first.text).toBe(false);
  const second = await owner.call('set_policy', { brand: 'partial', policy: { can_delete: true } });
  expect(second.error, second.text).toBe(false);
  const p = await mcp.call('get_policy', { brand: 'partial' });
  expect(p.body.policy).toMatchObject({
    autonomy: 'full_auto',
    banned_words: ['cheap'],
    min_minutes_between_posts: 15,
    can_delete: true,
  });
});

it('update_post with a new caption keeps the media, targets and schedule', async () => {
  const img = (await jpeg(1200, 1200)).toString('base64');
  const m = await mcp.call('import_media', {
    brand: 'partial',
    source: { type: 'base64', data: img },
  });
  const mediaId = String(at(m.body, 'media', 0, 'media_id'));
  const c = await mcp.call('create_post', {
    brand: 'partial',
    caption: 'Old caption',
    media_ids: [mediaId],
    targets: ['mock'],
    when: { type: 'at', local: '2026-12-09T10:00' },
  });
  expect(c.body.status).toBe('scheduled');
  const u = await mcp.call('update_post', {
    post_id: String(c.body.post_id),
    caption: 'New caption',
  });
  expect(u.error, u.text).toBe(false);
  const g = await mcp.call('get_post', { brand: 'partial', post_id: String(c.body.post_id) });
  expect(g.body).toMatchObject({
    status: 'scheduled',
    caption: 'New caption',
    media_ids: [mediaId],
    scheduled_at: '2026-12-09T05:00:00.000Z',
  });
});
