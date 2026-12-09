import { z } from 'zod';
import { AdapterError, type PublishAccount } from '../adapters/types.js';
import type { Caller, Deps } from '../context.js';
import { tx } from '../db/pool.js';
import { audit, many, one, type AccountRow, type BrandRow } from '../db/repo.js';
import { asActor, withScope } from '../db/scope.js';
import type { EngagementClient, RemoteComment, RemoteReview } from '../engagement/clients.js';
import { classify, needsReply, type Classification } from '../engagement/classify.js';
import { engagementSupport } from '../engagement/registry.js';
import { ToolError } from '../lib/errors.js';
import { formatLocal } from '../lib/time.js';
import { replyDecision } from '../policy/engine.js';
import { accessToken } from './accounts.js';
import { approvalUrl, createApproval } from './approvals.js';
import { policyOf, requireBrand } from './brands.js';

/**
 * Engagement (#35): the unified inbox of comments and reviews, replies and hiding. The worker
 * syncs each account every 15 minutes; list_comments / list_reviews can also refresh now.
 * Replies go out directly only when the policy allows (replyDecision); everything else becomes
 * an approval link, and the worker sends it once a human approves. Design: docs/design/manager.md
 */

export interface InboxRow {
  id: string;
  brand_id: string;
  account_id: string;
  platform: string;
  kind: 'comment' | 'review';
  remote_id: string;
  post_remote_id: string | null;
  parent_remote_id: string | null;
  target_id: string | null;
  author_name: string | null;
  body: string;
  rating: number | null;
  remote_created_at: Date;
  mine: boolean;
  hidden: boolean;
  classification: Classification;
  signals: string[];
  needs_reply: boolean;
  status: string;
  draft_reply: string | null;
  approval_id: string | null;
  reply_text: string | null;
  replied_at: Date | null;
  reply_error: string | null;
}

const WORKER = 'system:worker';
/** Comments are read on posts published in the last this-many days (newest 25 posts). */
const COMMENT_WINDOW_DAYS = 30;
const POSTS_PER_SYNC = 25;

/** Longest reply each platform accepts (characters). */
export const REPLY_MAX: Record<string, number> = {
  // developers.facebook.com/docs/graph-api/reference/object/comments (message) — 8,000
  facebook: 8000,
  // Instagram comments: 2,200 characters (help.instagram.com, same as captions)
  instagram: 2200,
  // Threads: 500 characters per post or reply (developers.facebook.com/docs/threads/overview)
  threads: 500,
  // YouTube comments: 10,000 characters (developers.google.com/youtube/v3/docs/comments)
  youtube: 10000,
  // Business Profile review replies: 4,096 bytes (developers.google.com/my-business/reference/rest/v4/accounts.locations.reviews/updateReply)
  gbp: 4096,
  // LinkedIn comments: 1,250 characters (linkedin.com/help/linkedin/answer/a528176)
  linkedin_org: 1250,
  mock: 5000,
};

function toAccount(a: AccountRow, token: string): PublishAccount {
  return { id: a.id, remoteId: a.remote_id, token, meta: a.meta };
}

async function upsertComment(
  deps: Deps,
  a: AccountRow,
  target: { id: string; remote_id: string },
  c: RemoteComment,
): Promise<void> {
  const t = classify(c.text);
  await deps.db.query(
    `INSERT INTO inbox_items (brand_id, account_id, platform, kind, remote_id, post_remote_id,
        parent_remote_id, target_id, author_name, author_id, body, remote_created_at, mine, hidden,
        classification, signals, needs_reply)
     VALUES ($1,$2,$3,'comment',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
     ON CONFLICT (account_id, kind, remote_id) DO UPDATE SET
        body = EXCLUDED.body, hidden = EXCLUDED.hidden, classification = EXCLUDED.classification,
        signals = EXCLUDED.signals, updated_at = now(),
        status = CASE WHEN EXCLUDED.hidden AND inbox_items.status = 'open' THEN 'hidden'
                      WHEN NOT EXCLUDED.hidden AND inbox_items.status = 'hidden' THEN 'open'
                      ELSE inbox_items.status END,
        needs_reply = EXCLUDED.needs_reply AND inbox_items.status IN ('open', 'hidden')`,
    [
      a.brand_id,
      a.id,
      a.platform,
      c.remoteId,
      target.remote_id,
      c.parentRemoteId,
      target.id,
      c.authorName,
      c.authorId,
      c.text,
      c.createdAt,
      c.mine,
      c.hidden,
      t.classification,
      t.signals,
      needsReply(t.classification, 'comment', { mine: c.mine, hidden: c.hidden, replied: false }),
    ],
  );
}

