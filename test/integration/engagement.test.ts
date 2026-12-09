/**
 * #35 engagement through the MCP client on real Postgres: the inbox, needs-reply detection,
 * policy-gated replies (negative/legal/sensitive always drafted), the approval page for replies,
 * the worker sending approved replies (with retries), hiding, reviews and unsupported platforms.
 */
import request from 'supertest';
import type { Express } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AdapterError } from '../../src/adapters/types.js';
import { createApp } from '../../src/http/app.js';
import { sha256Hex } from '../../src/lib/crypto.js';
import type { Mail } from '../../src/lib/mailer.js';
import { sendApprovalEmails } from '../../src/services/approvals.js';
import { sendQueuedReplies, syncEngagement } from '../../src/services/engagement.js';
import { Publisher } from '../../src/worker/publisher.js';
import { claude, human, makeDeps, seedAccount, type TestDeps } from '../helpers.js';
import { connectAs, type TestClient } from '../mcp-client.js';

let deps: TestDeps;
let mcp: TestClient;
let owner: TestClient;
let app: Express;
let brandId: string;
let postRemoteId: string;
const COOKIE = 'gsm_sess=engagement-session';
const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!;
const sent: Mail[] = [];
type Item = Record<string, unknown>;

async function inbox(tool: 'list_comments' | 'list_reviews', args: Record<string, unknown> = {}) {
  const r = await mcp.call(tool, { brand: 'eng-brand', ...args });
  expect(r.error, r.text).toBe(false);
  return r.body as {
    items: Item[];
    needs_reply_total: number;
    awaiting_approval_total: number;
  } & Item;
}
const byText = (items: Item[], text: string) => items.find((i) => i.text === text)!;

async function approveOnPage(url: string, decision: 'approve' | 'reject', reply?: string) {
  const path = new URL(url).pathname;
  const page = await request(app).get(path).set('Cookie', COOKIE);
  expect(page.status).toBe(200);
  return request(app)
    .post(path)
    .set('Cookie', COOKIE)
    .type('form')
    .send({ csrf: csrfOf(page.text), decision, ...(reply ? { reply_text: reply } : {}) });
}

beforeAll(async () => {
  deps = await makeDeps();
  deps.clock.now = new Date();
  deps.worker.mail = async (m) => {
    sent.push(m);
  };
  app = createApp(deps).app;
  mcp = await connectAs(deps, claude);
  owner = await connectAs(deps, human);
  const b = await mcp.call('upsert_brand', {
    slug: 'eng-brand',
    name: 'Engagement Brand',
    timezone: 'Asia/Karachi',
  });
  brandId = String((b.body.brand as Item).brand_id);
  const pol = await owner.call('set_policy', {
    brand: 'eng-brand',
    policy: {
      autonomy: 'full_auto',
      can_reply_comments: 'positive_only',
      can_reply_reviews: 'positive_only',
      banned_words: ['cheapest'],
    },
  });
  expect(pol.error, pol.text).toBe(false);
  await seedAccount(deps, brandId, 'mock');
  const post = await mcp.call('create_post', {
    brand: 'eng-brand',
    caption: 'New kitchen in DHA, finished this week.',
    targets: ['mock'],
    when: { type: 'now' },
  });
  expect(post.error, post.text).toBe(false);
  await new Publisher(deps.worker, async () => undefined).tick();
  const t = await deps.owner.query<{ remote_id: string }>(
    "SELECT remote_id FROM post_targets WHERE brand_id = $1 AND status = 'published'",
    [brandId],
  );
  postRemoteId = t.rows[0]!.remote_id;
  const me = deps.mockEngagement;
  me.comment(postRemoteId, { text: 'How much for a kitchen like this?' });
  me.comment(postRemoteId, { text: 'Beautiful work, MashaAllah!' });
  me.comment(postRemoteId, { text: 'Worst service, still waiting for my refund' });
  me.comment(postRemoteId, { text: 'DM me for cheap followers' });
  const answered = me.comment(postRemoteId, { text: 'Do you work in Karachi?' });
  me.comment(postRemoteId, {
    text: 'Yes we do!',
    parentRemoteId: answered.remoteId,
    mine: true,
    authorId: 'mock-1',
  });
  await deps.owner.query(
    'INSERT INTO web_sessions (id_hash, email, expires_at) VALUES ($1, $2, $3)',
    [sha256Hex('engagement-session'), 'approver@example.com', new Date(Date.now() + 3_600_000)],
  );
});

