import express, { type Router } from 'express';
import type { Deps } from '../context.js';
import { tx } from '../db/pool.js';
import { audit, many, one, type BrandRow } from '../db/repo.js';
import { withScope } from '../db/scope.js';
import type { Actor } from '../domain.js';
import { sha256Hex } from '../lib/crypto.js';
import { formatLocal } from '../lib/time.js';
import { PolicySchema } from '../policy/schema.js';
import { ensureRendition, requireMedia } from '../services/media.js';
import { refreshPostStatus, type TargetRow } from '../services/posts.js';
import { csrfToken, csrfValid, esc, getSession, loginRedirect, page } from './web.js';

/** RLS principal for pages opened through a one-time link (approval or connect). */
export const LINK_PRINCIPAL = 'system:link';

interface ApprovalRow {
  id: string;
  brand_id: string;
  kind: 'post' | 'policy';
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

export function approveRoutes(deps: Deps): Router {
  const r = express.Router();
  r.use(express.urlencoded({ extended: false, limit: '20kb' }));

  r.get('/approve/:token', (req, res) =>
    inApprovalScope(deps, req.params.token, async () => {
      const a = await findApproval(deps, req.params.token);
      if (!a) return page(res, 404, 'Not found', '<h1>Approval link not found</h1>');
      const session = await getSession(deps, req);
      if (!session) return loginRedirect(req, res);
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
      const form = `<form method="post"><input type="hidden" name="csrf" value="${esc(csrf)}">
      <label>Note (optional)<br><input name="note" maxlength="500" style="width:100%"></label>
      <button class="ok" name="decision" value="approve">Approve</button><button class="no" name="decision" value="reject">Reject</button></form>`;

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
            `<h3>${esc(t.platform)}${names.has(t.account_id) ? ` · ${esc(names.get(t.account_id)!)}` : ''}</h3>${settingsLine(t)}<div class="box">${esc(t.content.caption)}</div>${t.content.first_comment ? `<p class="muted">First comment:</p><div class="box">${esc(t.content.first_comment)}</div>` : ''}${platformNotice(t.platform)}`,
        )
        .join('');
      return page(
        res,
        200,
        'Approve post',
        `<h1>Approve post for ${esc(brand.name)}</h1>
      <p>Scheduled: <b>${esc(when)}</b></p>${late}<p class="muted">Requested by ${esc(a.requested_by)}.</p>${images}${blocks}${form}`,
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
      const decision = req.body?.decision === 'approve' ? 'approved' : 'rejected';
      const note = typeof req.body?.note === 'string' ? req.body.note.slice(0, 500) : null;
      const actor: Actor = { id: session.email, type: 'human', email: session.email };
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
          ...(locked.kind === 'policy'
            ? {
                before: locked.payload.before,
                after: decision === 'approved' ? locked.payload.after : locked.payload.before,
              }
            : {}),
        });
        return decision;
      });
      if (outcome === 'approved' && a.kind === 'post') await deps.notifyDue?.();
      const msg =
        outcome === 'closed'
          ? 'This request was already decided or has expired.'
          : outcome === 'stale'
            ? 'The brand policy changed since this was requested, so nothing was applied. Ask Claude to request it again.'
            : outcome === 'approved'
              ? a.kind === 'post'
                ? 'Approved. The post will publish at its scheduled time.'
                : 'Approved. The new policy is active.'
              : 'Rejected. Nothing will be published or changed.';
      page(res, 200, 'Done', `<h1>${esc(msg)}</h1><p class="muted">You can close this page.</p>`);
    }),
  );

  return r;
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