async function upsertReview(deps: Deps, a: AccountRow, r: RemoteReview): Promise<void> {
  const t = classify(r.text, r.rating);
  const replied = r.replyText !== null;
  await deps.db.query(
    `INSERT INTO inbox_items (brand_id, account_id, platform, kind, remote_id, author_name, body,
        rating, remote_created_at, classification, signals, needs_reply, status, reply_text)
     VALUES ($1,$2,$3,'review',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (account_id, kind, remote_id) DO UPDATE SET
        body = EXCLUDED.body, rating = EXCLUDED.rating, classification = EXCLUDED.classification,
        signals = EXCLUDED.signals, updated_at = now(),
        reply_text = COALESCE(EXCLUDED.reply_text, inbox_items.reply_text),
        status = CASE WHEN EXCLUDED.reply_text IS NOT NULL AND inbox_items.status = 'open'
                      THEN 'replied' ELSE inbox_items.status END,
        needs_reply = EXCLUDED.needs_reply AND inbox_items.status = 'open'`,
    [
      a.brand_id,
      a.id,
      a.platform,
      r.remoteId,
      r.authorName,
      r.text,
      r.rating,
      r.createdAt,
      t.classification,
      t.signals,
      needsReply(t.classification, 'review', { mine: false, hidden: false, replied }),
      replied ? 'replied' : 'open',
      r.replyText,
    ],
  );
}

/** Read new comments and reviews of one account (already in its brand's scope). */
export async function syncAccount(
  deps: Deps,
  a: AccountRow,
): Promise<{ comments: number; reviews: number }> {
  const client = deps.engagement.get(a.platform);
  if (!client) return { comments: 0, reviews: 0 };
  const account = toAccount(a, await accessToken(deps, a));
  let comments = 0;
  let reviews = 0;
  if (client.comments.supported && client.listComments) {
    const targets = await many<{ id: string; remote_id: string }>(
      deps.db,
      `SELECT id, remote_id FROM post_targets
        WHERE brand_id = $1 AND account_id = $2 AND status = 'published' AND remote_id IS NOT NULL
          AND published_at > $3
        ORDER BY published_at DESC LIMIT $4`,
      [
        a.brand_id,
        a.id,
        new Date(deps.now().getTime() - COMMENT_WINDOW_DAYS * 86_400_000),
        POSTS_PER_SYNC,
      ],
    );
    for (const t of targets) {
      for (const c of await client.listComments(account, t.remote_id)) {
        await upsertComment(deps, a, t, c);
        comments += 1;
      }
    }
    // A comment that has a reply from the account itself was answered (in the app or by us).
    await deps.db.query(
      `UPDATE inbox_items i SET status = 'replied', needs_reply = false,
              reply_text = COALESCE(i.reply_text, r.body), replied_at = COALESCE(i.replied_at, r.remote_created_at)
         FROM inbox_items r
        WHERE i.account_id = $1 AND r.account_id = $1 AND r.mine AND r.kind = 'comment'
          AND r.parent_remote_id = i.remote_id AND i.status IN ('open', 'reply_failed')`,
      [a.id],
    );
  }
  if (client.reviews.supported && client.listReviews) {
    for (const r of await client.listReviews(account)) {
      await upsertReview(deps, a, r);
      reviews += 1;
    }
  }
  await deps.db.query(
    'UPDATE accounts SET engagement_synced_at = $2, engagement_error = NULL WHERE id = $1',
    [a.id, deps.now()],
  );
  return { comments, reviews };
}