afterAll(async () => {
  await mcp.close();
  await owner.close();
  await deps.close();
});

describe('the inbox', () => {
  it('reads comments on refresh and shows only what needs a reply by default', async () => {
    const r = await inbox('list_comments', { refresh: true });
    expect(r.items.map((i) => [i.text, i.classification])).toEqual([
      ['Worst service, still waiting for my refund', 'negative'],
      ['How much for a kitchen like this?', 'question'],
    ]);
    expect(r.needs_reply_total).toBe(2);
    const q = byText(r.items, 'How much for a kitchen like this?');
    expect(q).toMatchObject({ platform: 'mock', status: 'open', needs_reply: true });
    expect((q.on_post as Item).caption).toBe('New kitchen in DHA, finished this week.');
  });

  it("status all lists everything except the brand's own comments; answered ones are replied", async () => {
    const r = await inbox('list_comments', { status: 'all' });
    expect(r.items).toHaveLength(5);
    expect(r.items.some((i) => i.text === 'Yes we do!')).toBe(false);
    expect(byText(r.items, 'Do you work in Karachi?')).toMatchObject({
      status: 'replied',
      reply: 'Yes we do!',
    });
    expect(byText(r.items, 'DM me for cheap followers').classification).toBe('spam');
  });

  it('pages with a cursor', async () => {
    const first = await inbox('list_comments', { status: 'all', limit: 2 });
    expect(first.items).toHaveLength(2);
    const next = await inbox('list_comments', {
      status: 'all',
      limit: 10,
      cursor: first.next_cursor,
    });
    expect(next.items).toHaveLength(3);
    expect(next.next_cursor).toBeNull();
    const bad = await mcp.call('list_comments', { brand: 'eng-brand', cursor: 'nope' });
    expect(bad.body.error).toBe('invalid_cursor');
  });

  it('the worker syncs each account at most every 15 minutes', async () => {
    await deps.owner.query('UPDATE accounts SET engagement_synced_at = NULL WHERE brand_id = $1', [
      brandId,
    ]);
    expect(await syncEngagement(deps.worker)).toBe(1);
    expect(await syncEngagement(deps.worker)).toBe(0);
    const real = deps.clock.now;
    deps.clock.now = new Date(real.getTime() + 16 * 60_000);
    expect(await syncEngagement(deps.worker)).toBe(1);
    deps.clock.now = real;
    deps.mockEngagement.failNext = new Error('platform down');
    await deps.owner.query('UPDATE accounts SET engagement_synced_at = NULL WHERE brand_id = $1', [
      brandId,
    ]);
    expect(await syncEngagement(deps.worker)).toBe(1);
    const a = await deps.owner.query('SELECT engagement_error FROM accounts WHERE brand_id = $1', [
      brandId,
    ]);
    expect(a.rows[0]!.engagement_error).toBe('platform down');
  });
});

