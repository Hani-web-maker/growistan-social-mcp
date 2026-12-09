/**
 * #37 approval links: emailed to the brand's owners/managers (transactional outbox, retries),
 * and a phone-friendly page where a person can edit a caption before approving it. Edited
 * captions are checked against the platform rules and the brand policy like create_post.
 */
import request from 'supertest';
import type { Express } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/http/app.js';
import { sha256Hex } from '../../src/lib/crypto.js';
import type { Mail } from '../../src/lib/mailer.js';
import { sendApprovalEmails } from '../../src/services/approvals.js';
import { upsertBrand } from '../../src/services/brands.js';
import { createPost, getPost } from '../../src/services/posts.js';
import { claude, makeDeps, seedAccount, type TestDeps } from '../helpers.js';

let deps: TestDeps;
let app: Express;
let brandId: string;
const COOKIE = 'gsm_sess=approval-links-session';
const sent: Mail[] = [];
let failNext = false;
let n = 0;

const pathOf = (u: string) => new URL(u).pathname;
const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!;

async function pendingPost(caption = 'New kitchen finished in DHA. Call us for a free quote.') {
  n += 1;
  const r = await createPost(deps, claude, {
    brand: 'apvbrand',
    caption,
    media_ids: [],
    per_platform: {},
    targets: ['mock'],
    when: { type: 'at', local: `2027-02-${String(n).padStart(2, '0')}T10:00` },
  });
  expect(r.status).toBe('pending_approval');
  return { postId: String(r.post_id), url: String(r.approval_url) };
}

beforeAll(async () => {
  deps = await makeDeps();
  deps.clock.now = new Date();
  const mailer = async (m: Mail) => {
    if (failNext) {
      failNext = false;
      throw new Error('SMTP 451 temporary failure');
    }
    sent.push(m);
  };
  deps.mail = mailer;
  deps.worker.mail = mailer;
  app = createApp(deps).app;
  const r = await upsertBrand(deps, claude, {
    slug: 'apvbrand',
    name: 'Approval Brand',
    timezone: 'Asia/Karachi',
  });
  brandId = (r.brand as { brand_id: string }).brand_id;
  // Set directly: loosening spacing through set_policy would itself wait for an approval.
  await deps.owner.query('UPDATE brands SET policy = $2 WHERE id = $1', [
    brandId,
    JSON.stringify({
      autonomy: 'approve_first',
      banned_words: ['guaranteed'],
      min_minutes_between_posts: 0,
      duplicate_window_days: 0,
    }),
  ]);
  await seedAccount(deps, brandId, 'mock');
  await deps.owner.query(
    'INSERT INTO web_sessions (id_hash, email, expires_at) VALUES ($1, $2, $3)',
    [sha256Hex('approval-links-session'), 'approver@example.com', new Date(Date.now() + 3_600_000)],
  );
});
afterAll(async () => deps.close());

