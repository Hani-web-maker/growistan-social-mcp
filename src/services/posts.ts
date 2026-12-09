import { requireRole } from '../auth/people.js';
import type { DbClient } from '../db/pool.js';
import type pg from 'pg';
import { z } from 'zod';
import { asActor } from '../db/scope.js';
import type { Caller, Deps } from '../context.js';
import { tx } from '../db/pool.js';
import {
  audit,
  getGlobalKill,
  listAccounts,
  many,
  one,
  type AccountRow,
  type BrandRow,
} from '../db/repo.js';
import { aggregatePostStatus, type TargetStatus } from '../domain.js';
import { sha256Hex, stableStringify } from '../lib/crypto.js';
import { ToolError } from '../lib/errors.js';
import { formatLocal, resolveWhen, WhenSchema, type Slot, type When } from '../lib/time.js';
import {
  evaluatePost,
  normalizeCaption,
  type ExistingTarget,
  type PolicyDecision,
} from '../policy/engine.js';
import { validateForPlatform, type RuleIssue } from '../rules/validate.js';
import { requireLiveApi } from '../rules/access.js';
import { approvalUrl, createApproval } from './approvals.js';
import { policyOf, requireBrand } from './brands.js';
import { queueVideoRendition, requireMedia, variantFor, type MediaRow } from './media.js';

// ---------------- input ----------------

export const PerPlatformSchema = z
  .object({
    caption: z
      .string()
      .max(70_000)
      .optional()
      .describe('Replaces the main caption for this platform.'),
    title: z.string().max(300).optional(),
    hashtags: z
      .array(z.string().regex(/^#?[\p{L}\p{N}_]{1,100}$/u))
      .max(60)
      .optional()
      .describe('Appended to the caption as #tags.'),
    first_comment: z.string().max(8000).optional(),
    link: z.string().url().max(2000).optional(),
    alt_text: z.string().max(1000).optional(),
    format: z
      .enum(['feed', 'reel'])
      .optional()
      .describe(
        'Video only: "reel" (Facebook/Instagram Reels) or "feed" (a regular video post). Default: the platform default from get_platform_rules.',
      ),
    privacy: z
      .enum(['public', 'followers', 'friends', 'private', 'unlisted'])
      .optional()
      .describe(
        'TikTok (required: TikTok forbids a default, so ask the brand once and reuse it): public, followers, friends or private. YouTube: public (default), unlisted or private.',
      ),
    interactions: z
      .object({ comments: z.boolean(), duet: z.boolean(), stitch: z.boolean() })
      .partial()
      .strict()
      .optional()
      .describe('TikTok: which interactions to allow. All off unless turned on (TikTok rule).'),
    call_to_action: z
      .enum(['BOOK', 'ORDER', 'SHOP', 'LEARN_MORE', 'SIGN_UP', 'CALL'])
      .optional()
      .describe(
        'Google Business Profile button. Needs `link` except CALL (uses the profile phone). Default with a link: LEARN_MORE.',
      ),
  })
  .strict();

/** Post fields without defaults: also the shape of a partial update (update_post). */
const postFields = {
  caption: z.string().max(70_000),
  media_ids: z.array(z.string().uuid()).max(20),
  targets: z
    .array(z.string().min(1).max(100))
    .min(1)
    .max(20)
    .describe(
      'Platform names ("facebook", "instagram", "linkedin") or account_ids from list_accounts.',
    ),
  per_platform: z.record(z.string(), PerPlatformSchema),
  link: z.string().url().max(2000),
  first_comment: z.string().max(8000),
  alt_text: z.string().max(1000),
  when: WhenSchema,
  category: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,39}$/, 'lower_snake_case, up to 40 characters')
    .describe(
      'Content category for content_mix_report, e.g. educational, project_showcase, offer, behind_the_scenes, testimonial, tips, announcement.',
    ),
};

export const PostSpecSchema = z.object({
  ...postFields,
  caption: postFields.caption.default(''),
  media_ids: postFields.media_ids.default([]),
  per_platform: postFields.per_platform.default({}),
  link: postFields.link.optional(),
  first_comment: postFields.first_comment.optional(),
  alt_text: postFields.alt_text.optional(),
  when: postFields.when.default({ type: 'draft' }),
  category: postFields.category.optional(),
});
export type PostSpec = z.infer<typeof PostSpecSchema>;

export const CreatePostInput = PostSpecSchema.extend({
  brand: z.string(),
  idempotency_key: z
    .string()
    .min(8)
    .max(200)
    .optional()
    .describe('Same key + same request → the same post, never a second one.'),
  dry_run: z.boolean().optional(),
});

// ---------------- rows ----------------