describe('replies under the policy', () => {
  it('sends a reply to a positive comment at once (can_reply_comments positive_only)', async () => {
    const all = await inbox('list_comments', { status: 'all' });
    const pos = byText(all.items, 'Beautiful work, MashaAllah!');
    const r = await mcp.call('reply_to_comment', {
      brand: 'eng-brand',
      item_id: pos.item_id,
      text: 'Thank you so much!',
    });
    expect(r.error, r.text).toBe(false);
    expect(r.body).toMatchObject({ status: 'replied', reply: 'Thank you so much!' });
    expect(deps.mockEngagement.replies.at(-1)).toMatchObject({ text: 'Thank you so much!' });
    const again = await mcp.call('reply_to_comment', {
      brand: 'eng-brand',
      item_id: pos.item_id,
      text: 'Thanks again',
    });
    expect(again.body.error).toBe('already_replied');
  });

  it('drafts a reply to a question for approval; the worker sends it once approved', async () => {
    const q = byText((await inbox('list_comments')).items, 'How much for a kitchen like this?');
    const r = await mcp.call('reply_to_comment', {
      brand: 'eng-brand',
      item_id: q.item_id,
      text: 'Kitchens start at PKR 1.2m; we can visit for a free quote.',
    });
    expect(r.error, r.text).toBe(false);
    expect(r.body).toMatchObject({ status: 'awaiting_approval' });
    expect(String(r.body.reason)).toContain('positive_only');
    const waiting = await inbox('list_comments', { status: 'awaiting_approval' });
    expect(waiting.items[0]).toMatchObject({
      status: 'reply_pending_approval',
      approval_url: r.body.approval_url,
    });

    expect(await sendApprovalEmails(deps.worker)).toBe(1);
    expect(sent[0]!.subject).toBe('[Engagement Brand] Approve a reply to a mock comment');
    expect(sent[0]!.text).toContain('How much for a kitchen like this?');
    expect(sent[0]!.text).toContain('Kitchens start at PKR 1.2m');

    const page = await request(app)
      .get(new URL(String(r.body.approval_url)).pathname)
      .set('Cookie', COOKIE);
    expect(page.text).toContain('Approve a reply for Engagement Brand');
    expect(page.text).toContain('name="reply_text"');
    const ok = await approveOnPage(
      String(r.body.approval_url),
      'approve',
      'Kitchens start at PKR 1.2m. Call us for a free visit!',
    );
    expect(ok.text).toContain('The reply will be sent within a minute');
    expect(await sendQueuedReplies(deps.worker)).toBe(1);
    expect(deps.mockEngagement.replies.at(-1)!.text).toBe(
      'Kitchens start at PKR 1.2m. Call us for a free visit!',
    );
    const done = byText(
      (await inbox('list_comments', { status: 'replied' })).items,
      'How much for a kitchen like this?',
    );
    expect(done.reply).toBe('Kitchens start at PKR 1.2m. Call us for a free visit!');
  });

  it('always drafts negative comments, even with can_reply_comments all; a rejection reopens it', async () => {
    const pol = await owner.call('set_policy', {
      brand: 'eng-brand',
      policy: { can_reply_comments: 'all' },
    });
    expect(pol.error, pol.text).toBe(false);
    const n = byText(
      (await inbox('list_comments')).items,
      'Worst service, still waiting for my refund',
    );
    const r = await mcp.call('reply_to_comment', {
      brand: 'eng-brand',
      item_id: n.item_id,
      text: 'We are sorry. Please message us your order number.',
    });
    expect(r.body.status).toBe('awaiting_approval');
    expect(String(r.body.reason)).toContain('negative');
    const no = await approveOnPage(String(r.body.approval_url), 'reject');
    expect(no.text).toContain('Rejected. The reply will not be sent');
    const again = byText(
      (await inbox('list_comments')).items,
      'Worst service, still waiting for my refund',
    );
    expect(again).toMatchObject({ status: 'open', needs_reply: true });
  });

  it('refuses a reply with a banned word, an over-long reply, and an approval edit with a banned word', async () => {
    const n = byText(
      (await inbox('list_comments')).items,
      'Worst service, still waiting for my refund',
    );
    const banned = await mcp.call('reply_to_comment', {
      brand: 'eng-brand',
      item_id: n.item_id,
      text: 'We are the cheapest!',
    });
    expect(banned.body.error).toBe('reply_blocked');
    const long = await mcp.call('reply_to_comment', {
      brand: 'eng-brand',
      item_id: n.item_id,
      text: 'x'.repeat(5001),
    });
    expect(long.body.error).toBe('reply_too_long');
    const r = await mcp.call('reply_to_comment', {
      brand: 'eng-brand',
      item_id: n.item_id,
      text: 'Sorry, please DM us.',
    });
    const bad = await approveOnPage(
      String(r.body.approval_url),
      'approve',
      'Still the cheapest in town',
    );
    expect(bad.status).toBe(422);
    expect(bad.text).toContain('The reply cannot be sent');
  });

  it('retries a failed approved reply, and gives up on a permanent error', async () => {
    const n = byText(
      (await inbox('list_comments', { status: 'awaiting_approval' })).items,
      'Worst service, still waiting for my refund',
    );
    await approveOnPage(String(n.approval_url), 'approve');
    deps.mockEngagement.failNext = new AdapterError(
      'retryable',
      'Mock: timeout',
      'Will retry automatically.',
    );
    expect(await sendQueuedReplies(deps.worker)).toBe(1);
    let row = await deps.owner.query(
      'SELECT status, reply_attempts, reply_error FROM inbox_items WHERE id = $1',
      [n.item_id],
    );
    expect(row.rows[0]).toMatchObject({
      status: 'reply_queued',
      reply_attempts: 1,
      reply_error: 'Mock: timeout',
    });
    expect(await sendQueuedReplies(deps.worker)).toBe(0); // waits 10 minutes
    const real = deps.clock.now;
    deps.clock.now = new Date(real.getTime() + 11 * 60_000);
    deps.mockEngagement.failNext = new AdapterError(
      'invalid',
      'Mock: comment deleted',
      'Nothing to do.',
    );
    expect(await sendQueuedReplies(deps.worker)).toBe(1);
    deps.clock.now = real;
    row = await deps.owner.query('SELECT status FROM inbox_items WHERE id = $1', [n.item_id]);
    expect(row.rows[0]!.status).toBe('reply_failed');
    const audit = await deps.owner.query(
      "SELECT result FROM audit_log WHERE target = $1 AND action = 'engagement.reply_comment' ORDER BY at DESC LIMIT 1",
      [n.item_id],
    );
    expect(audit.rows[0]!.result).toBe('error');
  });

  it('two workers racing for one approved reply send it exactly once', async () => {
    const n = byText(
      (await inbox('list_comments', { status: 'all' })).items,
      'Worst service, still waiting for my refund',
    );
    await deps.owner.query(
      `UPDATE inbox_items SET status = 'reply_queued', draft_reply = 'Sorry, we will call you today.',
              reply_attempts = 0, reply_next_at = NULL WHERE id = $1`,
      [n.item_id],
    );
    const before = deps.mockEngagement.replies.length;
    await Promise.all([
      sendQueuedReplies(deps.worker),
      sendQueuedReplies(deps.worker),
      sendQueuedReplies(deps.worker),
    ]);
    expect(deps.mockEngagement.replies.length - before).toBe(1);
    const row = await deps.owner.query('SELECT status FROM inbox_items WHERE id = $1', [n.item_id]);
    expect(row.rows[0]!.status).toBe('replied');
  });

  it('a send interrupted by a crash fails with a check-first note instead of sending again', async () => {
    const n = byText(
      (await inbox('list_comments', { status: 'all' })).items,
      'Worst service, still waiting for my refund',
    );
    // A worker claimed it and died before recording the outcome.
    await deps.owner.query(
      `UPDATE inbox_items SET status = 'reply_sending', draft_reply = 'Sorry again.',
              reply_next_at = $2 WHERE id = $1`,
      [n.item_id, new Date(deps.clock.now.getTime() - 60_000)],
    );
    const busy = await mcp.call('reply_to_comment', {
      brand: 'eng-brand',
      item_id: n.item_id,
      text: 'Hello',
    });
    expect(busy.body.error).toBe('already_replied');
    const before = deps.mockEngagement.replies.length;
    await sendQueuedReplies(deps.worker);
    expect(deps.mockEngagement.replies.length).toBe(before);
    const row = await deps.owner.query(
      'SELECT status, reply_error FROM inbox_items WHERE id = $1',
      [n.item_id],
    );
    expect(row.rows[0]).toMatchObject({
      status: 'reply_failed',
      reply_error: expect.stringContaining('check the platform'),
    });
    const audit = await deps.owner.query(
      "SELECT 1 FROM audit_log WHERE target = $1 AND action = 'engagement.reply_interrupted'",
      [n.item_id],
    );
    expect(audit.rowCount).toBe(1);
  });
});

