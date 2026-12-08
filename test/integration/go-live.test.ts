/**
 * Going live is a config-only change (docs/ACTIONS-FOR-HANZALA.md, "How a platform goes
 * live"). For every platform whose API needs an approval, only the environment is changed
 * between the cases below; the code, the database and the adapters stay the same.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildRegistry } from '../../src/adapters/registry.js';
import { loadConfig, type Config } from '../../src/config.js';
import { ToolError } from '../../src/lib/errors.js';
import { GATES, ISSUES_URL, platformAccess, requireLiveApi } from '../../src/rules/access.js';
import { createConnectLink } from '../../src/services/accounts.js';
import { setPolicy, upsertBrand } from '../../src/services/brands.js';
import { importMedia } from '../../src/services/media.js';
import { createPost } from '../../src/services/posts.js';
import { Publisher } from '../../src/worker/publisher.js';
import { claude, human, jpeg, makeDeps, seedAccount, testEnv, type TestDeps } from '../helpers.js';

let deps: TestDeps;
let mediaId: string;
const gated = Object.entries(GATES).filter(([, g]) => g.flag);

beforeAll(async () => {
  const fetchFn = async () => {
    throw new Error('no network in this test');
  };
  deps = await makeDeps({ fetchFn, registry: buildRegistry(loadConfig(testEnv()), fetchFn) });
  deps.clock.now = new Date();
  const r = await upsertBrand(deps, claude, {
    slug: 'golive',
    name: 'Go Live',
    timezone: 'Asia/Karachi',
  });
  const id = (r.brand as { brand_id: string }).brand_id;
  await setPolicy(deps, human, id, { autonomy: 'full_auto', min_minutes_between_posts: 0 });
  for (const [p] of gated) await seedAccount(deps, id, p);
  const m = await importMedia(deps, claude, {
    brand: 'golive',
    source: { type: 'base64', data: (await jpeg(1080, 1350)).toString('base64') },
  });
  mediaId = (m.media as Array<{ media_id: string }>)[0]!.media_id;
});
afterAll(async () => deps.close());

/** The same server with a different environment: nothing else changes. */
function withEnv(env: Record<string, string>): TestDeps {
  const cfg: Config = loadConfig(testEnv(env));
  return { ...deps, cfg, worker: { ...deps.worker, cfg } };
}

async function errorOf(p: Promise<unknown>): Promise<ToolError> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(ToolError);
  return e as ToolError;
}

describe('every gated platform goes live by config alone', () => {
  it('has gated platforms to check', () => {
    expect(gated.map(([p]) => p)).toEqual(expect.arrayContaining(['facebook', 'instagram']));
  });

  for (const [platform, gate] of gated) {
    const flag = String(gate.flag);
    describe(platform, () => {
      it('pending: no connect link, no post, and a queued post fails with the issue link', async () => {
        const off = withEnv({ [flag]: 'pending' });
        const a = platformAccess(off.cfg, platform);
        expect(a).toMatchObject({
          access: 'awaiting_api_approval',
          issue_url: `${ISSUES_URL}/${gate.issue}`,
        });

        const link = await errorOf(createConnectLink(off, claude, 'golive', platform));
        expect(link.toJSON()).toMatchObject({
          error: 'awaiting_api_approval',
          details: { platform, issue: a.issue_url },
        });

        const spec = {
          brand: 'golive',
          caption: `Hello ${platform} ${Math.random()}`,
          media_ids: [mediaId],
          targets: [platform],
          per_platform: {},
        };
        const post = await errorOf(createPost(off, claude, { ...spec, when: { type: 'now' } }));
        expect(post.code).toBe('awaiting_api_approval');
        // A draft never reaches the platform, so it is allowed.
        const draft = await createPost(off, claude, { ...spec, when: { type: 'draft' } });
        expect(draft.status).toBe('draft');

        // A post queued while the platform was open, then the approval was withdrawn.
        const queued = await createPost(withEnv({ [flag]: 'approved' }), claude, {
          ...spec,
          caption: `${spec.caption} queued`,
          when: { type: 'now' },
        });
        await new Publisher(off.worker, async () => undefined).tick();
        const t = await deps.owner.query<{ status: string; error_code: string }>(
          'SELECT status, error_code FROM post_targets WHERE post_id = $1',
          [queued.post_id],
        );
        expect(t.rows[0]).toMatchObject({ status: 'failed', error_code: 'awaiting_api_approval' });
      });

      it('development: connecting works and says what the limits are', async () => {
        const dev = withEnv({ [flag]: 'development' });
        const r = await createConnectLink(dev, claude, 'golive', platform);
        expect(r.url).toMatch(/\/connect\/cl_/);
        expect(String(r.access_notice)).toMatch(/Development mode/);
      });

      it('approved: connecting works with no notice', async () => {
        const live = withEnv({ [flag]: 'approved' });
        expect(platformAccess(live.cfg, platform)).toMatchObject({ access: 'live' });
        expect(platformAccess(live.cfg, platform).go_live).toBeUndefined();
        const r = await createConnectLink(live, claude, 'golive', platform);
        expect(r.url).toMatch(/\/connect\/cl_/);
        expect(r.access_notice).toBeUndefined();
      });
    });
  }
});

describe('platforms without a review', () => {
  it('are live with no flag; unknown platforms are disabled', () => {
    const cfg = loadConfig(testEnv());
    for (const p of ['linkedin', 'google_drive', 'mock'])
      expect(requireLiveApi(cfg, p)).toMatchObject({ access: 'live' });
    expect(platformAccess(cfg, 'myspace')).toEqual({ platform: 'myspace', access: 'disabled' });
    expect(() => requireLiveApi(cfg, 'myspace')).toThrow(/switched off/);
  });

  it('the Meta default is Development mode (the app exists but is not reviewed)', () => {
    expect(platformAccess(loadConfig(testEnv()), 'facebook').access).toBe('development');
  });
});