interface PostRow {
  id: string;
  brand_id: string;
  status: string;
  caption: string;
  media_ids: string[];
  overrides: Record<string, unknown>;
  when_spec: When;
  scheduled_at: Date | null;
  created_by: string;
  idempotency_key: string | null;
  request_hash: string | null;
  approval_id: string | null;
  category: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface TargetRow {
  id: string;
  post_id: string;
  brand_id: string;
  account_id: string;
  platform: string;
  status: TargetStatus;
  content: TargetContentStored;
  caption_norm: string;
  media_hashes: string[];
  scheduled_at: Date | null;
  next_attempt_at: Date | null;
  attempts: number;
  lease_owner: string | null;
  lease_until: Date | null;
  attempt_started_at: Date | null;
  checkpoint: Record<string, unknown>;
  remote_id: string | null;
  remote_url: string | null;
  error_code: string | null;
  error_message: string | null;
  error_fix: string | null;
  published_at: Date | null;
}

export interface TargetContentStored {
  caption: string;
  title?: string;
  link?: string;
  first_comment?: string;
  alt_text?: string;
  /** Video format chosen for this platform ("feed" or "reel"). */
  format?: string;
  privacy?: string;
  interactions?: { comments?: boolean; duet?: boolean; stitch?: boolean };
  call_to_action?: string;
  media_ids: string[];
}

// ---------------- planning ----------------

export const LIVE_STATUSES = [
  'pending_approval',
  'scheduled',
  'publishing',
  'retry_wait',
  'published',
  'needs_review',
];

interface PlannedTarget {
  account: AccountRow;
  content: TargetContentStored;
  media: MediaRow[];
  issues: RuleIssue[];
}

interface Plan {
  brand: BrandRow;
  targets: PlannedTarget[];
  scheduledAt: Date | null;
  local: string | null;
  decision: PolicyDecision;
  warnings: string[];
}

function resolveTargets(
  deps: Deps,
  refs: string[],
  accounts: AccountRow[],
  draft: boolean,
): AccountRow[] {
  const publishable = accounts.filter((a) => a.platform !== 'google_drive');
  const out = new Map<string, AccountRow>();
  for (const ref of refs) {
    const byId = publishable.find((a) => a.id === ref);
    const matches = byId ? [byId] : publishable.filter((a) => a.platform === ref.toLowerCase());
    if (matches.length === 0) {
      throw new ToolError(
        'target_not_connected',
        `No connected ${ref} account for this brand.`,
        `Call list_accounts; connect it with get_connect_link (platform="${ref === 'instagram' ? 'facebook' : ref}").`,
      );
    }
    if (matches.length > 1) {
      throw new ToolError(
        'target_ambiguous',
        `This brand has ${matches.length} ${ref} accounts.`,
        `Pass account_ids instead: ${matches.map((m) => `${m.id} (${m.display_name})`).join(', ')}.`,
      );
    }
    const a = matches[0]!;
    if (!draft) requireLiveApi(deps.cfg, a.platform);
    if (!deps.adapters.get(a.platform)) {
      throw new ToolError(
        'platform_disabled',
        `Publishing to ${a.platform} is not enabled on this server.`,
        'Remove this target.',
      );
    }
    if (!draft && a.status !== 'active') {
      throw new ToolError(
        'account_needs_reconnect',
        `${a.platform} account "${a.display_name}" needs to be reconnected (${a.last_error ?? a.status}).`,
        `Call get_connect_link for ${a.platform}, or save as a draft.`,
      );
    }
    out.set(a.id, a);
  }
  return [...out.values()];
}

function contentFor(spec: PostSpec, platform: string, kitHashtags: string[]): TargetContentStored {
  const o = spec.per_platform[platform] ?? {};
  let caption = o.caption ?? spec.caption;
  const tags = o.hashtags ?? [];
  if (tags.length)
    caption = `${caption.trimEnd()}\n\n${tags.map((t) => (t.startsWith('#') ? t : `#${t}`)).join(' ')}`;
  void kitHashtags;
  const c: TargetContentStored = { caption, media_ids: spec.media_ids };
  const link = o.link ?? spec.link;
  const first = o.first_comment ?? spec.first_comment;
  const alt = o.alt_text ?? spec.alt_text;
  if (o.title) c.title = o.title;
  if (link) c.link = link;
  if (first) c.first_comment = first;
  if (alt) c.alt_text = alt;
  if (o.format) c.format = o.format;
  if (o.privacy) c.privacy = o.privacy;
  if (o.interactions) c.interactions = o.interactions;
  if (o.call_to_action) c.call_to_action = o.call_to_action;
  return c;
}

/** Perceptual hashes of a target's images (videos and not-yet-hashed images have none). */
function phashesOf(media: ReadonlyArray<{ phash: string | null }>): string[] {
  return media.flatMap((m) => (m.phash ? [m.phash] : []));
}

async function existingTargets(
  c: pg.PoolClient,
  brandId: string,
  from: Date,
  to: Date,
): Promise<Array<ExistingTarget>> {
  const rows = await many<{
    post_id: string;
    platform: string;
    scheduled_at: Date;
    caption_norm: string;
    media_hashes: string[];
    media_phashes: string[];
  }>(
    c,
    `SELECT post_id, platform, scheduled_at, caption_norm, media_hashes, media_phashes FROM post_targets
     WHERE brand_id = $1 AND status = ANY($2::text[]) AND scheduled_at BETWEEN $3 AND $4`,
    [brandId, LIVE_STATUSES, from, to],
  );
  return rows.map((r) => ({
    postId: r.post_id,
    platform: r.platform,
    scheduledAt: r.scheduled_at,
    captionNorm: r.caption_norm,
    mediaHashes: r.media_hashes,
    mediaPhashes: r.media_phashes,
  }));
}

async function plan(
  deps: Deps,
  c: pg.PoolClient,
  brand: BrandRow,
  spec: PostSpec,
  ignorePostId?: string,
): Promise<Plan> {
  const policy = policyOf(brand);
  const draft = spec.when.type === 'draft';
  const accounts = resolveTargets(deps, spec.targets, await listAccounts(c, brand.id), draft);
  const media = await requireMedia(deps, brand.id, spec.media_ids);
  const kit = (brand.brand_kit.default_hashtags as string[] | undefined) ?? [];

  const now = deps.now();
  const window = Math.max(policy.duplicate_window_days, 1) * 86_400_000;
  const around = await existingTargets(
    c,
    brand.id,
    new Date(now.getTime() - window),
    new Date(now.getTime() + 420 * 86_400_000),
  );
  const platforms = new Set(accounts.map((a) => a.platform));
  const minGap = policy.min_minutes_between_posts * 60_000;
  const resolved = resolveWhen(spec.when, {
    brandTz: brand.timezone,
    slots: brand.posting_slots as Slot[],
    now,
    isTaken: (d) =>
      around.some(
        (e) =>
          e.postId !== ignorePostId &&
          platforms.has(e.platform) &&
          Math.abs(e.scheduledAt.getTime() - d.getTime()) < Math.max(minGap, 60_000),
      ),
  });

  const targets: PlannedTarget[] = accounts.map((account) => {
    const content = contentFor(spec, account.platform, kit);
    const issues = validateForPlatform(
      account.platform,
      content,
      media.map((m) => ({
        id: m.id,
        kind: m.kind,
        mime: m.mime,
        width: m.width,
        height: m.height,
        bytes: Number(m.bytes),
        durationMs: m.duration_ms,
      })),
    );
    return { account, content, media, issues };
  });

  const [kill] = await Promise.all([getGlobalKill(c, deps.cfg.GLOBAL_KILL_SWITCH)]);
  const decision = evaluatePost({
    policy,
    timezone: brand.timezone,
    brandPaused: brand.paused,
    globalKill: kill.on,
    requested: draft ? 'draft' : 'publish',
    targets: targets.map((t) => ({
      key: `${t.account.platform}:${t.account.id}`,
      platform: t.account.platform,
      scheduledAt: resolved.scheduledAt,
      caption: t.content.caption,
      otherTexts: [t.content.title, t.content.first_comment, t.content.alt_text].filter(
        (x): x is string => Boolean(x),
      ),
      mediaHashes: t.media.map((m) => m.sha256),
      mediaPhashes: phashesOf(t.media),
    })),
    existing: around,
    ...(ignorePostId ? { ignorePostId } : {}),
  });

  const unused = Object.keys(spec.per_platform).filter((p) => !platforms.has(p));
  const warnings = [...resolved.warnings];
  if (unused.length)
    warnings.push(`per_platform has entries for platforms not targeted: ${unused.join(', ')}.`);
  return {
    brand,
    targets,
    scheduledAt: resolved.scheduledAt,
    local: resolved.local,
    decision,
    warnings,
  };
}

function planIssues(p: Plan): Array<Record<string, unknown>> {
  return p.targets.flatMap((t) =>
    t.issues.map((i) => ({
      platform: t.account.platform,
      severity: i.severity,
      code: i.code,
      message: i.message,
      fix: i.fix,
    })),
  );
}

function planPreview(p: Plan): Record<string, unknown> {
  return {
    outcome: p.decision.outcome,
    autonomy: p.decision.autonomy,
    scheduled_at: p.scheduledAt?.toISOString() ?? null,
    scheduled_local: p.local,
    targets: p.targets.map((t) => ({
      platform: t.account.platform,
      account: t.account.display_name,
      caption_chars: [...t.content.caption].length,
      caption: t.content.caption,
      ...(t.content.first_comment ? { first_comment: t.content.first_comment } : {}),
    })),
    rule_issues: planIssues(p),
    policy_violations: p.decision.violations,
    notes: p.decision.notes,
    warnings: p.warnings,
  };
}

function blockingIssues(p: Plan): Array<Record<string, unknown>> {
  return planIssues(p).filter((i) => i.severity === 'error');
}

// ---------------- views ----------------

export async function postView(
  deps: Deps,
  brand: BrandRow,
  post: PostRow,
  targets: TargetRow[],
): Promise<Record<string, unknown>> {
  const tz = brand.timezone;
  const url =
    post.status === 'pending_approval' ? await approvalUrl(deps, brand.id, post.approval_id) : null;
  return {
    post_id: post.id,
    brand: brand.slug,
    status: post.status,
    scheduled_at: post.scheduled_at?.toISOString() ?? null,
    scheduled_local: post.scheduled_at ? formatLocal(post.scheduled_at, tz) : null,
    ...(url ? { approval_url: url } : {}),
    caption: post.caption.length > 280 ? `${post.caption.slice(0, 280)}…` : post.caption,
    media_ids: post.media_ids,
    ...(post.category ? { category: post.category } : {}),
    targets: targets.map((t) => ({
      target_id: t.id,
      platform: t.platform,
      account_id: t.account_id,
      status: t.status,
      ...(t.remote_url ? { url: t.remote_url } : {}),
      ...(t.published_at ? { published_at: t.published_at.toISOString() } : {}),
      ...(t.status === 'retry_wait' && t.next_attempt_at
        ? { next_attempt_at: t.next_attempt_at.toISOString(), attempts: t.attempts }
        : {}),
      ...(t.error_message ? { error: t.error_message, fix: t.error_fix } : {}),
      ...(Array.isArray(t.checkpoint.warnings) ? { warnings: t.checkpoint.warnings } : {}),
    })),
    created_at: post.created_at.toISOString(),
  };
}

export async function loadPost(
  deps: Deps,
  c: pg.PoolClient | Deps['db'],
  brandIds: Caller['brandAccess'],
  postId: string,
  lock = false,
): Promise<{ post: PostRow; targets: TargetRow[] }> {
  if (!/^[0-9a-f-]{36}$/i.test(postId))
    throw new ToolError(
      'post_not_found',
      `Post ${postId} was not found.`,
      'Call list_posts to find post ids.',
    );
  const post = await one<PostRow>(
    c,
    `SELECT * FROM posts WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`,
    [postId],
  );
  if (!post || (brandIds !== 'all' && !brandIds.includes(post.brand_id))) {
    throw new ToolError(
      'post_not_found',
      `Post ${postId} was not found.`,
      'Call list_posts to find post ids.',
    );
  }
  const targets = await many<TargetRow>(
    c,
    `SELECT * FROM post_targets WHERE brand_id = $1 AND post_id = $2 ORDER BY platform ${lock ? 'FOR UPDATE' : ''}`,
    [post.brand_id, post.id],
  );
  return { post, targets };
}

async function refreshPostStatus(
  c: pg.PoolClient | Deps['db'],
  brandId: string,
  postId: string,
): Promise<void> {
  const rows = await many<{ status: TargetStatus }>(
    c,
    'SELECT status FROM post_targets WHERE brand_id = $1 AND post_id = $2',
    [brandId, postId],
  );
  await c.query(
    'UPDATE posts SET status = $3, updated_at = now() WHERE brand_id = $1 AND id = $2',
    [brandId, postId, aggregatePostStatus(rows.map((r) => r.status))],
  );
}
export { refreshPostStatus };

// ---------------- operations ----------------

function requestHash(input: z.infer<typeof CreatePostInput>): string {
  const { dry_run: _d, idempotency_key: _k, ...rest } = input;
  return sha256Hex(stableStringify(rest));
}

export async function validatePost(
  deps: Deps,
  caller: Caller,
  input: z.infer<typeof CreatePostInput>,
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, input.brand);
    const client = await deps.db.connect();
    try {
      const p = await plan(deps, client, brand, input);
      const blocking = blockingIssues(p);
      return { ok: blocking.length === 0 && p.decision.outcome !== 'blocked', ...planPreview(p) };
    } finally {
      client.release();
    }
  });
}