/** Worker: sync accounts that are due (every 15 minutes each). */
export async function syncEngagement(deps: Deps, limit = 5): Promise<number> {
  const platforms = [...deps.engagement.values()]
    .filter((c) => c.comments.supported || c.reviews.supported)
    .map((c) => c.platform);
  const due = await many<{ account_id: string; brand_id: string }>(
    deps.db,
    'SELECT * FROM worker_engagement_due($1, $2, $3)',
    [deps.now(), platforms, limit],
  );
  for (const d of due) {
    await withScope({ user: WORKER, brandId: d.brand_id }, async () => {
      const a = await one<AccountRow>(deps.db, 'SELECT * FROM accounts WHERE id = $1', [
        d.account_id,
      ]);
      if (!a) return;
      try {
        await syncAccount(deps, a);
      } catch (err) {
        deps.log.warn({ err, account: a.id }, 'engagement sync failed');
        await deps.db.query(
          'UPDATE accounts SET engagement_synced_at = $2, engagement_error = $3 WHERE id = $1',
          [a.id, deps.now(), (err as Error).message.slice(0, 500)],
        );
      }
    });
  }
  return due.length;
}

// ---------------- inbox tools ----------------

export const ListInboxInput = z.object({
  brand: z.string(),
  status: z
    .enum(['needs_reply', 'open', 'awaiting_approval', 'replied', 'hidden', 'all'])
    .default('needs_reply')
    .describe(
      'needs_reply (default): questions, complaints, legal and sensitive items not yet answered. awaiting_approval: replies waiting for a human.',
    ),
  platform: z.string().max(40).optional(),
  refresh: z
    .boolean()
    .optional()
    .describe('Read the platforms now instead of using the last sync (up to 15 min old).'),
  cursor: z.string().max(200).optional(),
  limit: z.number().int().min(1).max(50).default(20),
});

const STATUS_FILTER: Record<string, string> = {
  needs_reply: 'i.needs_reply',
  open: "i.status = 'open'",
  awaiting_approval: "i.status IN ('reply_pending_approval', 'reply_queued', 'reply_sending')",
  replied: "i.status = 'replied'",
  hidden: 'i.hidden',
  all: 'true',
};

async function refreshBrand(deps: Deps, brand: BrandRow, platform?: string): Promise<string[]> {
  const errors: string[] = [];
  const accounts = await many<AccountRow>(
    deps.db,
    "SELECT * FROM accounts WHERE brand_id = $1 AND status = 'active' AND ($2::text IS NULL OR platform = $2)",
    [brand.id, platform ?? null],
  );
  for (const a of accounts) {
    if (!deps.engagement.has(a.platform)) continue;
    try {
      await syncAccount(deps, a);
    } catch (err) {
      errors.push(`${a.platform} (${a.display_name}): ${(err as Error).message}`);
    }
  }
  return errors;
}