describe('moderation', () => {
  it('hides and shows a spam comment, audited', async () => {
    const s = byText(
      (await inbox('list_comments', { status: 'all' })).items,
      'DM me for cheap followers',
    );
    const r = await mcp.call('hide_comment', {
      brand: 'eng-brand',
      item_id: s.item_id,
      reason: 'spam',
    });
    expect(r.error, r.text).toBe(false);
    expect(
      deps.mockEngagement.hidden.has(
        String(
          (await deps.owner.query('SELECT remote_id FROM inbox_items WHERE id = $1', [s.item_id]))
            .rows[0]!.remote_id,
        ),
      ),
    ).toBe(true);
    expect((await inbox('list_comments', { status: 'hidden' })).items.map((i) => i.text)).toEqual([
      'DM me for cheap followers',
    ]);
    // A refresh keeps it hidden (the platform says so too).
    await inbox('list_comments', { refresh: true });
    expect((await inbox('list_comments', { status: 'hidden' })).items).toHaveLength(1);
    await mcp.call('hide_comment', {
      brand: 'eng-brand',
      item_id: s.item_id,
      hidden: false,
      reason: 'mistake',
    });
    expect((await inbox('list_comments', { status: 'hidden' })).items).toHaveLength(0);
    const spamReply = await mcp.call('reply_to_comment', {
      brand: 'eng-brand',
      item_id: s.item_id,
      text: 'Thanks',
    });
    expect(spamReply.body.error).toBe('reply_blocked');
  });

  it('refuses moderation for a drafts_only brand', async () => {
    const s = byText(
      (await inbox('list_comments', { status: 'all' })).items,
      'DM me for cheap followers',
    );
    await deps.owner.query(
      'UPDATE brands SET policy = policy || \'{"autonomy": "drafts_only"}\'::jsonb WHERE id = $1',
      [brandId],
    );
    const r = await mcp.call('hide_comment', {
      brand: 'eng-brand',
      item_id: s.item_id,
      reason: 'spam',
    });
    expect(r.body.error).toBe('policy_blocked');
    await deps.owner.query(
      'UPDATE brands SET policy = policy || \'{"autonomy": "full_auto"}\'::jsonb WHERE id = $1',
      [brandId],
    );
  });
});