export async function createPost(
  deps: Deps,
  caller: Caller,
  input: z.infer<typeof CreatePostInput>,
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, input.brand);
    const hash = requestHash(input);

    const replay = async (): Promise<Record<string, unknown> | null> => {
      if (!input.idempotency_key) return null;
      const prev = await one<PostRow>(
        deps.db,
        'SELECT * FROM posts WHERE brand_id = $1 AND idempotency_key = $2',
        [brand.id, input.idempotency_key],
      );
      if (!prev) return null;
      if (prev.request_hash !== hash) {
        throw new ToolError(
          'idempotency_conflict',
          `idempotency_key "${input.idempotency_key}" was already used for a different post (${prev.id}).`,
          'Use a new idempotency_key for a new post, or get_post to see the existing one.',
        );
      }
      const targets = await many<TargetRow>(
        deps.db,
        'SELECT * FROM post_targets WHERE brand_id = $1 AND post_id = $2 ORDER BY platform',
        [brand.id, prev.id],
      );
      return { ...(await postView(deps, brand, prev, targets)), idempotent_replay: true };
    };

    const prior = await replay();
    if (prior) return prior;

    const draft = input.when.type === 'draft';
    try {
      const result = await tx(deps.db, async (c) => {
        // Serialise writers per brand so caps and duplicate checks see each other.
        await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`brand:${brand.id}`]);
        // A concurrent call with the same key may have committed while we waited for the lock.
        if (input.idempotency_key && !input.dry_run) {
          const dup = await one(
            c,
            'SELECT 1 FROM posts WHERE brand_id = $1 AND idempotency_key = $2',
            [brand.id, input.idempotency_key],
          );
          if (dup) return { __replay: true as const };
        }
        const locked = (await one<BrandRow>(c, 'SELECT * FROM brands WHERE id = $1', [brand.id]))!;
        const p = await plan(deps, c, locked, input);
        const blocking = blockingIssues(p);

        if (input.dry_run) {
          await audit(c, {
            brandId: brand.id,
            actor: caller.actor,
            action: 'post.create',
            result: 'dry_run',
            detail: { outcome: p.decision.outcome },
          });
          return {
            dry_run: true,
            would_succeed: (draft || blocking.length === 0) && p.decision.outcome !== 'blocked',
            ...planPreview(p),
          };
        }
        if (!draft && blocking.length) {
          await audit(c, {
            brandId: brand.id,
            actor: caller.actor,
            action: 'post.create',
            result: 'blocked',
            detail: { reason: 'validation', issues: blocking },
          });
          return {
            __error: new ToolError(
              'validation_failed',
              'The post breaks platform rules (nothing was saved).',
              'Fix every issue listed, then call create_post again (validate_post checks without saving).',
              { issues: blocking },
            ),
          };
        }
        if (p.decision.outcome === 'blocked') {
          await audit(c, {
            brandId: brand.id,
            actor: caller.actor,
            action: 'post.create',
            result: 'blocked',
            detail: { reason: 'policy', violations: p.decision.violations },
          });
          return {
            __error: new ToolError(
              'policy_blocked',
              'The brand policy blocks this post (nothing was saved).',
              'Apply each fix in violations and try again.',
              { violations: p.decision.violations },
            ),
          };
        }

        const status: TargetStatus =
          p.decision.outcome === 'publish'
            ? 'scheduled'
            : p.decision.outcome === 'pending_approval'
              ? 'pending_approval'
              : 'draft';
        const post = (await one<PostRow>(
          c,
          `INSERT INTO posts (brand_id, status, caption, media_ids, overrides, when_spec, scheduled_at, created_by, idempotency_key, request_hash, category)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
          [
            brand.id,
            status,
            input.caption,
            input.media_ids,
            JSON.stringify({
              targets: input.targets,
              per_platform: input.per_platform,
              link: input.link,
              first_comment: input.first_comment,
              alt_text: input.alt_text,
            }),
            JSON.stringify(input.when),
            p.scheduledAt,
            caller.actor.email ? `${caller.actor.id} (${caller.actor.email})` : caller.actor.id,
            input.idempotency_key ?? null,
            hash,
            input.category ?? null,
          ],
        ))!;
        const targets = await insertTargets(c, post, p, status);
        if (status === 'pending_approval') {
          const a = await createApproval(c, deps, {
            brandId: brand.id,
            kind: 'post',
            subjectId: post.id,
            payload: {},
            requestedBy: caller.actor,
          });
          await c.query('UPDATE posts SET approval_id = $2 WHERE id = $1', [post.id, a.id]);
          post.approval_id = a.id;
        }
        await audit(c, {
          brandId: brand.id,
          actor: caller.actor,
          action: 'post.create',
          target: post.id,
          result: 'ok',
          after: { status, scheduled_at: p.scheduledAt, targets: targets.map((t) => t.platform) },
          detail: { notes: p.decision.notes },
        });
        return { post, targets, p };
      });

      if ('__replay' in result) return (await replay())!;
      if ('__error' in result) throw result.__error;
      if ('dry_run' in result) return result;
      const { post, targets, p } = result as { post: PostRow; targets: TargetRow[]; p: Plan };
      if (
        post.status === 'scheduled' &&
        p.scheduledAt &&
        p.scheduledAt.getTime() <= deps.now().getTime() + 60_000
      )
        await deps.notifyDue?.();
      const view = await postView(deps, brand, post, targets);
      const notes = [
        ...p.decision.notes,
        ...p.warnings,
        ...planIssues(p)
          .filter((i) => i.severity !== 'error')
          .map((i) => `${i.platform}: ${i.message}`),
      ];
      if (post.status === 'pending_approval')
        notes.unshift('Waiting for human approval: share approval_url with the approver.');
      return { ...view, ...(notes.length ? { notes } : {}) };
    } catch (err) {
      if ((err as { code?: string }).code === '23505' && input.idempotency_key) {
        const again = await replay();
        if (again) return again;
      }
      throw err;
    }
  });
}

async function insertTargets(
  c: pg.PoolClient,
  post: PostRow,
  p: Plan,
  status: TargetStatus,
): Promise<TargetRow[]> {
  const out: TargetRow[] = [];
  for (const t of p.targets) {
    const row = await one<TargetRow>(
      c,
      `INSERT INTO post_targets (post_id, brand_id, account_id, platform, status, content, caption_norm, media_hashes, scheduled_at, next_attempt_at, media_phashes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
      [
        post.id,
        post.brand_id,
        t.account.id,
        t.account.platform,
        status,
        JSON.stringify(t.content),
        normalizeCaption(t.content.caption),
        t.media.map((m) => m.sha256),
        p.scheduledAt,
        status === 'scheduled' ? p.scheduledAt : null,
        phashesOf(t.media),
      ],
    );
    out.push(row!);
    // Queue video conversions now, so they are ready by publish time (drafts wait).
    if (status !== 'draft') {
      for (const m of t.media.filter((x) => x.kind === 'video')) {
        await queueVideoRendition(
          c,
          m,
          t.account.platform,
          variantFor(m, t.account.platform, t.content.format, t.media.length),
        );
      }
    }
  }
  return out;
}

const EDITABLE: TargetStatus[] = [
  'draft',
  'pending_approval',
  'scheduled',
  'retry_wait',
  'failed',
  'missed',
  'rejected',
  'cancelled',
];

/**
 * Only the fields given change. (Not `PostSpecSchema.partial()`: in zod 4 the defaults would
 * still fill omitted fields, so editing the caption would empty the media and make a draft.)
 */
export const UpdatePostInput = z
  .object(postFields)
  .partial()
  .extend({
    post_id: z.string().uuid(),
    idempotency_key: z.string().min(8).max(200).optional(),
    dry_run: z.boolean().optional(),
  });

export async function updatePost(
  deps: Deps,
  caller: Caller,
  input: z.infer<typeof UpdatePostInput>,
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    return tx(deps.db, async (c) => {
      await needRoleOn(deps, caller, c, 'posts', input.post_id);
      const { post, targets } = await loadPost(deps, c, caller.brandAccess, input.post_id, true);
      const brand = (await one<BrandRow>(c, 'SELECT * FROM brands WHERE id = $1', [
        post.brand_id,
      ]))!;
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`brand:${brand.id}`]);
      const locked = targets.filter((t) => !EDITABLE.includes(t.status));
      if (locked.length) {
        throw new ToolError(
          'post_locked',
          `This post can no longer be edited (${locked.map((t) => `${t.platform}: ${t.status}`).join(', ')}).`,
          'Create a new post instead.',
        );
      }
      const o = post.overrides as Partial<PostSpec>;
      const spec = PostSpecSchema.parse({
        caption: input.caption ?? post.caption,
        media_ids: input.media_ids ?? post.media_ids,
        targets: input.targets ?? o.targets,
        per_platform: input.per_platform ?? o.per_platform ?? {},
        link: input.link ?? o.link,
        first_comment: input.first_comment ?? o.first_comment,
        alt_text: input.alt_text ?? o.alt_text,
        when: input.when ?? post.when_spec,
        category: input.category ?? post.category ?? undefined,
      });
      const p = await plan(deps, c, brand, spec, post.id);
      const blocking = blockingIssues(p);
      const draft = spec.when.type === 'draft';
      if (input.dry_run)
        return {
          dry_run: true,
          would_succeed: (draft || !blocking.length) && p.decision.outcome !== 'blocked',
          ...planPreview(p),
        };
      if (!draft && blocking.length)
        throw new ToolError(
          'validation_failed',
          'The updated post breaks platform rules (nothing changed).',
          'Fix every issue listed.',
          { issues: blocking },
        );
      if (p.decision.outcome === 'blocked') {
        await audit(c, {
          brandId: brand.id,
          actor: caller.actor,
          action: 'post.update',
          target: post.id,
          result: 'blocked',
          detail: { violations: p.decision.violations },
        });
        throw new ToolError(
          'policy_blocked',
          'The brand policy blocks this change (nothing changed).',
          'Apply each fix in violations.',
          { violations: p.decision.violations },
        );
      }
      const status: TargetStatus =
        p.decision.outcome === 'publish'
          ? 'scheduled'
          : p.decision.outcome === 'pending_approval'
            ? 'pending_approval'
            : 'draft';
      await c.query('DELETE FROM post_targets WHERE brand_id = $1 AND post_id = $2', [
        brand.id,
        post.id,
      ]);
      const updated = (await one<PostRow>(
        c,
        `UPDATE posts SET status = $3, caption = $4, media_ids = $5, overrides = $6, when_spec = $7, scheduled_at = $8, category = $9, approval_id = NULL, updated_at = now()
         WHERE brand_id = $1 AND id = $2 RETURNING *`,
        [
          brand.id,
          post.id,
          status,
          spec.caption,
          spec.media_ids,
          JSON.stringify({
            targets: spec.targets,
            per_platform: spec.per_platform,
            link: spec.link,
            first_comment: spec.first_comment,
            alt_text: spec.alt_text,
          }),
          JSON.stringify(spec.when),
          p.scheduledAt,
          spec.category ?? null,
        ],
      ))!;
      const newTargets = await insertTargets(c, updated, p, status);
      if (status === 'pending_approval') {
        const a = await createApproval(c, deps, {
          brandId: brand.id,
          kind: 'post',
          subjectId: post.id,
          payload: {},
          requestedBy: caller.actor,
        });
        await c.query('UPDATE posts SET approval_id = $2 WHERE id = $1', [post.id, a.id]);
        updated.approval_id = a.id;
      } else {
        await c.query(
          "UPDATE approvals SET status = 'superseded' WHERE subject_id = $1 AND status = 'pending'",
          [post.id],
        );
      }
      await audit(c, {
        brandId: brand.id,
        actor: caller.actor,
        action: 'post.update',
        target: post.id,
        result: 'ok',
        before: { status: post.status, scheduled_at: post.scheduled_at, caption: post.caption },
        after: { status, scheduled_at: p.scheduledAt, caption: spec.caption },
      });
      return postView(deps, brand, updated, newTargets);
    });
  });
}

