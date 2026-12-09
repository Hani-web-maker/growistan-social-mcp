/**
 * Master acceptance test (#45): a week in the life of a construction brand, driven through the
 * official MCP client the way Claude drives it, with the client's people on the approval page.
 *
 * Everything is the production code (tools, policy, RLS per person, the Postgres queue, the
 * publisher, engagement sync, metrics, reports, ops endpoints) except the platform APIs, which
 * are fakes that keep a ledger of what they received. Connecting accounts is stood in for by
 * seeding them: the OAuth flows themselves are tested in platform-connect.test.ts. The run is
 * described step by step in docs/ACCEPTANCE.md.
 */
import request from 'supertest';
import type { Express } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AdapterError,
  type AdapterCapabilities,
  type MetricsSnapshot,
  type PlatformAdapter,
  type PublishedRef,
  type PublishRequest,
  type PublishResult,
  type ReconcileResult,
} from '../../src/adapters/types.js';
import { AdapterRegistry } from '../../src/adapters/registry.js';
import { callerFor } from '../../src/auth/people.js';
import { MockEngagement } from '../../src/engagement/mock.js';
import { createApp } from '../../src/http/app.js';
import { sha256Hex } from '../../src/lib/crypto.js';
import type { Mail } from '../../src/lib/mailer.js';
import { sendApprovalEmails } from '../../src/services/approvals.js';
import { sendQueuedReplies, syncEngagement } from '../../src/services/engagement.js';
import { collectDueMetrics } from '../../src/services/metrics.js';
import { closeGraphics } from '../../src/studio/graphics.js';
import { Publisher } from '../../src/worker/publisher.js';
import { jpeg, makeDeps, png, seedAccount, TEST_KEY, type TestDeps } from '../helpers.js';
import { connectAs, type TestClient } from '../mcp-client.js';

const BRAND = 'bilal-builders';
const OWNER = 'owner@bilalbuilders.example';
const ACCOUNTANT = 'accounts@bilalbuilders.example';
const PLATFORMS = ['facebook', 'instagram', 'linkedin_org', 'gbp'] as const;
const METRICS_TOKEN = 'acceptance-metrics-token-0123456789';
const SESSION_SECRET = 'acceptance-session-secret-0123456789abcdef';

/** A platform API: records every post it accepts, can fail the next call, reports metrics. */
class Platform implements PlatformAdapter {
  readonly capabilities: AdapterCapabilities = {
    delete: { supported: true },
    metrics: { supported: true },
  };
  readonly posts: Array<{ id: string; caption: string; media: number }> = [];
  failNext = false;
  constructor(readonly platform: string) {}

  async publish(req: PublishRequest): Promise<PublishResult> {
    if (typeof req.checkpoint.post_id === 'string') return { remoteId: req.checkpoint.post_id };
    if (this.failNext) {
      this.failNext = false;
      throw new AdapterError('retryable', `${this.platform}: 503 Service Unavailable`, 'Retry.');
    }
    for (const m of req.media) await m.load();
    await req.saveCheckpoint({ publish_call_at: new Date().toISOString() });
    const id = `${this.platform}_${this.posts.length + 1}`;
    this.posts.push({ id, caption: req.content.caption, media: req.media.length });
    await req.saveCheckpoint({ post_id: id });
    return { remoteId: id, url: `https://${this.platform}.example/p/${id}` };
  }
  async reconcile(req: PublishRequest): Promise<ReconcileResult> {
    return typeof req.checkpoint.post_id === 'string'
      ? { state: 'published', result: { remoteId: req.checkpoint.post_id } }
      : { state: 'not_published' };
  }
  async delete(): Promise<void> {}
  async getMetrics(_a: unknown, ref: PublishedRef): Promise<MetricsSnapshot> {
    const n = Number(ref.remoteId.split('_').pop());
    return {
      views: 400 + n * 100,
      reach: 300 + n * 80,
      reactions: 20 + n * 5,
      comments: 3 + n,
      shares: n,
      raw: {},
    };
  }
}

let deps: TestDeps;
let app: Express;
let admin: TestClient; // the agency, in Claude
let owner: TestClient; // the client's owner, in their own Claude
const platforms = new Map(PLATFORMS.map((p) => [p, new Platform(p)]));
const inbox = new Map(PLATFORMS.map((p) => [p, new MockEngagement(p)]));
const mails: Mail[] = [];
/** Every tool answer of the week, checked at the end for secrets. */
const transcript: string[] = [];