async function listInbox(
  deps: Deps,
  caller: Caller,
  input: z.infer<typeof ListInboxInput>,
  kind: 'comment' | 'review',
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, input.brand);
    const errors = input.refresh ? await refreshBrand(deps, brand, input.platform) : [];
    let before: { at: Date; id: string } | null = null;
    if (input.cursor) {
      const [iso, id] = Buffer.from(input.cursor, 'base64url').toString().split('|');
      const at = new Date(iso ?? '');
      if (!id || Number.isNaN(at.getTime()))
        throw new ToolError(
          'invalid_cursor',
          'The cursor is not valid.',
          'Call again without cursor.',
        );
      before = { at, id };
    }
    const rows = await many<
      InboxRow & { caption: string | null; post_url: string | null; account_name: string }
    >(
      deps.db,
      `SELECT i.*, t.content->>'caption' AS caption, t.remote_url AS post_url, a.display_name AS account_name
         FROM inbox_items i
         JOIN accounts a ON a.id = i.account_id
         LEFT JOIN post_targets t ON t.id = i.target_id
        WHERE i.brand_id = $1 AND i.kind = $2 AND NOT i.mine AND ${STATUS_FILTER[input.status]}
          AND ($3::text IS NULL OR i.platform = $3)
          AND ($4::timestamptz IS NULL OR (i.remote_created_at, i.id) < ($4, $5::uuid))
        ORDER BY i.remote_created_at DESC, i.id DESC
        LIMIT $6`,
      [
        brand.id,
        kind,
        input.platform ?? null,
        before?.at ?? null,
        before?.id ?? null,
        input.limit + 1,
      ],
    );
    const page = rows.slice(0, input.limit);
    const counts = await one<{ needs_reply: string; awaiting: string }>(
      deps.db,
      `SELECT count(*) FILTER (WHERE needs_reply)::text AS needs_reply,
              count(*) FILTER (WHERE status IN ('reply_pending_approval', 'reply_queued', 'reply_sending'))::text AS awaiting
         FROM inbox_items WHERE brand_id = $1 AND kind = $2 AND NOT mine`,
      [brand.id, kind],
    );
    const items = [];
    for (const r of page) {
      const url =
        r.status === 'reply_pending_approval'
          ? await approvalUrl(deps, brand.id, r.approval_id)
          : null;
      items.push({
        item_id: r.id,
        platform: r.platform,
        account: r.account_name,
        author: r.author_name,
        text: r.body,
        ...(r.rating !== null ? { rating: r.rating } : {}),
        at_local: formatLocal(r.remote_created_at, brand.timezone),
        classification: r.classification,
        ...(r.signals.length ? { signals: r.signals } : {}),
        needs_reply: r.needs_reply,
        status: r.status,
        ...(r.parent_remote_id ? { is_reply_to_another_comment: true } : {}),
        ...(r.caption !== null
          ? {
              on_post: {
                caption: r.caption.length > 120 ? `${r.caption.slice(0, 120)}…` : r.caption,
                url: r.post_url,
              },
            }
          : {}),
        ...(r.draft_reply ? { draft_reply: r.draft_reply } : {}),
        ...(url ? { approval_url: url } : {}),
        ...(r.reply_text ? { reply: r.reply_text } : {}),
        ...(r.reply_error ? { reply_error: r.reply_error } : {}),
      });
    }
    const last = page[page.length - 1];
    const support = [
      ...new Set(
        (
          await many<{ platform: string }>(
            deps.db,
            "SELECT DISTINCT platform FROM accounts WHERE brand_id = $1 AND status = 'active'",
            [brand.id],
          )
        ).map((x) => x.platform),
      ),
    ]
      .map((p) => ({
        p,
        s: engagementSupport(deps.engagement, p)[kind === 'comment' ? 'comments' : 'reviews'],
      }))
      .filter((x) => !x.s.supported)
      .map((x) => ({ platform: x.p, reason: x.s.supported ? '' : x.s.reason }));
    return {
      brand: brand.slug,
      status_filter: input.status,
      needs_reply_total: Number(counts?.needs_reply ?? 0),
      awaiting_approval_total: Number(counts?.awaiting ?? 0),
      items,
      next_cursor:
        rows.length > input.limit && last
          ? Buffer.from(`${last.remote_created_at.toISOString()}|${last.id}`).toString('base64url')
          : null,
      ...(support.length ? { not_covered: support } : {}),
      ...(errors.length ? { refresh_errors: errors } : {}),
    };
  });
}

export function listComments(deps: Deps, caller: Caller, input: z.infer<typeof ListInboxInput>) {
  return listInbox(deps, caller, input, 'comment');
}

export function listReviews(deps: Deps, caller: Caller, input: z.infer<typeof ListInboxInput>) {
  return listInbox(deps, caller, input, 'review');
}

