import { hasNul } from '../lib/cursor.js';
import { ROLE_RANK, roleOn, type Role } from '../auth/people.js';
import express, { type Router } from 'express';
import type { Deps } from '../context.js';
import { tx } from '../db/pool.js';
import { audit, many, one, type BrandRow } from '../db/repo.js';
import { withScope } from '../db/scope.js';
import type { Actor } from '../domain.js';
import { sha256Hex } from '../lib/crypto.js';
import { formatLocal } from '../lib/time.js';
import { findBannedWords, missingDisclaimers, normalizeCaption } from '../policy/engine.js';
import { PolicySchema } from '../policy/schema.js';
import { validateForPlatform } from '../rules/validate.js';
import { ensureRendition, requireMedia } from '../services/media.js';
import { REPLY_MAX } from '../services/engagement.js';
import { refreshPostStatus, type TargetRow } from '../services/posts.js';
import { csrfToken, csrfValid, esc, getSession, loginRedirect, page } from './web.js';

/** RLS principal for pages opened through a one-time link (approval or connect). */
export const LINK_PRINCIPAL = 'system:link';

interface ApprovalRow {
  id: string;
  brand_id: string;
  kind: 'post' | 'policy' | 'reply';
  subject_id: string | null;
  status: string;
  payload: Record<string, unknown>;
  requested_by: string;
  expires_at: Date;
}

/** Resolve an approval token to its row, inside that approval's RLS scope. */
async function findApproval(deps: Deps, token: string): Promise<ApprovalRow | undefined> {
  if (!/^apv_[A-Za-z0-9_-]{20,80}$/.test(token)) return undefined;
  return one<ApprovalRow>(deps.db, 'SELECT * FROM approvals WHERE token_hash = $1', [
    sha256Hex(token),
  ]);
}

/**
 * Run a page handler in the scope of the approval named by the URL token: RLS then shows
 * exactly that approval's brand and nothing else. Unknown tokens run with no tenant access.
 */
async function inApprovalScope<T>(deps: Deps, token: string, fn: () => Promise<T>): Promise<T> {
  const ref = /^apv_[A-Za-z0-9_-]{20,80}$/.test(token)
    ? await one<{ id: string; brand_id: string }>(
        deps.db,
        'SELECT id, brand_id FROM link_resolve_approval($1)',
        [sha256Hex(token)],
      )
    : undefined;
  return withScope(
    ref
      ? { user: LINK_PRINCIPAL, link: `approval:${ref.id}`, brandId: ref.brand_id }
      : { user: LINK_PRINCIPAL },
    fn,
  );
}

/**
 * Who may decide (issue #40): owners and managers of the brand (admins count as owners);
 * a policy change needs an owner. Viewers and other brands' members are refused.
 */
async function approverProblem(
  deps: Deps,
  email: string,
  a: { brand_id: string; kind: string },
): Promise<string | null> {
  const role = await withScope({ user: email.toLowerCase(), brandId: a.brand_id }, () =>
    roleOn(deps, a.brand_id),
  );
  const need: Role = a.kind === 'policy' ? 'owner' : 'manager';
  if (role && ROLE_RANK[role] >= ROLE_RANK[need]) return null;
  return role
    ? `${email} is a ${role} of this brand; deciding this needs the ${need} role. Ask a brand owner.`
    : `${email} is not on this brand's team. Ask a brand owner to add you, or forward the link to them.`;
}