const local = (d: string) => new Date(`${d}+05:00`); // Asia/Karachi has no DST
const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!;

async function as(email: string): Promise<TestClient> {
  const c = await connectAs(
    deps,
    await callerFor(deps, { id: `claude-${email}`, type: 'claude', email, requestId: 'week' }),
  );
  const call = c.call;
  c.call = async (name, args) => {
    const r = await call(name, args);
    transcript.push(r.text);
    return r;
  };
  return c;
}

async function ok(c: TestClient, name: string, args: Record<string, unknown> = {}) {
  const r = await c.call(name, args);
  expect(r.error, `${name}: ${r.text.slice(0, 800)}`).toBe(false);
  return r.body as Record<string, any>;
}

/** One pass of the worker loop, in the order run.ts uses. */
async function worker(): Promise<number> {
  const w = deps.worker;
  const n = await new Publisher(w, async () => undefined).tick(20);
  await collectDueMetrics(w);
  await sendApprovalEmails(w);
  await sendQueuedReplies(w);
  await syncEngagement(w, 20);
  return n;
}

/** The owner opens an approval link on their phone and decides. */
async function decide(url: string, decision: 'approve' | 'reject', fields = {}) {
  const path = new URL(url).pathname;
  const page = await request(app).get(path).set('Cookie', 'gsm_sess=owner-phone');
  expect(page.status, page.text.slice(0, 500)).toBe(200);
  return {
    page,
    res: await request(app)
      .post(path)
      .set('Cookie', 'gsm_sess=owner-phone')
      .type('form')
      .send({ csrf: csrfOf(page.text), decision, ...fields }),
  };
}

const posts: Record<string, string> = {}; // name → post_id

beforeAll(async () => {
  const registry = new AdapterRegistry();
  for (const p of platforms.values()) registry.register(p);
  deps = await makeDeps({
    registry,
    env: {
      META_APP_REVIEW: 'approved',
      LINKEDIN_CMA_ACCESS: 'approved',
      LINKEDIN_ORG_CLIENT_ID: 'lio-id',
      LINKEDIN_ORG_CLIENT_SECRET: 'lio-secret',
      GBP_API_ACCESS: 'approved',
      METRICS_TOKEN,
      SESSION_SECRET,
      ENABLE_MOCK_PLATFORM: 'false',
    },
  });
  for (const [p, e] of inbox) deps.engagement.set(p, e);
  const mail = async (m: Mail) => {
    mails.push(m);
  };
  deps.mail = mail;
  deps.worker.mail = mail;
  // Sunday 3 January 2027, 18:00 in Lahore.
  deps.clock.now = local('2027-01-03T18:00:00');
  app = createApp(deps).app;
  admin = await as('approver@example.com');
});

afterAll(async () => {
  await closeGraphics();
  await admin?.close();
  await owner?.close();
  await deps?.close();
});