export const ReplyInput = z.object({
  brand: z.string(),
  item_id: z.string().uuid().describe('From list_comments or list_reviews.'),
  text: z.string().min(1).max(10_000),
});

async function loadItem(
  deps: Deps,
  brand: BrandRow,
  id: string,
  kind: 'comment' | 'review',
): Promise<InboxRow> {
  const r = await one<InboxRow>(
    deps.db,
    'SELECT * FROM inbox_items WHERE id = $1 AND brand_id = $2 AND kind = $3',
    [id, brand.id, kind],
  );
  if (!r)
    throw new ToolError(
      `${kind}_not_found`,
      `No ${kind} ${id} for this brand.`,
      `Use an item_id from list_${kind}s.`,
    );
  return r;
}

function clientFor(deps: Deps, item: InboxRow, need: 'reply' | 'hide'): EngagementClient {
  const s = engagementSupport(deps.engagement, item.platform);
  const support = need === 'hide' ? s.hide : item.kind === 'review' ? s.reviews : s.comments;
  const client = deps.engagement.get(item.platform);
  if (!support.supported || !client)
    throw new ToolError(
      'not_supported_by_platform',
      support.supported ? `${item.platform} is not available.` : support.reason,
      `Do it in the ${item.platform} app instead.`,
      support.supported ? {} : { doc_url: support.docUrl },
    );
  return client;
}

/** How long a claimed send may take before it counts as interrupted. */
const SEND_LEASE_MS = 5 * 60_000;

/**
 * Claim an item for sending: one atomic status change, so two workers (or a worker and a tool
 * call) can never both send. Returns null when someone else holds it or its status moved on.
 */
async function claimReply(deps: Deps, id: string, from: string[]): Promise<InboxRow | null> {
  const row = await one<InboxRow>(
    deps.db,
    `UPDATE inbox_items SET status = 'reply_sending', reply_next_at = $3, updated_at = now()
      WHERE id = $1 AND status = ANY($2::text[]) RETURNING *`,
    [id, from, new Date(deps.now().getTime() + SEND_LEASE_MS)],
  );
  return row ?? null;
}

/** Send one reply through the platform and record it (in the brand's scope). */
async function sendReply(deps: Deps, item: InboxRow, text: string, by: string): Promise<void> {
  const client = clientFor(deps, item, 'reply');
  const a = (await one<AccountRow>(deps.db, 'SELECT * FROM accounts WHERE id = $1', [
    item.account_id,
  ]))!;
  const account = toAccount(a, await accessToken(deps, a));
  let replyId: string | null = null;
  if (item.kind === 'review') await client.replyToReview!(account, item.remote_id, text);
  else
    replyId = await client.replyToComment!(
      account,
      { remoteId: item.remote_id, postRemoteId: item.post_remote_id ?? '' },
      text,
    );
  await deps.db.query(
    `UPDATE inbox_items SET status = 'replied', needs_reply = false, reply_text = $2, reply_remote_id = $3,
            replied_at = $4, replied_by = $5, reply_error = NULL, updated_at = now() WHERE id = $1`,
    [item.id, text, replyId, deps.now(), by],
  );
}