export function approveRoutes(deps: Deps): Router {
  const r = express.Router();
  // Room for edited captions (up to 70,000 characters per platform).
  r.use('/approve', express.urlencoded({ extended: false, limit: '400kb' }));

  r.get('/approve/:token', (req, res) =>
    inApprovalScope(deps, req.params.token, async () => {
      const a = await findApproval(deps, req.params.token);
      if (!a) return page(res, 404, 'Not found', '<h1>Approval link not found</h1>');
      const session = await getSession(deps, req);
      if (!session) return loginRedirect(req, res);
      const refused = await approverProblem(deps, session.email, a);
      if (refused)
        return page(res, 403, 'Not allowed', `<h1>Not allowed</h1><p>${esc(refused)}</p>`);
      const brand = (await one<BrandRow>(deps.db, 'SELECT * FROM brands WHERE id = $1', [
        a.brand_id,
      ]))!;
      if (a.status !== 'pending' || a.expires_at.getTime() < deps.now().getTime()) {
        return page(
          res,
          410,
          'Closed',
          `<h1>This request is closed</h1><p>Status: <b>${esc(a.status === 'pending' ? 'expired' : a.status)}</b>.</p>`,
        );
      }
      const csrf = csrfToken(deps, session, `approve:${a.id}`);
      const controls = `<input type="hidden" name="csrf" value="${esc(csrf)}">
      <label>Note (optional)<br><input name="note" maxlength="500" style="width:100%"></label>
      <div class="actions"><button class="ok" name="decision" value="approve">Approve</button><button class="no" name="decision" value="reject">Reject</button></div>`;
      const form = `<form method="post">${controls}</form>`;

      if (a.kind === 'policy') {
        const before = a.payload.before as Record<string, unknown>;
        const after = a.payload.after as Record<string, unknown>;
        const rows = Object.keys(after)
          .filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]))
          .map(
            (k) =>
              `<tr><td><code>${esc(k)}</code></td><td>${esc(JSON.stringify(before[k]))}</td><td><b>${esc(JSON.stringify(after[k]))}</b></td></tr>`,
          )
          .join('');
        return page(
          res,
          200,
          'Approve policy change',
          `<h1>Policy change for ${esc(brand.name)}</h1>
        <p class="muted">Requested by ${esc(a.requested_by)}. This loosens the brand's safety settings.</p>
        <table cellpadding="6"><tr><th align="left">Setting</th><th align="left">Now</th><th align="left">Requested</th></tr>${rows}</table>${form}`,
        );
      }

      if (a.kind === 'reply') {
        const item = await one<{
          platform: string;
          kind: string;
          author_name: string | null;
          body: string;
          rating: number | null;
          classification: string;
        }>(
          deps.db,
          'SELECT platform, kind, author_name, body, rating, classification FROM inbox_items WHERE id = $1 AND brand_id = $2',
          [a.subject_id, a.brand_id],
        );
        const text = typeof a.payload.text === 'string' ? a.payload.text : '';
        return page(
          res,
          200,
          'Approve reply',
          `<h1>Approve a reply for ${esc(brand.name)}</h1>
      <p class="muted">${esc(item?.platform ?? '')} ${esc(item?.kind ?? '')}${item?.rating ? ` · ${'★'.repeat(item.rating)}${'☆'.repeat(5 - item.rating)}` : ''} · marked <b>${esc(item?.classification ?? '')}</b>. Requested by ${esc(a.requested_by)}.</p>
      <p class="muted">${esc(item?.author_name ?? 'Someone')} wrote:</p><div class="box">${esc(item?.body ?? '')}</div>
      <form method="post"><label class="muted" for="reply">Reply (you can edit it before approving)</label>
      <textarea id="reply" name="reply_text" rows="6" maxlength="10000">${esc(text)}</textarea>${controls}</form>`,
        );
      }

      const post = await one<{ id: string; scheduled_at: Date | null; media_ids: string[] }>(
        deps.db,
        'SELECT id, scheduled_at, media_ids FROM posts WHERE id = $1 AND brand_id = $2',
        [a.subject_id, a.brand_id],
      );
      const targets = await many<TargetRow>(
        deps.db,
        'SELECT * FROM post_targets WHERE post_id = $1 AND brand_id = $2 ORDER BY platform',
        [a.subject_id, a.brand_id],
      );
      let images = '';
      try {
        const media = await requireMedia(deps, a.brand_id, post?.media_ids ?? []);
        for (const m of media.filter((x) => x.kind === 'image').slice(0, 10)) {
          const rend = await ensureRendition(deps, m, targets[0]?.platform ?? 'facebook');
          images += `<img src="${esc(rend.public_url)}" alt="" style="margin:6px 0">`;
        }
      } catch (err) {
        deps.log.warn({ err }, 'approval preview failed');
      }
      const when = post?.scheduled_at ? formatLocal(post.scheduled_at, brand.timezone) : 'now';
      const late =
        post?.scheduled_at && post.scheduled_at.getTime() < deps.now().getTime()
          ? '<p class="warn">The scheduled time has passed: approving publishes it right away.</p>'
          : '';
      const names = new Map(
        (
          await many<{ id: string; display_name: string }>(
            deps.db,
            'SELECT id, display_name FROM accounts WHERE brand_id = $1 AND id = ANY($2::uuid[])',
            [a.brand_id, targets.map((t) => t.account_id)],
          )
        ).map((x) => [x.id, x.display_name]),
      );
      const blocks = targets
        .map(
          (t) =>
            `<section class="target"><h3>${esc(t.platform)}${names.has(t.account_id) ? ` · ${esc(names.get(t.account_id)!)}` : ''}</h3>${settingsLine(t)}${
              t.status === 'pending_approval'
                ? `<label class="muted" for="c-${esc(t.id)}">Caption (you can edit it before approving)</label><textarea id="c-${esc(t.id)}" name="caption_${esc(t.id)}" rows="${Math.min(14, Math.max(4, Math.ceil(t.content.caption.length / 40)))}" maxlength="70000">${esc(t.content.caption)}</textarea>`
                : `<div class="box">${esc(t.content.caption)}</div>`
            }${t.content.first_comment ? `<p class="muted">First comment:</p><div class="box">${esc(t.content.first_comment)}</div>` : ''}${platformNotice(t.platform)}</section>`,
        )
        .join('');
      return page(
        res,
        200,
        'Approve post',
        `<h1>Approve post for ${esc(brand.name)}</h1>
      <p>Scheduled: <b>${esc(when)}</b></p>${late}<p class="muted">Requested by ${esc(a.requested_by)}.</p>${images}<form method="post">${blocks}${controls}</form>`,
      );
    }),
  );

  r.post('/approve/:token', (req, res) =>
    inApprovalScope(deps, req.params.token, async () => {
      const a = await findApproval(deps, req.params.token);
      const session = await getSession(deps, req);
      if (!a || !session || !csrfValid(deps, session, `approve:${a.id}`, req.body?.csrf)) {
        return page(
          res,
          403,
          'Refused',
          '<h1>Request refused</h1><p>Open the approval link again.</p>',
        );
      }
      const refused = await approverProblem(deps, session.email, a);
      if (refused)
        return page(res, 403, 'Not allowed', `<h1>Not allowed</h1><p>${esc(refused)}</p>`);
      if (hasNul(req.body))
        return page(
          res,
          422,
          'Fix the text',
          `<h1>The text contains a control character</h1><p>Nothing was approved. <a href="${esc(req.originalUrl)}">Go back</a> and retype the text.</p>`,
        );
      const decision = req.body?.decision === 'approve' ? 'approved' : 'rejected';
      const note = typeof req.body?.note === 'string' ? req.body.note.slice(0, 500) : null;
      const actor: Actor = { id: session.email, type: 'human', email: session.email };
      const edits =
        decision === 'approved' && a.kind === 'post'
          ? await captionEdits(deps, a, req.body as Record<string, unknown>)
          : { changes: [], problems: [] };
      const replyText =
        a.kind === 'reply'
          ? typeof req.body?.reply_text === 'string' && req.body.reply_text.trim()
            ? String(req.body.reply_text).replace(/\r\n?/g, '\n').trim()
            : String(a.payload.text ?? '')
          : '';
      if (decision === 'approved' && a.kind === 'reply')
        edits.problems.push(...(await replyProblems(deps, a, replyText)));
      if (edits.problems.length) {
        return page(
          res,
          422,
          'Fix the caption',
          `<h1>${a.kind === 'reply' ? 'The reply cannot be sent' : 'The edited caption cannot be published'}</h1><ul>${edits.problems
            .map((p) => `<li>${esc(p)}</li>`)
            .join(
              '',
            )}</ul><p>Nothing was approved. <a href="${esc(req.originalUrl)}">Go back to the post</a> and change the text.</p>`,
        );
      }
      const outcome = await tx(deps.db, async (c) => {
        const locked = await one<ApprovalRow>(
          c,
          'SELECT * FROM approvals WHERE id = $1 FOR UPDATE',
          [a.id],
        );
        if (
          !locked ||
          locked.status !== 'pending' ||
          locked.expires_at.getTime() < deps.now().getTime()
        )
          return 'closed';
        await c.query(
          'UPDATE approvals SET status = $2, decided_by = $3, decided_at = $4, note = $5 WHERE id = $1',
          [a.id, decision, session.email, deps.now(), note],
        );
        if (locked.kind === 'post') {
          if (decision === 'approved' && edits.changes.length) {
            for (const e of edits.changes) {
              await c.query(
                `UPDATE post_targets SET content = jsonb_set(content, '{caption}', to_jsonb($4::text)),
                        caption_norm = $5, updated_at = now()
                  WHERE id = $1 AND post_id = $2 AND brand_id = $3 AND status = 'pending_approval'`,
                [
                  e.targetId,
                  locked.subject_id,
                  locked.brand_id,
                  e.after,
                  normalizeCaption(e.after),
                ],
              );
              // Keep it as the platform's override, so a later update_post keeps the human's words.
              await c.query(
                `UPDATE posts SET overrides = overrides || jsonb_build_object('per_platform',
                   COALESCE(overrides->'per_platform', '{}'::jsonb) || jsonb_build_object($3::text,
                     COALESCE(overrides->'per_platform'->$3, '{}'::jsonb) || jsonb_build_object('caption', $4::text)))
                  WHERE id = $1 AND brand_id = $2`,
                [locked.subject_id, locked.brand_id, e.platform, e.after],
              );
            }
            await audit(c, {
              brandId: locked.brand_id,
              actor,
              action: 'approval.caption_edited',
              target: locked.subject_id!,
              result: 'ok',
              before: Object.fromEntries(edits.changes.map((e) => [e.platform, e.before])),
              after: Object.fromEntries(edits.changes.map((e) => [e.platform, e.after])),
            });
          }
          if (decision === 'approved') {
            await c.query(
              `UPDATE post_targets SET status = 'scheduled', scheduled_at = GREATEST(scheduled_at, $3), next_attempt_at = GREATEST(scheduled_at, $3), updated_at = now()
             WHERE post_id = $1 AND brand_id = $2 AND status = 'pending_approval'`,
              [locked.subject_id, locked.brand_id, deps.now()],
            );
            await c.query(
              'UPDATE posts SET scheduled_at = GREATEST(scheduled_at, $3) WHERE id = $1 AND brand_id = $2',
              [locked.subject_id, locked.brand_id, deps.now()],
            );
          } else {
            await c.query(
              "UPDATE post_targets SET status = 'rejected', updated_at = now() WHERE post_id = $1 AND brand_id = $2 AND status = 'pending_approval'",
              [locked.subject_id, locked.brand_id],
            );
          }
          await refreshPostStatus(c, locked.brand_id, locked.subject_id!);
        } else if (locked.kind === 'reply') {
          await c.query(
            decision === 'approved'
              ? `UPDATE inbox_items SET status = 'reply_queued', draft_reply = $3, reply_attempts = 0,
                        reply_next_at = NULL, reply_error = NULL, updated_at = now()
                  WHERE id = $1 AND brand_id = $2 AND status = 'reply_pending_approval'`
              : `UPDATE inbox_items SET status = 'open', needs_reply = true, approval_id = NULL, updated_at = now()
                  WHERE id = $1 AND brand_id = $2 AND status = 'reply_pending_approval' AND $3::text IS NOT NULL`,
            [locked.subject_id, locked.brand_id, replyText],
          );
        } else if (decision === 'approved') {
          const brand = (await one<BrandRow>(c, 'SELECT * FROM brands WHERE id = $1 FOR UPDATE', [
            locked.brand_id,
          ]))!;
          if (
            JSON.stringify(PolicySchema.parse(brand.policy)) !==
            JSON.stringify(PolicySchema.parse(locked.payload.before))
          ) {
            await c.query("UPDATE approvals SET status = 'superseded' WHERE id = $1", [a.id]);
            return 'stale';
          }
          await c.query('UPDATE brands SET policy = $2, updated_at = now() WHERE id = $1', [
            locked.brand_id,
            JSON.stringify(locked.payload.after),
          ]);
        }
        await audit(c, {
          brandId: locked.brand_id,
          actor,
          action: `approval.${locked.kind}`,
          target: locked.subject_id ?? locked.brand_id,
          result: 'ok',
          detail: { decision, note },
          ...(locked.kind === 'reply' && decision === 'approved'
            ? { after: { reply: replyText } }
            : {}),
          ...(locked.kind === 'policy'
            ? {
                before: locked.payload.before,
                after: decision === 'approved' ? locked.payload.after : locked.payload.before,
              }
            : {}),
        });
        return decision;
      });
      if (outcome === 'approved' && a.kind !== 'policy') await deps.notifyDue?.();
      const msg =
        outcome === 'closed'
          ? 'This request was already decided or has expired.'
          : outcome === 'stale'
            ? 'The brand policy changed since this was requested, so nothing was applied. Ask Claude to request it again.'
            : outcome === 'approved'
              ? a.kind === 'reply'
                ? 'Approved. The reply will be sent within a minute.'
                : a.kind === 'post'
                  ? edits.changes.length
                    ? 'Approved with your caption changes. The post will publish at its scheduled time.'
                    : 'Approved. The post will publish at its scheduled time.'
                  : 'Approved. The new policy is active.'
              : a.kind === 'reply'
                ? 'Rejected. The reply will not be sent; the comment stays in the inbox.'
                : 'Rejected. Nothing will be published or changed.';
      page(res, 200, 'Done', `<h1>${esc(msg)}</h1><p class="muted">You can close this page.</p>`);
    }),
  );

  return r;
}