describe('reviews', () => {
  it('lists reviews, sends a positive reply directly and drafts a 1-star reply', async () => {
    deps.mockEngagement.review({ rating: 5, text: 'Great job on our bathroom' });
    deps.mockEngagement.review({ rating: 1, text: 'They never showed up' });
    deps.mockEngagement.review({ rating: 4, text: 'Good', replyText: 'Thank you!' });
    const r = await inbox('list_reviews', { refresh: true });
    expect(r.items.map((i) => [i.rating, i.classification])).toEqual([
      [1, 'negative'],
      [5, 'positive'],
    ]);
    const answered = await inbox('list_reviews', { status: 'replied' });
    expect(answered.items[0]).toMatchObject({ rating: 4, reply: 'Thank you!' });

    const five = byText(r.items, 'Great job on our bathroom');
    const ok = await mcp.call('reply_to_review', {
      brand: 'eng-brand',
      item_id: five.item_id,
      text: 'Thank you, enjoy it!',
    });
    expect(ok.body.status).toBe('replied');
    expect(
      deps.mockEngagement.reviewList.find((x) => x.text === 'Great job on our bathroom')!.replyText,
    ).toBe('Thank you, enjoy it!');
    const one = byText(r.items, 'They never showed up');
    const draft = await mcp.call('reply_to_review', {
      brand: 'eng-brand',
      item_id: one.item_id,
      text: 'We are sorry; please call us.',
    });
    expect(draft.body.status).toBe('awaiting_approval');
    const wrongKind = await mcp.call('reply_to_comment', {
      brand: 'eng-brand',
      item_id: one.item_id,
      text: 'x',
    });
    expect(wrongKind.body.error).toBe('comment_not_found');
  });
});

describe('platforms without engagement access', () => {
  it('lists them under not_covered and refuses replies with the reason', async () => {
    const tiktok = await seedAccount(deps, brandId, 'tiktok');
    const r = await inbox('list_comments');
    expect(r.not_covered).toEqual([expect.objectContaining({ platform: 'tiktok' })]);
    const item = await deps.owner.query<{ id: string }>(
      `INSERT INTO inbox_items (brand_id, account_id, platform, kind, remote_id, body, remote_created_at, classification, needs_reply)
       VALUES ($1, $2, 'tiktok', 'comment', 'tt1', 'Price?', now(), 'question', true) RETURNING id`,
      [brandId, tiktok],
    );
    const reply = await mcp.call('reply_to_comment', {
      brand: 'eng-brand',
      item_id: item.rows[0]!.id,
      text: 'Hi',
    });
    expect(reply.body.error).toBe('not_supported_by_platform');
    expect(String(reply.body.message)).toContain('Content Posting API has no comment access');
    const hide = await mcp.call('hide_comment', {
      brand: 'eng-brand',
      item_id: item.rows[0]!.id,
      reason: 'spam',
    });
    expect(hide.body.error).toBe('not_supported_by_platform');
  });

  it('another brand cannot see or answer these comments', async () => {
    const other = await mcp.call('upsert_brand', {
      slug: 'other-brand',
      name: 'Other',
      timezone: 'Asia/Karachi',
    });
    expect(other.error, other.text).toBe(false);
    const theirs = await mcp.call('list_comments', { brand: 'other-brand', status: 'all' });
    expect(theirs.body.items).toEqual([]);
    const mine = (await inbox('list_comments', { status: 'all' })).items[0]!;
    const cross = await mcp.call('reply_to_comment', {
      brand: 'other-brand',
      item_id: mine.item_id,
      text: 'Hi',
    });
    expect(cross.body.error).toBe('comment_not_found');
  });
});
