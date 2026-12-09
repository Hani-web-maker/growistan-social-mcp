/**
 * Going live is a config-only change (docs/ACTIONS-FOR-HANZALA.md, "How a platform goes
 * live"). For every platform whose API needs an approval, only the environment is changed
 * between the cases below; the code, the database and the adapters stay the same.
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildRegistry } from '../../src/adapters/registry.js';
import { loadConfig, type Config } from '../../src/config.js';
import { ToolError } from '../../src/lib/errors.js';
import { GATES, ISSUES_URL, platformAccess, requireLiveApi } from '../../src/rules/access.js';
import { rulesFor } from '../../src/rules/platforms.js';
import { createConnectLink } from '../../src/services/accounts.js';
import { setPolicy, upsertBrand } from '../../src/services/brands.js';
import { importMedia } from '../../src/services/media.js';
import { createPost } from '../../src/services/posts.js';
import { Publisher } from '../../src/worker/publisher.js';
import { claude, human, jpeg, makeDeps, seedAccount, testEnv, type TestDeps } from '../helpers.js';

let deps: TestDeps;
let mediaId: string;
let videoId: string;
const gated = Object.entries(GATES).filter(([, g]) => g.flag);

/** App credentials for every platform, so only the access flag differs between cases. */
const APPS = {
  TIKTOK_CLIENT_KEY: 'tt-key',
  TIKTOK_CLIENT_SECRET: 'tt-secret',
  LINKEDIN_ORG_CLIENT_ID: 'lio-id',
  LINKEDIN_ORG_CLIENT_SECRET: 'lio-secret',
  PINTEREST_APP_ID: 'pin-id',
  PINTEREST_APP_SECRET: 'pin-secret',
  THREADS_APP_ID: 'th-id',
  THREADS_APP_SECRET: 'th-secret',
  X_CLIENT_ID: 'x-id',
  X_CLIENT_SECRET: 'x-secret',
};

/** A boolean flag (X) is off/on; review flags are pending/development/approved. */
function values(flag: string) {
  return GATES_BOOLEAN.has(flag)
    ? { off: 'false', on: 'true', dev: undefined }
    : { off: 'pending', on: 'approved', dev: 'development' };
}
const GATES_BOOLEAN = new Set(
  Object.values(GATES)
    .filter((g) => g.goLive?.endsWith('=true'))
    .map((g) => String(g.flag)),
);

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
  const v = await importMedia(deps, claude, {
    brand: 'golive',
    source: {
      type: 'base64',
      data: readFileSync(
        new URL('../fixtures/video/portrait-4s-silent.mp4', import.meta.url),
      ).toString('base64'),
    },
  });
  videoId = (v.media as Array<{ media_id: string }>)[0]!.media_id;
});
afterAll(async () => deps.close());

/** The same server with a different environment: nothing else changes. */
function withEnv(env: Record<string, string>): TestDeps {
  const cfg: Config = loadConfig(testEnv({ ...APPS, ...env }));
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
    expect(gated.map(([p]) => p)).toEqual([
      'facebook',
      'instagram',
      'linkedin_org',
      'gbp',
      'youtube',
      'tiktok',
      'pinterest',
      'threads',
      'x',
    ]);
    expect([...GATES_BOOLEAN]).toEqual(['X_ENABLED']);
  });

  for (const [platform, gate] of gated) {
    const flag = String(gate.flag);
    const v = values(flag);
    describe(platform, () => {
      it('off: no connect link, no post, and a queued post fails with the issue link', async () => {
        const off = withEnv({ [flag]: v.off });
        const a = platformAccess(off.cfg, platform);
        const code = v.dev ? 'awaiting_api_approval' : 'platform_disabled';
        expect(a).toMatchObject({
          access: v.dev ? 'awaiting_api_approval' : 'disabled',
          issue_url: `${ISSUES_URL}/${gate.issue}`,
        });

        const link = await errorOf(createConnectLink(off, claude, 'golive', platform));
        expect(link.toJSON()).toMatchObject({
          error: code,
          details: { platform, issue: a.issue_url },
        });

        const videoOnly = rulesFor(platform).image === null;
        const spec = {
          brand: 'golive',
          caption: `Hello ${platform} ${Math.random()}`,
          media_ids: [videoOnly ? videoId : mediaId],
          targets: [platform],
          per_platform: (platform === 'tiktok' ? { tiktok: { privacy: 'private' } } : {}) as Record<
            string,
            { privacy?: 'private' }
          >,
        };
        const post = await errorOf(createPost(off, claude, { ...spec, when: { type: 'now' } }));
        expect(post.code).toBe(code);
        // A draft never reaches the platform, so it is allowed.
        const draft = await createPost(off, claude, { ...spec, when: { type: 'draft' } });
        expect(draft.status).toBe('draft');

        // A post queued while the platform was open, then the approval was withdrawn.
        const queued = await createPost(withEnv({ [flag]: v.on }), claude, {
          ...spec,
          caption: `${spec.caption} queued`,
          when: { type: 'now' },
        });
        await new Publisher(off.worker, async () => undefined).tick();
        const t = await deps.owner.query<{ status: string; error_code: string }>(
          'SELECT status, error_code FROM post_targets WHERE post_id = $1',
          [queued.post_id],
        );
        expect(t.rows[0]).toMatchObject({ status: 'failed', error_code: code });
      });

      // A boolean flag (X) has no development stage: the case exists only for review flags.
      if (v.dev)
        it('development: connecting works and says what the limits are', async () => {
          const dev = withEnv({ [flag]: String(v.dev) });
          const r = await createConnectLink(dev, claude, 'golive', platform);
          expect(r.url).toMatch(/\/connect\/cl_/);
          expect(String(r.access_notice)).toContain(String(gate.limits));
        });

      it('on: connecting works with no notice', async () => {
        const live = withEnv({ [flag]: v.on });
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
