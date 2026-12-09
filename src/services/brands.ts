import { z } from 'zod';
import { asActor, narrowTo } from '../db/scope.js';
import type { Caller, Deps } from '../context.js';
import { tx } from '../db/pool.js';
import { audit, findBrand, getGlobalKill, listBrands, one, type BrandRow } from '../db/repo.js';
import { ToolError } from '../lib/errors.js';
import { assertTimeZone, SlotSchema } from '../lib/time.js';
import { diffPolicy, effectiveAutonomy } from '../policy/engine.js';
import { DEFAULT_POLICY, PolicyPatchSchema, PolicySchema, type Policy } from '../policy/schema.js';
import { createApproval } from './approvals.js';

const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'colour must be #RRGGBB');

export const BrandKitSchema = z
  .object({
    logo_media_id: z.string().uuid().optional(),
    colors: z
      .object({ primary: hex, secondary: hex, accent: hex, text: hex, background: hex })
      .partial()
      .optional(),
    fonts: z
      .object({ heading: z.string().max(80), body: z.string().max(80) })
      .partial()
      .optional(),
    voice: z.string().max(2000).optional(),
    do_words: z.array(z.string().max(100)).max(200).optional(),
    dont_words: z.array(z.string().max(100)).max(200).optional(),
    default_hashtags: z
      .array(z.string().regex(/^#?[\p{L}\p{N}_]{1,100}$/u))
      .max(30)
      .optional(),
    cta: z.string().max(300).optional(),
  })
  .strict();

export const ProfileSchema = z
  .object({
    industry: z.string().max(200).optional(),
    location: z.string().max(300).optional(),
    services: z.array(z.string().max(200)).max(100).optional(),
    website: z.string().url().max(500).optional(),
    phone: z.string().max(50).optional(),
    description: z.string().max(4000).optional(),
    content_mix: z
      .record(z.string().regex(/^[a-z][a-z0-9_]{0,39}$/), z.number().int().min(1).max(100))
      .refine((m) => Object.keys(m).length <= 20, 'At most 20 categories.')
      .optional()
      .describe(
        'Target content mix as weights per post category, e.g. {"educational": 3, "project_showcase": 3, "offer": 1}. Used by content_mix_report and suggest_slots.',
      ),
  })
  .strict();

export const UpsertBrandInput = z.object({
  brand: z.string().optional().describe('Existing brand id or slug to update. Omit to create.'),
  slug: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{1,62}$/)
    .optional()
    .describe('Short id, e.g. "growistan". Required when creating.'),
  name: z.string().min(1).max(200).optional(),
  timezone: z
    .string()
    .optional()
    .describe('IANA zone, e.g. "Asia/Karachi". Required when creating.'),
  profile: ProfileSchema.optional(),
  brand_kit: BrandKitSchema.optional(),
  posting_slots: z
    .array(SlotSchema)
    .max(50)
    .optional()
    .describe('Local posting times; days 1=Mon … 7=Sun.'),
  policy: PolicyPatchSchema.optional().describe(
    'Initial policy when creating. Loosening beyond defaults needs human approval.',
  ),
  idempotency_key: z.string().min(8).max(200).optional(),
  dry_run: z.boolean().optional(),
});

export function policyOf(b: BrandRow): Policy {
  return PolicySchema.parse(b.policy);
}

export async function requireBrand(deps: Deps, caller: Caller, ref: string): Promise<BrandRow> {
  return asActor(caller.actor, async () => {
    const b = await findBrand(deps.db, ref);
    if (!b || (caller.brandAccess !== 'all' && !caller.brandAccess.includes(b.id))) {
      throw new ToolError(
        'brand_not_found',
        `Brand "${ref}" was not found (or you cannot access it).`,
        'Call list_brands to see brands and their ids/slugs.',
      );
    }
    // From here on this call sees only this brand, even through a buggy query.
    narrowTo(b.id);
    return b;
  });
}

/**
 * Refuse a change to a brand the caller can see but not change (a viewer): a clear error up
 * front instead of a row-level-security failure half way through.
 */
export async function requireWritable(deps: Pick<Deps, 'db'>, brandId: string): Promise<void> {
  const r = await deps.db.query<{ ok: boolean }>(
    'SELECT $1::uuid = ANY (app_writable_brands()) AS ok',
    [brandId],
  );
  if (!r.rows[0]?.ok) {
    throw new ToolError(
      'forbidden',
      'You can view this brand but not change it.',
      'Ask a brand owner or an agency admin to make the change, or to give you the manager role.',
    );
  }
}

export function brandView(b: BrandRow, detail = false): Record<string, unknown> {
  const policy = policyOf(b);
  const base = {
    brand_id: b.id,
    slug: b.slug,
    name: b.name,
    timezone: b.timezone,
    autonomy: effectiveAutonomy(policy),
    paused: b.paused,
  };
  if (!detail) return base;
  return {
    ...base,
    paused_reason: b.paused_reason,
    profile: b.profile,
    brand_kit: b.brand_kit,
    posting_slots: b.posting_slots,
    policy,
  };
}

export async function listBrandsView(deps: Deps, caller: Caller): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const rows = await listBrands(deps.db, caller.brandAccess);
    const kill = await getGlobalKill(deps.db, deps.cfg.GLOBAL_KILL_SWITCH);
    return { brands: rows.map((b) => brandView(b)), global_kill_switch: kill.on };
  });
}