const CANCELLABLE: TargetStatus[] = ['draft', 'pending_approval', 'scheduled', 'retry_wait'];

export async function cancelPost(
  deps: Deps,
  caller: Caller,
  postId: string,
  reason?: string,
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    return tx(deps.db, async (c) => {
      await needRoleOn(deps, caller, c, 'posts', postId);
      const { post, targets } = await loadPost(deps, c, caller.brandAccess, postId, true);
      const cancelled = targets.filter((t) => CANCELLABLE.includes(t.status));
      const kept = targets.filter((t) => !CANCELLABLE.includes(t.status));
      if (cancelled.length) {
        await c.query(
          `UPDATE post_targets SET status = 'cancelled', next_attempt_at = NULL, updated_at = now() WHERE brand_id = $1 AND id = ANY($2::uuid[])`,
          [post.brand_id, cancelled.map((t) => t.id)],
        );
      }
      await c.query(
        "UPDATE approvals SET status = 'superseded' WHERE subject_id = $1 AND status = 'pending'",
        [post.id],
      );
      await refreshPostStatus(c, post.brand_id, post.id);
      await audit(c, {
        brandId: post.brand_id,
        actor: caller.actor,
        action: 'post.cancel',
        target: post.id,
        result: 'ok',
        detail: {
          reason,
          cancelled: cancelled.map((t) => t.platform),
          kept: kept.map((t) => `${t.platform}:${t.status}`),
        },
      });
      return {
        post_id: post.id,
        cancelled: cancelled.map((t) => t.platform),
        ...(kept.length
          ? {
              not_cancelled: kept.map((t) => ({
                platform: t.platform,
                status: t.status,
                why: t.status === 'publishing' ? 'publishing right now' : `already ${t.status}`,
              })),
            }
          : {}),
      };
    });
  });
}