async function reply(
  deps: Deps,
  caller: Caller,
  input: z.infer<typeof ReplyInput>,
  kind: 'comment' | 'review',
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, input.brand);
    const item = await loadItem(deps, brand, input.item_id, kind);
    if (item.mine)
      throw new ToolError(
        'own_comment',
        'That is the brand’s own comment.',
        'Pick a comment from someone else.',
      );
    if (['replied', 'reply_queued', 'reply_sending'].includes(item.status))
      throw new ToolError(
        'already_replied',
        `This ${kind} was already answered${item.reply_text ? `: "${item.reply_text}"` : ''}.`,
        'Nothing to do.',
      );
    clientFor(deps, item, 'reply');
    const text = input.text.trim();
    const max = REPLY_MAX[item.platform] ?? 2000;
    if ([...text].length > max)
      throw new ToolError(
        'reply_too_long',
        `${item.platform} accepts replies up to ${max} characters; this one has ${[...text].length}.`,
        'Shorten the reply.',
      );
    const decision = replyDecision(
      policyOf(brand),
      { kind, classification: item.classification },
      text,
    );
    const by = caller.actor.email ? `${caller.actor.id} (${caller.actor.email})` : caller.actor.id;
    if (decision.decision === 'block') {
      await audit(deps.db, {
        brandId: brand.id,
        actor: caller.actor,
        action: `engagement.reply_${kind}`,
        target: item.id,
        result: 'blocked',
        detail: { reason: decision.reason },
      });
      throw new ToolError('reply_blocked', decision.reason, decision.fix);
    }
    if (decision.decision === 'draft') {
      const url = await tx(deps.db, async (c) => {
        const a = await createApproval(c, deps, {
          brandId: brand.id,
          kind: 'reply',
          subjectId: item.id,
          payload: { text },
          requestedBy: caller.actor,
        });
        await c.query(
          `UPDATE inbox_items SET status = 'reply_pending_approval', draft_reply = $2, approval_id = $3,
                  needs_reply = false, updated_at = now() WHERE id = $1`,
          [item.id, text, a.id],
        );
        await audit(c, {
          brandId: brand.id,
          actor: caller.actor,
          action: `engagement.reply_${kind}`,
          target: item.id,
          result: 'ok',
          detail: { outcome: 'pending_approval', reason: decision.reason },
        });
        return a.url;
      });
      return {
        item_id: item.id,
        status: 'awaiting_approval',
        reason: decision.reason,
        approval_url: url,
        message:
          'The reply was drafted for a human. Give them approval_url (it is also emailed to the brand’s owners and managers); it is sent once approved.',
      };
    }
    const claimed = await claimReply(deps, item.id, [item.status]);
    if (!claimed)
      throw new ToolError(
        'already_replied',
        `This ${kind} is being answered or changed right now.`,
        `Call list_${kind}s again to see its status.`,
      );
    try {
      await sendReply(deps, claimed, text, by);
    } catch (err) {
      await deps.db.query(
        "UPDATE inbox_items SET status = $2, reply_next_at = NULL, updated_at = now() WHERE id = $1 AND status = 'reply_sending'",
        [item.id, item.status],
      );
      if (err instanceof AdapterError) {
        await audit(deps.db, {
          brandId: brand.id,
          actor: caller.actor,
          action: `engagement.reply_${kind}`,
          target: item.id,
          result: 'error',
          detail: { message: err.message },
        });
        throw new ToolError('reply_failed', err.message, err.fix);
      }
      throw err;
    }
    await audit(deps.db, {
      brandId: brand.id,
      actor: caller.actor,
      action: `engagement.reply_${kind}`,
      target: item.id,
      result: 'ok',
      detail: { platform: item.platform },
    });
    return { item_id: item.id, status: 'replied', platform: item.platform, reply: text };
  });
}

export function replyToComment(deps: Deps, caller: Caller, input: z.infer<typeof ReplyInput>) {
  return reply(deps, caller, input, 'comment');
}

export function replyToReview(deps: Deps, caller: Caller, input: z.infer<typeof ReplyInput>) {
  return reply(deps, caller, input, 'review');
}

export const HideInput = z.object({
  brand: z.string(),
  item_id: z.string().uuid(),
  hidden: z.boolean().default(true).describe('false shows a hidden comment again.'),
  reason: z.string().min(3).max(300).describe('Why (kept in the audit log), e.g. "spam link".'),
});