describe('a week in the life of a construction brand', () => {
  it('Sunday: the agency onboards Bilal Builders in one conversation', async () => {
    const plan = await ok(admin, 'onboard_brand', {
      slug: BRAND,
      name: 'Bilal Builders',
      timezone: 'Asia/Karachi',
      platforms: ['facebook', 'instagram', 'linkedin_org', 'gbp'],
      owners: [OWNER],
      dry_run: true,
    });
    expect(plan).toMatchObject({ dry_run: true, would: 'create' });

    const made = await ok(admin, 'onboard_brand', {
      slug: BRAND,
      name: 'Bilal Builders',
      timezone: 'Asia/Karachi',
      profile: {
        industry: 'Construction',
        location: 'Lahore, Pakistan',
        services: ['House construction', 'Renovation', 'Grey structure'],
        content_mix: { project_showcase: 3, educational: 2, testimonial: 1, offer: 1 },
      },
      brand_kit: {
        voice: 'Plain, trustworthy, proud of the work. Urdu words are fine.',
        default_hashtags: ['#BilalBuilders', '#Lahore'],
        colors: { primary: '#B5651D', text: '#FFFFFF' },
      },
      posting_slots: [{ days: [1, 2, 3, 4, 5, 6], time: '10:00' }],
      platforms: ['facebook', 'instagram', 'linkedin_org', 'gbp'],
      owners: [OWNER],
    });
    expect(made.created).toBe(true);
    expect(made.team).toEqual([{ email: OWNER, role: 'owner', ok: true }]);
    // Instagram comes with the Facebook sign-in: three links for four platforms.
    expect(made.connect_links.map((l: { platform: string }) => l.platform)).toEqual([
      'facebook',
      'linkedin_org',
      'gbp',
    ]);
    for (const l of made.connect_links)
      expect(l.url).toMatch(/^http:\/\/localhost:3999\/connect\//);
    expect(made.ready).toBe(false);

    // The client opens the links (OAuth itself: platform-connect.test.ts).
    const brandId = String(made.brand.brand_id);
    for (const p of PLATFORMS) await seedAccount(deps, brandId, p, `${p}-bilal`);
    const logo = await ok(admin, 'upload_brand_asset', {
      brand: BRAND,
      kind: 'logo',
      name: 'Bilal Builders logo',
      source: { type: 'base64', data: (await png(400, 400)).toString('base64') },
    });
    expect(logo.asset.kind).toBe('logo');

    const again = await ok(admin, 'onboard_brand', {
      slug: BRAND,
      name: 'Bilal Builders',
      timezone: 'Asia/Karachi',
      platforms: ['facebook', 'instagram', 'linkedin_org', 'gbp'],
      owners: [OWNER],
    });
    expect(again.created).toBe(false);
    expect(
      again.connect_links.every((l: { already_connected?: boolean }) => l.already_connected),
    ).toBe(true);
    expect(again.checklist.filter((c: { done: boolean }) => !c.done)).toEqual([]);
    expect(again.ready).toBe(true);

    // Tightening the policy applies at once; new brands already need approval for every post.
    const pol = await ok(admin, 'set_policy', {
      brand: BRAND,
      policy: { banned_words: ['guaranteed', 'cheapest'] },
    });
    expect(JSON.stringify(pol)).toContain('guaranteed');
    expect((await ok(admin, 'get_policy', { brand: BRAND })).policy.autonomy).toBe('approve_first');

    // The owner signs in from their own Claude: they see their brand and nothing else.
    owner = await as(OWNER);
    const mine = await ok(owner, 'list_brands');
    expect(mine.brands.map((b: { slug: string }) => b.slug)).toEqual([BRAND]);
    await deps.owner.query(
      'INSERT INTO web_sessions (id_hash, email, expires_at) VALUES ($1, $2, $3)',
      [sha256Hex('owner-phone'), OWNER, new Date('2030-01-01T00:00:00Z')],
    );
  });

  it('Monday: Claude plans the week, makes a graphic and drafts five posts', async () => {
    deps.clock.now = local('2027-01-04T08:00:00');
    const photos: string[] = [];
    for (const [i, color] of ['#8B5A2B', '#556B2F', '#4682B4'].entries()) {
      const m = await ok(admin, 'import_media', {
        brand: BRAND,
        source: { type: 'base64', data: (await jpeg(1600, 1200, color)).toString('base64') },
        tags: ['site', `photo-${i + 1}`],
        alt_text: `Construction site photo ${i + 1}`,
      });
      photos.push(String(m.media[0].media_id));
    }
    const g = await ok(admin, 'render_graphic', {
      brand: BRAND,
      template: 'stat',
      size: '1:1',
      fields: { value: '120+', label: 'homes built in Lahore' },
    });
    const graphic = String(g.media[0].media_id);

    const slots = await ok(admin, 'suggest_slots', { brand: BRAND, days: 7, count: 5 });
    expect(slots.slots.length).toBe(5);
    const mix = await ok(admin, 'content_mix_report', { brand: BRAND });
    expect(JSON.stringify(mix)).toContain('project_showcase');

    const drafts = [
      [
        'tuesday',
        photos[0],
        'project_showcase',
        'Grey structure complete on a 10 marla home in DHA Phase 6. Next: finishing.',
      ],
      [
        'wednesday',
        graphic,
        'testimonial',
        '120+ families trust us with their homes. Thank you, Lahore.',
      ],
      [
        'thursday',
        photos[1],
        'educational',
        'Why we cure concrete for 7 days: stronger slabs, fewer cracks.',
      ],
      [
        'friday',
        photos[2],
        'offer',
        'Free site visit and estimate this month. Call or message us.',
      ],
    ] as const;
    for (const [i, [name, media, category, caption]] of drafts.entries()) {
      const slot = slots.slots[i + 1] as { when: Record<string, string> };
      const r = await ok(admin, 'create_post', {
        brand: BRAND,
        caption,
        media_ids: [media],
        category,
        targets: [...PLATFORMS],
        when: slot.when,
        idempotency_key: `week-${name}-0001`,
      });
      expect(r.status).toBe('pending_approval');
      expect(r.approval_url).toMatch(/\/approve\//);
      posts[name] = String(r.post_id);
    }
    // Saturday's post is scheduled too; it is the one paused later. Reusing
    // Tuesday's photo is refused (the brand blocks repeats), so a new one is used.
    const satDraft = {
      brand: BRAND,
      caption: 'Saturday site tour: see how we lay a strong foundation.',
      category: 'educational',
      targets: ['facebook', 'linkedin_org'],
      when: { type: 'at', local: '2027-01-09T10:00' },
    };
    const repeat = await admin.call('create_post', { ...satDraft, media_ids: [photos[0]] });
    expect(repeat.body.error).toBe('policy_blocked');
    expect(repeat.text).toContain('duplicate');
    const fresh = await ok(admin, 'import_media', {
      brand: BRAND,
      source: { type: 'base64', data: (await jpeg(1600, 1200, '#A0522D')).toString('base64') },
      tags: ['site', 'foundation'],
      alt_text: 'Foundation work on site',
    });
    const sat = await ok(admin, 'create_post', {
      ...satDraft,
      media_ids: [String(fresh.media[0].media_id)],
      idempotency_key: 'week-saturday-0001',
    });
    posts.saturday = String(sat.post_id);

    // The same request twice is the same post, never a second one.
    const replay = await admin.call('create_post', {
      brand: BRAND,
      caption: drafts[0][3],
      media_ids: [drafts[0][1]],
      category: 'project_showcase',
      targets: [...PLATFORMS],
      when: (slots.slots[1] as { when: Record<string, string> }).when,
      idempotency_key: 'week-tuesday-0001',
    });
    expect(replay.body.post_id).toBe(posts.tuesday);

    // The policy refuses a banned word, and says how to fix it.
    const banned = await admin.call('create_post', {
      brand: BRAND,
      caption: 'Lowest price guaranteed!',
      media_ids: [photos[1]],
      targets: ['facebook'],
      when: { type: 'at', local: '2027-01-08T15:00' },
    });
    expect(banned.error).toBe(true);
    expect(banned.text).toContain('guaranteed');

    // Approval emails go to the brand's owner, once each.
    await worker();
    const toOwner = mails.filter((m) => [m.to].flat().includes(OWNER));
    expect(toOwner.length).toBe(5);
  }, 120_000);

  it('Monday evening: the owner approves on their phone, edits one caption and turns one down', async () => {
    deps.clock.now = local('2027-01-04T19:00:00');
    const pending = await ok(owner, 'list_posts', { brand: BRAND, status: 'pending_approval' });
    expect(pending.posts).toHaveLength(5);
    const urls = new Map<string, string>();
    for (const [name, id] of Object.entries(posts)) {
      const p = await ok(owner, 'get_post', { post_id: id });
      urls.set(name, String(p.approval_url));
    }
    for (const name of ['tuesday', 'wednesday', 'thursday', 'saturday'])
      expect((await decide(urls.get(name)!, 'approve')).res.text).toContain('Approved');

    // Friday's offer: the owner adds their phone number on Instagram only.
    const friPost = await ok(owner, 'get_post', { post_id: posts.friday });
    const ig = friPost.targets.find((t: { platform: string }) => t.platform === 'instagram');
    const igCaption = 'Free site visit and estimate this month. Call 0300-0000000.';
    const fri = await decide(urls.get('friday')!, 'approve', {
      [`caption_${ig.target_id}`]: igCaption,
    });
    expect(fri.page.text).toContain(`name="caption_${ig.target_id}"`);
    expect(fri.res.text).toContain('Approved');
    // A decision is final: the same link cannot be used twice.
    const again = await decide(urls.get('friday')!, 'reject').catch((e: Error) => e);
    expect(again).toBeInstanceOf(Error);
    expect((await ok(owner, 'get_post', { post_id: posts.friday })).status).toBe('scheduled');

    // A late extra post for Friday afternoon, approved as written.
    const edit = await ok(admin, 'create_post', {
      brand: BRAND,
      caption: 'Ask us about basements.',
      targets: ['facebook'],
      when: { type: 'at', local: '2027-01-08T16:00' },
    });
    expect((await decide(String(edit.approval_url), 'approve')).res.text).toContain('Approved');
    posts.basement = String(edit.post_id);

    // One more draft, turned down.
    const no = await ok(admin, 'create_post', {
      brand: BRAND,
      caption: 'Our team at lunch.',
      targets: ['facebook'],
      when: { type: 'at', local: '2027-01-08T17:00' },
    });
    expect((await decide(String(no.approval_url), 'reject')).res.text).toContain('Rejected');
    expect((await ok(owner, 'get_post', { post_id: no.post_id })).status).toBe('rejected');
  });

  it('Tuesday to Friday: posts go out on time, once each, through a platform outage', async () => {
    // LinkedIn has a bad moment on Tuesday morning.
    platforms.get('linkedin_org')!.failNext = true;
    for (const day of ['tuesday', 'wednesday', 'thursday', 'friday']) {
      const p = await ok(owner, 'get_post', { post_id: posts[day] });
      const at = new Date(String(p.scheduled_at));
      deps.clock.now = new Date(at.getTime() + 30_000);
      await worker();
      if (day === 'tuesday') {
        const t = await ok(owner, 'get_post', { post_id: posts[day] });
        const li = t.targets.find((x: { platform: string }) => x.platform === 'linkedin_org');
        expect(li.status).toBe('retry_wait');
        deps.clock.now = new Date(deps.clock.now.getTime() + 2 * 60_000 + 1000);
        await worker();
      }
      const done = await ok(owner, 'get_post', { post_id: posts[day] });
      expect(done.status, JSON.stringify(done)).toBe('published');
      for (const t of done.targets) expect(t.url).toMatch(/^https:\/\/\w+\.example\/p\//);
    }
    // Basements went out on Friday afternoon too.
    deps.clock.now = local('2027-01-08T16:00:30');
    await worker();
    expect((await ok(owner, 'get_post', { post_id: posts.basement })).status).toBe('published');

    // Each platform received each post exactly once.
    for (const p of PLATFORMS) {
      const captions = platforms.get(p)!.posts.map((x) => x.caption);
      expect(new Set(captions).size, p).toBe(captions.length);
    }
    expect(platforms.get('instagram')!.posts).toHaveLength(4);
    expect(platforms.get('instagram')!.posts.map((x) => x.caption)).toContain(
      'Free site visit and estimate this month. Call 0300-0000000.',
    );
    expect(platforms.get('facebook')!.posts.map((x) => x.caption)).toContain(
      'Free site visit and estimate this month. Call or message us.',
    );
    expect(platforms.get('facebook')!.posts).toHaveLength(5);
  }, 120_000);

  it('Thursday: comments and reviews come in; questions are answered, complaints go to a human', async () => {
    deps.clock.now = local('2027-01-07T12:00:00');
    const fb = inbox.get('facebook')!;
    fb.comment('facebook_1', { text: 'How much for a 5 marla house?' });
    fb.comment('facebook_1', { text: 'Your truck blocked our street all morning, very bad' });
    fb.comment('facebook_1', { text: 'MashaAllah beautiful work' });
    inbox.get('gbp')!.review({ rating: 5, text: 'Built our home on time. Recommended.' });
    inbox.get('gbp')!.review({ rating: 2, text: 'Finishing took longer than promised.' });

    const c = await ok(owner, 'list_comments', { brand: BRAND, refresh: true });
    const byText = (t: string) => c.items.find((i: { text: string }) => i.text === t);
    expect(byText('How much for a 5 marla house?').classification).toBe('question');
    expect(byText('Your truck blocked our street all morning, very bad').classification).toBe(
      'negative',
    );
    expect(byText('MashaAllah beautiful work')).toBeUndefined(); // praise needs no reply

    const reply = await ok(admin, 'reply_to_comment', {
      brand: BRAND,
      item_id: byText('How much for a 5 marla house?').item_id,
      text: 'Thank you for asking! It depends on the design; we will message you with an estimate.',
      idempotency_key: 'week-reply-0001',
    });
    expect(reply.status).toBe('awaiting_approval'); // replies are off for this brand by default
    const { res } = await decide(String(reply.approval_url), 'approve');
    expect(res.status).toBe(200);
    await worker();
    await worker();
    expect(fb.replies).toHaveLength(1); // sent once, however often the worker runs

    const reviews = await ok(owner, 'list_reviews', { brand: BRAND, refresh: true });
    const two = reviews.items.find((i: { rating: number }) => i.rating === 2);
    const r2 = await ok(admin, 'reply_to_review', {
      brand: BRAND,
      item_id: two.item_id,
      text: 'We are sorry about the delay and will call you today.',
    });
    expect(r2.status).toBe('awaiting_approval'); // 1–2 stars always go to a human
  });

  it('Friday: the owner gives their accountant read-only access', async () => {
    await ok(owner, 'set_team_member', { brand: BRAND, email: ACCOUNTANT, role: 'viewer' });
    const viewer = await as(ACCOUNTANT);
    const seen = await ok(viewer, 'list_posts', { brand: BRAND });
    expect(seen.posts.length).toBeGreaterThan(0);
    const refused = await viewer.call('create_post', {
      brand: BRAND,
      caption: 'Test',
      targets: ['facebook'],
      when: { type: 'now' },
    });
    expect(refused.body.error).toBe('forbidden');
    const team = await ok(owner, 'list_team', { brand: BRAND });
    expect(team.members.map((m: { email: string; role: string }) => [m.email, m.role])).toEqual(
      expect.arrayContaining([
        [OWNER, 'owner'],
        [ACCOUNTANT, 'viewer'],
      ]),
    );
    await viewer.close();
  });

  it('Saturday: the site is closed, the owner pauses posting, then resumes', async () => {
    deps.clock.now = local('2027-01-09T09:30:00');
    await ok(owner, 'pause_brand', { brand: BRAND, reason: 'Site closed for a family event' });
    deps.clock.now = local('2027-01-09T10:00:30');
    await worker();
    const held = await ok(owner, 'get_post', { post_id: posts.saturday });
    expect(held.status).toBe('scheduled');
    expect(platforms.get('facebook')!.posts).toHaveLength(5);

    deps.clock.now = local('2027-01-09T12:00:00');
    await ok(owner, 'resume_brand', { brand: BRAND });
    await worker();
    expect((await ok(owner, 'get_post', { post_id: posts.saturday })).status).toBe('published');
    expect(platforms.get('facebook')!.posts).toHaveLength(6);
  });

  it('Next Monday: numbers are in, and the weekly and monthly reports are ready', async () => {
    // Metrics are read 1 h, 24 h and 7 days after each post.
    for (const at of ['2027-01-10T12:00:00', '2027-01-16T12:00:00']) {
      deps.clock.now = local(at);
      while ((await collectDueMetrics(deps.worker, 50)) > 0);
    }
    const m = await ok(owner, 'get_metrics', { post_id: posts.tuesday });
    expect(JSON.stringify(m)).toContain('"7d"');
    const top = await ok(owner, 'top_posts', { brand: BRAND, days: 14 });
    expect(top.top.length).toBeGreaterThan(0);

    const week = await ok(owner, 'weekly_report_data', { brand: BRAND, week_start: '2027-01-04' });
    expect(week.totals.posts.current).toBeGreaterThanOrEqual(5);
    expect(week.top_posts.length).toBeGreaterThan(0);
    expect(Object.keys(week.by_platform)).toEqual(expect.arrayContaining([...PLATFORMS]));

    const month = await ok(owner, 'monthly_report_data', { brand: BRAND, month: '2027-01' });
    expect(month.month).toBe('2027-01');
    const pdf = await ok(owner, 'make_monthly_report', { brand: BRAND, month: '2027-01' });
    const res = await request(app).get(new URL(String(pdf.url)).pathname);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(
      Buffer.from(res.body as Buffer)
        .subarray(0, 4)
        .toString(),
    ).toBe('%PDF');
  }, 120_000);

  it('the trail: every human decision is audited with the person, and ops sees the week', async () => {
    const log = await ok(owner, 'get_activity_log', {
      brand: BRAND,
      // Audit rows carry the database's own time, not the test's clock.
      since: '2020-01-01T00:00:00Z',
      until: '2100-01-01T00:00:00Z',
      limit: 100,
    });
    const text = JSON.stringify(log);
    expect(text).toContain(OWNER);
    expect(text).toContain('post.publish');

    const ready = await request(app).get('/ready');
    expect(ready.status, ready.text).toBe(200);
    const metrics = await request(app)
      .get('/metrics')
      .set('Authorization', `Bearer ${METRICS_TOKEN}`);
    expect(metrics.status).toBe(200);
    expect(metrics.text).toMatch(/gsm_post_targets\{status="published"\} \d+/);
    expect(metrics.text).not.toContain(BRAND);

    // No secret anywhere in what Claude saw all week.
    const all = transcript.join('\n');
    for (const s of [
      TEST_KEY,
      SESSION_SECRET,
      METRICS_TOKEN,
      'tok-facebook',
      'tok-gbp',
      'lio-secret',
    ])
      expect(all.includes(s), s).toBe(false);
  });
});