export async function retryTarget(
  deps: Deps,
  caller: Caller,
  targetId: string,
  confirmNotPublished?: boolean,
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    return tx(deps.db, async (c) => {
      if (!/^[0-9a-f-]{36}$/i.test(targetId))
        throw new ToolError(
          'target_not_found',
          `Target ${targetId} was not found.`,
          'Use target_id from get_post.',
        );
      await needRoleOn(deps, caller, c, 'post_targets', targetId);
      const t = await one<TargetRow>(c, 'SELECT * FROM post_targets WHERE id = $1 FOR UPDATE', [
        targetId,
      ]);
      if (!t || (caller.brandAccess !== 'all' && !caller.brandAccess.includes(t.brand_id))) {
        throw new ToolError(
          'target_not_found',
          `Target ${targetId} was not found.`,
          'Use target_id from get_post.',
        );
      }
      if (!['failed', 'missed', 'needs_review'].includes(t.status)) {
        throw new ToolError(
          'not_retryable',
          `Target is ${t.status}; only failed, missed or needs_review targets can be retried.`,
          t.status === 'retry_wait' ? 'It will retry automatically.' : 'Nothing to do.',
        );
      }
      if (t.status === 'needs_review' && !confirmNotPublished) {
        throw new ToolError(
          'confirm_required',
          'This target may already be live (the server crashed mid-publish).',
          'Check the platform. If it is NOT there, call retry_post again with confirm_not_published: true.',
        );
      }
      const brand = (await one<BrandRow>(c, 'SELECT * FROM brands WHERE id = $1', [t.brand_id]))!;
      const kill = await getGlobalKill(c, deps.cfg.GLOBAL_KILL_SWITCH);
      if (kill.on || brand.paused)
        throw new ToolError(
          kill.on ? 'kill_switch' : 'brand_paused',
          'Publishing is stopped for this brand.',
          'Wait until a human resumes publishing.',
        );
      const acc = await one<AccountRow>(
        c,
        'SELECT * FROM accounts WHERE brand_id = $1 AND id = $2',
        [t.brand_id, t.account_id],
      );
      if (!acc || acc.status !== 'active')
        throw new ToolError(
          'account_needs_reconnect',
          'The account needs to be reconnected first.',
          `get_connect_link for ${t.platform}.`,
        );
      const checkpoint = t.status === 'needs_review' ? {} : t.checkpoint;
      await c.query(
        // A retry is an explicit decision to publish now, so the 6-hour lateness rule restarts.
        `UPDATE post_targets SET status = 'scheduled', scheduled_at = $4, next_attempt_at = $4, attempts = 0, error_code = NULL, error_message = NULL, error_fix = NULL,
           checkpoint = $3, lease_owner = NULL, lease_until = NULL, updated_at = now() WHERE brand_id = $1 AND id = $2`,
        [t.brand_id, t.id, JSON.stringify(checkpoint), deps.now()],
      );
      await refreshPostStatus(c, t.brand_id, t.post_id);
      await audit(c, {
        brandId: t.brand_id,
        actor: caller.actor,
        action: 'post.retry',
        target: t.id,
        result: 'ok',
        detail: { from: t.status, confirm_not_published: confirmNotPublished ?? false },
      });
      await deps.notifyDue?.();
      return {
        target_id: t.id,
        platform: t.platform,
        status: 'scheduled',
        message: 'Will publish within a minute.',
      };
    });
  });
}