describe('approval emails', () => {
  it('emails a new approval once, to the admins when the brand has no owner or manager', async () => {
    const { url } = await pendingPost();
    expect(await sendApprovalEmails(deps.worker)).toBe(1);
    expect(await sendApprovalEmails(deps.worker)).toBe(0);
    expect(sent).toHaveLength(1);
    const m = sent[0]!;
    expect(m.to).toEqual(['approver@example.com']);
    expect(m.subject).toBe('[Approval Brand] Approve a post for mock');
    expect(m.text).toContain(url);
    expect(m.text).toContain('New kitchen finished in DHA');
    expect(m.text).toContain('2027-02-01 10:00');
    expect(m.text).toContain('sign in with your Google account');
    expect(m.text).toContain('works once and expires');
    const row = await deps.owner.query(
      "SELECT notified_to FROM approvals WHERE brand_id = $1 AND status = 'pending'",
      [brandId],
    );
    expect(row.rows[0]!.notified_to).toEqual(['approver@example.com']);
    const audit = await deps.owner.query(
      "SELECT count(*)::int AS n FROM audit_log WHERE brand_id = $1 AND action = 'approval.emailed'",
      [brandId],
    );
    expect(audit.rows[0]!.n).toBe(1);
  });

  it("goes to the brand's owners and managers, not viewers", async () => {
    for (const [email, role] of [
      ['owner@client.example', 'owner'],
      ['manager@client.example', 'manager'],
      ['viewer@client.example', 'viewer'],
    ]) {
      await deps.owner.query(
        "INSERT INTO users (email, created_by) VALUES ($1, 'test') ON CONFLICT DO NOTHING",
        [email],
      );
      await deps.owner.query(
        "INSERT INTO brand_members (brand_id, user_email, role, created_by) VALUES ($1, $2, $3, 'test')",
        [brandId, email, role],
      );
    }
    sent.length = 0;
    await pendingPost('Second post for the client team.');
    expect(await sendApprovalEmails(deps.worker)).toBe(1);
    expect(sent[0]!.to).toEqual(['manager@client.example', 'owner@client.example']);
  });

  it('retries a failed send after 10 minutes, and records the error', async () => {
    sent.length = 0;
    failNext = true;
    await pendingPost('Third post, the mail server is down.');
    expect(await sendApprovalEmails(deps.worker)).toBe(1);
    const row = await deps.owner.query(
      "SELECT notify_attempts, notify_error, notified_at FROM approvals WHERE brand_id = $1 AND notified_at IS NULL AND status = 'pending'",
      [brandId],
    );
    expect(row.rows[0]).toMatchObject({
      notify_attempts: 1,
      notify_error: 'SMTP 451 temporary failure',
    });
    expect(await sendApprovalEmails(deps.worker)).toBe(0); // waits
    const real = deps.clock.now;
    deps.clock.now = new Date(real.getTime() + 11 * 60_000);
    expect(await sendApprovalEmails(deps.worker)).toBe(1);
    deps.clock.now = real;
    expect(sent).toHaveLength(1);
  });

  it('does nothing without SMTP (the link is still in the tool response)', async () => {
    await pendingPost('Fourth post, no SMTP.');
    const noMail = { ...deps.worker };
    delete noMail.mail;
    expect(await sendApprovalEmails(noMail)).toBe(0);
  });
});