export async function hideComment(
  deps: Deps,
  caller: Caller,
  input: z.infer<typeof HideInput>,
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, input.brand);
    const item = await loadItem(deps, brand, input.item_id, 'comment');
    if (policyOf(brand).autonomy === 'drafts_only')
      throw new ToolError(
        'policy_blocked',
        'This brand is drafts_only: Claude may not moderate its comments.',
        `Ask a human to hide it in the ${item.platform} app.`,
      );
    const client = clientFor(deps, item, 'hide');
    const a = (await one<AccountRow>(deps.db, 'SELECT * FROM accounts WHERE id = $1', [
      item.account_id,
    ]))!;
    try {
      await client.hideComment!(
        toAccount(a, await accessToken(deps, a)),
        item.remote_id,
        input.hidden,
      );
    } catch (err) {
      if (err instanceof AdapterError) throw new ToolError('hide_failed', err.message, err.fix);
      throw err;
    }
    await deps.db.query(
      `UPDATE inbox_items SET hidden = $2, needs_reply = CASE WHEN $2 THEN false ELSE needs_reply END,
              status = CASE WHEN $2 AND status = 'open' THEN 'hidden'
                            WHEN NOT $2 AND status = 'hidden' THEN 'open' ELSE status END,
              updated_at = now() WHERE id = $1`,
      [item.id, input.hidden],
    );
    await audit(deps.db, {
      brandId: brand.id,
      actor: caller.actor,
      action: input.hidden ? 'engagement.hide' : 'engagement.unhide',
      target: item.id,
      result: 'ok',
      detail: { platform: item.platform, reason: input.reason },
    });
    return { item_id: item.id, platform: item.platform, hidden: input.hidden };
  });
}

/** Worker: send replies a human approved. Retries every 10 minutes, at most 5 times. */
export async function sendQueuedReplies(deps: Deps, limit = 10): Promise<number> {
  const expired = await many<{ item_id: string; brand_id: string }>(
    deps.db,
    'SELECT * FROM worker_expire_reply_leases($1)',
    [deps.now()],
  );
  for (const e of expired)
    await withScope({ user: WORKER, brandId: e.brand_id }, () =>
      audit(deps.db, {
        brandId: e.brand_id,
        actor: { id: WORKER, type: 'system' },
        action: 'engagement.reply_interrupted',
        target: e.item_id,
        result: 'error',
        detail: { message: 'Sending was interrupted; check the platform before replying again.' },
      }),
    );
  const due = await many<{ item_id: string; brand_id: string }>(
    deps.db,
    'SELECT * FROM worker_replies_due($1, $2)',
    [deps.now(), limit],
  );
  for (const d of due) {
    await withScope({ user: WORKER, brandId: d.brand_id }, async () => {
      const item = (await claimReply(deps, d.item_id, ['reply_queued'])) as
        (InboxRow & { reply_attempts: number }) | null;
      if (!item) return; // another worker has it
      if (!item.draft_reply) {
        await deps.db.query(
          "UPDATE inbox_items SET status = 'reply_failed', reply_error = 'No reply text was approved.' WHERE id = $1",
          [item.id],
        );
        return;
      }
      try {
        await sendReply(deps, item, item.draft_reply, 'approved reply');
        await audit(deps.db, {
          brandId: d.brand_id,
          actor: { id: WORKER, type: 'system' },
          action: `engagement.reply_${item.kind}`,
          target: item.id,
          result: 'ok',
          detail: { platform: item.platform, approved: true },
        });
      } catch (err) {
        const attempts = item.reply_attempts + 1;
        const final = attempts >= 5 || (err instanceof AdapterError && !err.retryable);
        await deps.db.query(
          `UPDATE inbox_items SET reply_attempts = $2, reply_error = $3,
                  status = CASE WHEN $4 THEN 'reply_failed' ELSE 'reply_queued' END,
                  reply_next_at = $5::timestamptz + make_interval(mins => 10 * $2), updated_at = now()
            WHERE id = $1`,
          [item.id, attempts, (err as Error).message.slice(0, 500), final, deps.now()],
        );
        if (final)
          await audit(deps.db, {
            brandId: d.brand_id,
            actor: { id: WORKER, type: 'system' },
            action: `engagement.reply_${item.kind}`,
            target: item.id,
            result: 'error',
            detail: { message: (err as Error).message },
          });
      }
    });
  }
  return due.length;
}