export async function upsertBrand(
  deps: Deps,
  caller: Caller,
  input: z.infer<typeof UpsertBrandInput>,
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    if (input.timezone) assertTimeZone(input.timezone);
    if (!input.brand) {
      if (!input.slug || !input.name || !input.timezone) {
        throw new ToolError(
          'missing_fields',
          'Creating a brand needs slug, name and timezone.',
          'Pass slug, name and timezone (e.g. "Asia/Karachi").',
        );
      }
      if (caller.brandAccess !== 'all') {
        throw new ToolError(
          'forbidden',
          'Only Growistan admins can create brands.',
          'Ask an admin to create the brand.',
        );
      }
      if (await findBrand(deps.db, input.slug)) {
        throw new ToolError(
          'slug_taken',
          `A brand with slug "${input.slug}" already exists.`,
          `Pass brand: "${input.slug}" to update it.`,
        );
      }
      if (input.dry_run)
        return {
          dry_run: true,
          would_create: { slug: input.slug, name: input.name, timezone: input.timezone },
        };
      const created = await tx(deps.db, async (c) => {
        const row = await one<BrandRow>(
          c,
          `INSERT INTO brands (slug, name, timezone, profile, brand_kit, posting_slots, policy)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
          [
            input.slug,
            input.name,
            input.timezone,
            JSON.stringify(input.profile ?? {}),
            JSON.stringify(input.brand_kit ?? {}),
            JSON.stringify(input.posting_slots ?? []),
            JSON.stringify(DEFAULT_POLICY),
          ],
        );
        await audit(c, {
          brandId: row!.id,
          actor: caller.actor,
          action: 'brand.create',
          target: row!.id,
          result: 'ok',
          after: brandView(row!, true),
        });
        return row!;
      });
      const out: Record<string, unknown> = { created: true, brand: brandView(created, true) };
      if (input.policy) out.policy_change = await setPolicy(deps, caller, created.id, input.policy);
      return out;
    }

    const brand = await requireBrand(deps, caller, input.brand);
    if (input.policy) {
      throw new ToolError(
        'use_set_policy',
        'Policy changes go through set_policy.',
        'Call set_policy with the fields to change.',
      );
    }
    if (input.slug && input.slug !== brand.slug) {
      throw new ToolError(
        'slug_immutable',
        'A brand slug cannot change.',
        'Keep the slug; change the name instead.',
      );
    }
    if (input.dry_run) return { dry_run: true, would_update: brand.id };
    const updated = await tx(deps.db, async (c) => {
      const row = await one<BrandRow>(
        c,
        `UPDATE brands SET
           name = COALESCE($2, name),
           timezone = COALESCE($3, timezone),
           profile = CASE WHEN $4::jsonb IS NULL THEN profile ELSE profile || $4::jsonb END,
           brand_kit = CASE WHEN $5::jsonb IS NULL THEN brand_kit ELSE brand_kit || $5::jsonb END,
           posting_slots = COALESCE($6::jsonb, posting_slots),
           updated_at = now()
         WHERE id = $1 RETURNING *`,
        [
          brand.id,
          input.name ?? null,
          input.timezone ?? null,
          input.profile ? JSON.stringify(input.profile) : null,
          input.brand_kit ? JSON.stringify(input.brand_kit) : null,
          input.posting_slots ? JSON.stringify(input.posting_slots) : null,
        ],
      );
      await audit(c, {
        brandId: brand.id,
        actor: caller.actor,
        action: 'brand.update',
        target: brand.id,
        result: 'ok',
        before: brandView(brand, true),
        after: brandView(row!, true),
      });
      return row!;
    });
    return { updated: true, brand: brandView(updated, true) };
  });
}

/**
 * Tightening applies at once. Loosening (more autonomy, higher caps, can_delete …) creates a
 * human approval and changes nothing until a person approves it.
 */
export async function setPolicy(
  deps: Deps,
  caller: Caller,
  brandRef: string,
  patch: Partial<Policy>,
  dryRun = false,
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, brandRef);
    const before = policyOf(brand);
    const after = PolicySchema.parse({ ...before, ...patch });
    const { loosened, tightened } = diffPolicy(before, after);
    if (loosened.length === 0 && tightened.length === 0) return { changed: false, policy: before };
    if (dryRun) return { dry_run: true, loosened, tightened, needs_approval: loosened.length > 0 };

    if (loosened.length === 0 || caller.actor.type === 'human') {
      await tx(deps.db, async (c) => {
        await c.query('UPDATE brands SET policy = $2, updated_at = now() WHERE id = $1', [
          brand.id,
          JSON.stringify(after),
        ]);
        await audit(c, {
          brandId: brand.id,
          actor: caller.actor,
          action: 'policy.set',
          target: brand.id,
          result: 'ok',
          before,
          after,
          detail: { loosened, tightened },
        });
      });
      return { changed: true, applied: true, tightened, loosened, policy: after };
    }

    const approval = await tx(deps.db, async (c) => {
      const a = await createApproval(c, deps, {
        brandId: brand.id,
        kind: 'policy',
        subjectId: null,
        payload: { before, after, loosened, tightened },
        requestedBy: caller.actor,
      });
      await audit(c, {
        brandId: brand.id,
        actor: caller.actor,
        action: 'policy.request',
        target: brand.id,
        result: 'ok',
        before,
        after,
        detail: { loosened, approval_id: a.id },
      });
      return a;
    });
    return {
      changed: false,
      applied: false,
      needs_approval: true,
      loosened,
      approval_url: approval.url,
      message:
        'This change loosens the brand policy, so a human must approve it. Share approval_url with them.',
    };
  });
}

export async function setPaused(
  deps: Deps,
  caller: Caller,
  brandRef: string,
  paused: boolean,
  reason?: string,
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, brandRef);
    if (
      !paused &&
      brand.paused &&
      caller.actor.type === 'claude' &&
      brand.paused_by &&
      !brand.paused_by.startsWith('claude:')
    ) {
      throw new ToolError(
        'human_pause',
        `This brand was paused by ${brand.paused_by}; only a human can resume it.`,
        'Ask that person to resume the brand.',
      );
    }
    await tx(deps.db, async (c) => {
      await c.query(
        'UPDATE brands SET paused = $2, paused_reason = $3, paused_by = $4, updated_at = now() WHERE id = $1',
        [
          brand.id,
          paused,
          paused ? (reason ?? null) : null,
          paused ? `${caller.actor.type}:${caller.actor.email ?? caller.actor.id}` : null,
        ],
      );
      await audit(c, {
        brandId: brand.id,
        actor: caller.actor,
        action: paused ? 'brand.pause' : 'brand.resume',
        target: brand.id,
        result: 'ok',
        detail: { reason },
      });
    });
    return { brand_id: brand.id, paused };
  });
}