export async function getPost(
  deps: Deps,
  caller: Caller,
  postId: string,
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const { post, targets } = await loadPost(
      deps,
      deps.db as unknown as pg.PoolClient,
      caller.brandAccess,
      postId,
    );
    const brand = (await one<BrandRow>(deps.db, 'SELECT * FROM brands WHERE id = $1', [
      post.brand_id,
    ]))!;
    return postView(deps, brand, post, targets);
  });
}

export const ListPostsInput = z.object({
  brand: z.string(),
  from: z.string().optional().describe('ISO date/time (inclusive). Default: 7 days ago.'),
  to: z.string().optional().describe('ISO date/time (exclusive). Default: 30 days ahead.'),
  status: z
    .string()
    .optional()
    .describe('Filter by post status, e.g. "scheduled", "published", "failed".'),
  cursor: z.string().optional(),
  limit: z.number().int().min(1).max(50).default(20),
});

/**
 * Tools that name a post or target instead of a brand check the caller's role here (issue
 * #40), before any FOR UPDATE read: a viewer cannot lock rows, so it would otherwise get a
 * misleading "not found".
 */
async function needRoleOn(
  deps: Deps,
  caller: Caller,
  c: DbClient,
  table: 'posts' | 'post_targets',
  id: string,
): Promise<void> {
  if (!caller.need || caller.need === 'viewer' || !UUID_RE.test(id)) return;
  const row = await one<{ brand_id: string }>(c, `SELECT brand_id FROM ${table} WHERE id = $1`, [
    id,
  ]);
  if (row) await requireRole(deps, row.brand_id, caller.need);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function listPosts(
  deps: Deps,
  caller: Caller,
  input: z.infer<typeof ListPostsInput>,
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, input.brand);
    const now = deps.now();
    const parse = (s: string | undefined, def: Date) => {
      if (!s) return def;
      const d = new Date(s);
      if (Number.isNaN(d.getTime()))
        throw new ToolError(
          'invalid_time',
          `"${s}" is not a valid date.`,
          'Use ISO format, e.g. 2026-12-01.',
        );
      return d;
    };
    const from = parse(input.from, new Date(now.getTime() - 7 * 86_400_000));
    const to = parse(input.to, new Date(now.getTime() + 30 * 86_400_000));
    const after = input.cursor
      ? Buffer.from(input.cursor, 'base64url').toString().split('|')
      : null;
    const rows = await many<PostRow>(
      deps.db,
      `SELECT * FROM posts WHERE brand_id = $1
         AND COALESCE(scheduled_at, created_at) >= $2 AND COALESCE(scheduled_at, created_at) < $3
         AND ($4::text IS NULL OR status = $4)
         AND ($5::timestamptz IS NULL OR (COALESCE(scheduled_at, created_at), id) > ($5, $6::uuid))
       ORDER BY COALESCE(scheduled_at, created_at), id LIMIT $7`,
      [
        brand.id,
        from,
        to,
        input.status ?? null,
        after?.[0] ?? null,
        after?.[1] ?? null,
        input.limit + 1,
      ],
    );
    const page = rows.slice(0, input.limit);
    const ids = page.map((p) => p.id);
    const targets = ids.length
      ? await many<TargetRow>(
          deps.db,
          'SELECT * FROM post_targets WHERE brand_id = $1 AND post_id = ANY($2::uuid[])',
          [brand.id, ids],
        )
      : [];
    const posts = page.map((p) => ({
      post_id: p.id,
      status: p.status,
      scheduled_local: p.scheduled_at ? formatLocal(p.scheduled_at, brand.timezone) : null,
      caption: p.caption.length > 120 ? `${p.caption.slice(0, 120)}…` : p.caption,
      targets: targets
        .filter((t) => t.post_id === p.id)
        .map((t) => ({
          platform: t.platform,
          status: t.status,
          ...(t.remote_url ? { url: t.remote_url } : {}),
        })),
    }));
    const last = page[page.length - 1];
    return {
      brand: brand.slug,
      timezone: brand.timezone,
      posts,
      next_cursor:
        rows.length > input.limit && last
          ? Buffer.from(
              `${(last.scheduled_at ?? last.created_at).toISOString()}|${last.id}`,
            ).toString('base64url')
          : null,
    };
  });
}
