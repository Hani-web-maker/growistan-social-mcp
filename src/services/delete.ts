import type { Caller, Deps } from '../context.js';
import { AdapterError } from '../adapters/types.js';
import { audit, one, type AccountRow } from '../db/repo.js';
import { asActor } from '../db/scope.js';
import { ToolError } from '../lib/errors.js';
import { platformAccess } from '../rules/access.js';
import { policyOf, requireBrand } from './brands.js';
import { accessToken } from './accounts.js';
import { loadPost, refreshPostStatus } from './posts.js';

/**
 * delete_published_post (#17): removes a live post from the platforms. Three gates, in order:
 *  1. the brand's policy has can_delete (off by default; turning it on needs a human approval);
 *  2. the caller repeats the exact confirmation string `DELETE <post_id>`;
 *  3. the platform supports deletion through its API, otherwise a typed
 *     `not_supported_by_platform` result with the reason and a documentation link.
 * Deleting is idempotent: a post already gone on the platform counts as deleted.
 * Design: docs/design/metrics-delete.md
 */
export function confirmationFor(postId: string): string {
  return `DELETE ${postId}`;
}

export async function deletePublishedPost(
  deps: Deps,
  caller: Caller,
  input: {
    brand: string;
    post_id: string;
    platforms?: string[] | undefined;
    confirm?: string | undefined;
    reason?: string | undefined;
    dry_run?: boolean | undefined;
  },
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, input.brand);
    const { post, targets } = await loadPost(deps, deps.db, caller.brandAccess, input.post_id);
    if (post.brand_id !== brand.id)
      throw new ToolError(
        'post_not_found',
        `Post ${input.post_id} is not a post of ${brand.slug}.`,
        'Call list_posts for this brand.',
      );
    if (!policyOf(brand).can_delete) {
      throw new ToolError(
        'policy_blocked',
        `${brand.name}'s policy does not allow deleting published posts.`,
        'A human can allow it with set_policy {can_delete: true} (this loosens the policy, so it needs their approval), or delete it on the platform.',
      );
    }
    const wanted = targets.filter(
      (t) => !input.platforms?.length || input.platforms.includes(t.platform),
    );
    const live = wanted.filter((t) => t.status === 'published' && t.remote_id);
    if (live.length === 0) {
      throw new ToolError(
        'nothing_to_delete',
        'None of the chosen targets is published.',
        'get_post shows which platforms are live.',
      );
    }
    const plan = live.map((t) => {
      const access = platformAccess(deps.cfg, t.platform);
      const cap = deps.adapters.get(t.platform)?.capabilities.delete;
      return { t, cap, access };
    });
    const preview = plan.map(({ t, cap, access }) =>
      access.access === 'awaiting_api_approval' || access.access === 'disabled'
        ? {
            platform: t.platform,
            will_delete: false,
            error: {
              code: access.access === 'disabled' ? 'platform_disabled' : 'awaiting_api_approval',
              message: `${t.platform} cannot be called right now (${access.access}).`,
              ...(access.issue_url ? { issue: access.issue_url } : {}),
            },
          }
        : cap?.supported
          ? { platform: t.platform, url: t.remote_url, will_delete: true }
          : {
              platform: t.platform,
              will_delete: false,
              error: {
                code: 'not_supported_by_platform',
                message: cap ? cap.reason : `${t.platform} is disabled on this server.`,
                ...(cap ? { doc_url: cap.docUrl } : {}),
              },
            },
    );
    const expected = confirmationFor(post.id);
    if (input.dry_run)
      return { dry_run: true, post_id: post.id, confirm_with: expected, targets: preview };
    if (input.confirm !== expected) {
      throw new ToolError(
        'confirmation_required',
        `Deleting removes the post from ${live.map((t) => t.platform).join(', ')} for good.`,
        `Ask the user to confirm, then call again with confirm: "${expected}".`,
      );
    }

    // Write access first, before anything irreversible happens on a platform: RLS lets a
    // viewer read these rows, but an UPDATE only touches rows of brands the caller may change.
    const mine = await deps.db.query(
      "UPDATE post_targets SET updated_at = now() WHERE brand_id = $1 AND id = ANY($2::uuid[]) AND status = 'published' RETURNING id",
      [post.brand_id, live.map((t) => t.id)],
    );
    if (mine.rowCount !== live.length) {
      throw new ToolError(
        'forbidden',
        `You can view ${brand.name} but not change it, so you cannot delete its posts.`,
        'Ask a brand owner or manager.',
      );
    }

    const results: Record<string, unknown>[] = [];
    for (const { t, cap, access } of plan) {
      const adapter = deps.adapters.get(t.platform);
      const open = access.access === 'live' || access.access === 'development';
      if (!open || !adapter?.delete || !cap?.supported) {
        results.push(preview.find((p) => p.platform === t.platform)!);
        continue;
      }
      const account = await one<AccountRow>(
        deps.db,
        'SELECT * FROM accounts WHERE brand_id = $1 AND id = $2',
        [t.brand_id, t.account_id],
      );
      try {
        if (!account) throw new AdapterError('auth', 'The account is gone.', 'Reconnect it.');
        await adapter.delete(
          {
            id: account.id,
            remoteId: account.remote_id,
            token: await accessToken(deps, account),
            meta: account.meta,
          },
          t.remote_id!,
        );
        const done = await deps.db.query(
          "UPDATE post_targets SET status = 'deleted', deleted_at = $3, updated_at = now() WHERE brand_id = $1 AND id = $2",
          [t.brand_id, t.id, deps.now()],
        );
        if (done.rowCount !== 1) throw new Error(`target ${t.id} could not be marked deleted`);
        await audit(deps.db, {
          brandId: t.brand_id,
          actor: caller.actor,
          action: 'post.delete',
          target: t.id,
          result: 'ok',
          detail: { platform: t.platform, remote_id: t.remote_id, reason: input.reason },
        });
        results.push({ platform: t.platform, deleted: true });
      } catch (err) {
        if (!(err instanceof AdapterError)) throw err;
        await audit(deps.db, {
          brandId: t.brand_id,
          actor: caller.actor,
          action: 'post.delete',
          target: t.id,
          result: 'error',
          detail: { platform: t.platform, message: err.message },
        });
        results.push({
          platform: t.platform,
          deleted: false,
          error: { code: err.code ?? err.kind, message: err.message, fix: err.fix },
        });
      }
    }
    await refreshPostStatus(deps.db, post.brand_id, post.id);
    return { post_id: post.id, targets: results };
  });
}