/** A reply approved on the page: within the platform's limit and free of banned words. */
async function replyProblems(
  deps: Deps,
  a: Pick<ApprovalRow, 'brand_id' | 'subject_id'>,
  text: string,
): Promise<string[]> {
  const item = await one<{ platform: string }>(
    deps.db,
    'SELECT platform FROM inbox_items WHERE id = $1 AND brand_id = $2',
    [a.subject_id, a.brand_id],
  );
  const brand = (await one<BrandRow>(deps.db, 'SELECT * FROM brands WHERE id = $1', [a.brand_id]))!;
  const problems: string[] = [];
  if (!text) problems.push('The reply is empty.');
  const max = REPLY_MAX[item?.platform ?? ''] ?? 2000;
  if ([...text].length > max)
    problems.push(`${item?.platform} accepts replies up to ${max} characters.`);
  for (const w of findBannedWords(text, PolicySchema.parse(brand.policy).banned_words))
    problems.push(`The reply contains the banned word "${w}".`);
  return problems;
}

interface CaptionChange {
  targetId: string;
  platform: string;
  before: string;
  after: string;
}

/**
 * Captions the approver changed on the page, checked like create_post would: the platform's
 * rules (length, hashtags…) and the brand policy's banned words and required disclaimers.
 */
export async function captionEdits(
  deps: Deps,
  a: Pick<ApprovalRow, 'brand_id' | 'subject_id'>,
  body: Record<string, unknown>,
): Promise<{ changes: CaptionChange[]; problems: string[] }> {
  const targets = await many<TargetRow>(
    deps.db,
    "SELECT * FROM post_targets WHERE post_id = $1 AND brand_id = $2 AND status = 'pending_approval'",
    [a.subject_id, a.brand_id],
  );
  const changes: CaptionChange[] = [];
  for (const t of targets) {
    const raw = body[`caption_${t.id}`];
    if (typeof raw !== 'string') continue;
    const after = raw.replace(/\r\n?/g, '\n');
    if (after !== t.content.caption)
      changes.push({ targetId: t.id, platform: t.platform, before: t.content.caption, after });
  }
  if (!changes.length) return { changes, problems: [] };
  const brand = (await one<BrandRow>(deps.db, 'SELECT * FROM brands WHERE id = $1', [a.brand_id]))!;
  const policy = PolicySchema.parse(brand.policy);
  const post = await one<{ media_ids: string[] }>(
    deps.db,
    'SELECT media_ids FROM posts WHERE id = $1 AND brand_id = $2',
    [a.subject_id, a.brand_id],
  );
  const media = (await requireMedia(deps, a.brand_id, post?.media_ids ?? [])).map((m) => ({
    id: m.id,
    kind: m.kind,
    mime: m.mime,
    width: m.width,
    height: m.height,
    bytes: Number(m.bytes),
    durationMs: m.duration_ms,
  }));
  const problems: string[] = [];
  for (const ch of changes) {
    const t = targets.find((x) => x.id === ch.targetId)!;
    for (const i of validateForPlatform(t.platform, { ...t.content, caption: ch.after }, media))
      if (i.severity === 'error') problems.push(`${t.platform}: ${i.message}`);
    for (const w of findBannedWords(ch.after, policy.banned_words))
      problems.push(`${t.platform}: the caption contains the banned word "${w}".`);
    for (const d of missingDisclaimers(ch.after, policy.required_disclaimers))
      problems.push(`${t.platform}: the required disclaimer is missing: "${d}".`);
  }
  return { changes, problems };
}