describe('editing a caption on the approval page', () => {
  it('shows an editable caption, and approving publishes the edited version', async () => {
    const { postId, url } = await pendingPost('Original caption with a typo: kitchn.');
    const p = pathOf(url);
    const page = await request(app).get(p).set('Cookie', COOKIE);
    expect(page.status).toBe(200);
    expect(page.text).toContain('<textarea');
    expect(page.text).toContain('Original caption with a typo: kitchn.');
    expect(page.text).toContain('name="viewport"');
    const field = /name="(caption_[0-9a-f-]+)"/.exec(page.text)![1]!;

    const ok = await request(app)
      .post(p)
      .set('Cookie', COOKIE)
      .type('form')
      .send({
        csrf: csrfOf(page.text),
        decision: 'approve',
        [field]: 'Fixed caption: kitchen.\r\nSecond line.',
      });
    expect(ok.status).toBe(200);
    expect(ok.text).toContain('Approved with your caption changes');
    const t = await deps.owner.query(
      "SELECT status, content->>'caption' AS caption, caption_norm FROM post_targets WHERE post_id = $1",
      [postId],
    );
    expect(t.rows[0]).toMatchObject({
      status: 'scheduled',
      caption: 'Fixed caption: kitchen.\nSecond line.',
      caption_norm: 'fixed caption kitchen second line',
    });
    const post = await deps.owner.query('SELECT overrides FROM posts WHERE id = $1', [postId]);
    expect(post.rows[0]!.overrides.per_platform.mock.caption).toBe(
      'Fixed caption: kitchen.\nSecond line.',
    );
    const audit = await deps.owner.query(
      "SELECT actor, before, after FROM audit_log WHERE action = 'approval.caption_edited' AND target = $1",
      [postId],
    );
    expect(audit.rows[0]).toMatchObject({
      before: { mock: 'Original caption with a typo: kitchn.' },
      after: { mock: 'Fixed caption: kitchen.\nSecond line.' },
    });
    expect(JSON.stringify(audit.rows[0]!.actor)).toContain('approver@example.com');
    expect((await getPost(deps, claude, postId)).status).toBe('scheduled');
  });

  it('refuses an edit that breaks the brand policy, and leaves the approval pending', async () => {
    const { postId, url } = await pendingPost('A caption that is fine.');
    const p = pathOf(url);
    const page = await request(app).get(p).set('Cookie', COOKIE);
    const field = /name="(caption_[0-9a-f-]+)"/.exec(page.text)![1]!;
    const bad = await request(app)
      .post(p)
      .set('Cookie', COOKIE)
      .type('form')
      .send({ csrf: csrfOf(page.text), decision: 'approve', [field]: 'Results guaranteed!' });
    expect(bad.status).toBe(422);
    expect(bad.text).toContain('banned word &#34;guaranteed&#34;');
    expect((await getPost(deps, claude, postId)).status).toBe('pending_approval');

    // An unchanged caption approves as is.
    const ok = await request(app)
      .post(p)
      .set('Cookie', COOKIE)
      .type('form')
      .send({ csrf: csrfOf(page.text), decision: 'approve', [field]: 'A caption that is fine.' });
    expect(ok.text).toContain('Approved. The post will publish');
  });

  it('refuses an edit that breaks the platform rules', async () => {
    const { url } = await pendingPost('Short caption.');
    const p = pathOf(url);
    const page = await request(app).get(p).set('Cookie', COOKIE);
    const field = /name="(caption_[0-9a-f-]+)"/.exec(page.text)![1]!;
    const bad = await request(app)
      .post(p)
      .set('Cookie', COOKIE)
      .type('form')
      .send({ csrf: csrfOf(page.text), decision: 'approve', [field]: 'x'.repeat(66_000) });
    expect(bad.status, bad.text.slice(0, 2000)).toBe(422);
    expect(bad.text).toContain('mock:');
  });

  it('refuses a control character in the edited text, not a server error', async () => {
    const { postId, url } = await pendingPost('Caption before.');
    const p = pathOf(url);
    const page = await request(app).get(p).set('Cookie', COOKIE);
    const field = /name="(caption_[0-9a-f-]+)"/.exec(page.text)![1]!;
    const bad = await request(app)
      .post(p)
      .set('Cookie', COOKIE)
      .type('form')
      .send({ csrf: csrfOf(page.text), decision: 'approve', [field]: 'Hello\u0000world' });
    expect(bad.status).toBe(422);
    expect(bad.text).toContain('control character');
    expect((await getPost(deps, claude, postId)).status).toBe('pending_approval');
  });

  it('answers an oversized form with 413, not a server error', async () => {
    const { url } = await pendingPost('Oversized form.');
    const p = pathOf(url);
    const page = await request(app).get(p).set('Cookie', COOKIE);
    const big = await request(app)
      .post(p)
      .set('Cookie', COOKIE)
      .type('form')
      .send({ csrf: csrfOf(page.text), decision: 'approve', note: 'y'.repeat(500_000) });
    expect(big.status).toBe(413);
    expect(big.body.error).toBe('request_too_large');
  });

  it('a rejection ignores edits', async () => {
    const { postId, url } = await pendingPost('Rejected caption.');
    const p = pathOf(url);
    const page = await request(app).get(p).set('Cookie', COOKIE);
    const field = /name="(caption_[0-9a-f-]+)"/.exec(page.text)![1]!;
    await request(app)
      .post(p)
      .set('Cookie', COOKIE)
      .type('form')
      .send({ csrf: csrfOf(page.text), decision: 'reject', [field]: 'Results guaranteed!' });
    const t = await deps.owner.query(
      "SELECT content->>'caption' AS c FROM post_targets WHERE post_id = $1",
      [postId],
    );
    expect(t.rows[0]!.c).toBe('Rejected caption.');
    expect((await getPost(deps, claude, postId)).status).toBe('rejected');
  });
});