const PRIVACY_LABEL: Record<string, string> = {
  public: 'Everyone',
  followers: 'Followers',
  friends: 'Friends',
  private: 'Only me',
  unlisted: 'Unlisted',
};

/** Who can see the post, which interactions are on, and the button: what the platform will get. */
export function settingsLine(t: Pick<TargetRow, 'platform' | 'content'>): string {
  const c = t.content;
  const parts: string[] = [];
  if (c.privacy) parts.push(`Who can see it: <b>${esc(PRIVACY_LABEL[c.privacy] ?? c.privacy)}</b>`);
  if (t.platform === 'tiktok') {
    const i = c.interactions ?? {};
    const on = (['comments', 'duet', 'stitch'] as const).filter((k) => i[k]);
    parts.push(
      `Allowed: <b>${on.length ? esc(on.join(', ')) : 'no comments, duets or stitches'}</b>`,
    );
  }
  if (c.call_to_action)
    parts.push(`Button: <b>${esc(c.call_to_action.replace('_', ' ').toLowerCase())}</b>`);
  return parts.length ? `<p class="muted">${parts.join(' · ')}</p>` : '';
}

/** Text a platform requires the person to see before posting (TikTok content sharing guidelines). */
export function platformNotice(platform: string): string {
  return platform === 'tiktok'
    ? `<p class="muted">By posting, you agree to TikTok's <a href="https://www.tiktok.com/legal/page/global/music-usage-confirmation/en">Music Usage Confirmation</a>. The video may take a few minutes to appear on the profile.</p>`
    : '';
}
