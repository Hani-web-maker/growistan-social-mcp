import { z } from 'zod';
import type { Caller, Deps } from '../context.js';
import { findBrand, many, one, type BrandRow } from '../db/repo.js';
import { asActor } from '../db/scope.js';
import { ToolError } from '../lib/errors.js';
import { createConnectLink, listAccountsView } from './accounts.js';
import { SlotSchema } from '../lib/time.js';
import { BrandKitSchema, ProfileSchema, upsertBrand } from './brands.js';
import { setMember } from './team.js';

/**
 * onboard_brand (issue #41): one call that creates (or completes) a brand, adds the client's
 * owners and managers, issues a connect link per platform and returns a checklist with a
 * health check. Every step reuses the single-purpose service, so the same rules (admin-only
 * brand creation, safe default policy, last-owner guard, platform gates) apply.
 * Design: docs/design/agency.md
 */

const emails = z.array(z.string().trim().toLowerCase().email().max(254)).max(10);

export const OnboardInput = z.object({
  slug: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{1,62}$/)
    .describe('Short id, e.g. "acme-builders".'),
  name: z.string().min(1).max(200),
  timezone: z
    .string()
    .describe('IANA zone, e.g. "Asia/Karachi", "Europe/London", "Asia/Singapore".'),
  profile: ProfileSchema.optional(),
  brand_kit: BrandKitSchema.optional(),
  posting_slots: z.array(SlotSchema).max(50).optional(),
  platforms: z
    .array(z.string().min(1).max(40))
    .max(12)
    .default([])
    .describe(
      'Platforms to connect now, e.g. ["facebook", "linkedin_org", "gbp"]. Instagram comes with facebook.',
    ),
  owners: emails.default([]).describe('Client people who own the brand (team, approvals).'),
  managers: emails.default([]).describe('People who create and approve posts.'),
  dry_run: z.boolean().optional(),
});

interface Check {
  item: string;
  done: boolean;
  fix?: string;
}

export async function onboardBrand(
  deps: Deps,
  caller: Caller,
  input: z.infer<typeof OnboardInput>,
): Promise<Record<string, unknown>> {
  return asActor(caller.actor, async () => {
    const existing = await findBrand(deps.db, input.slug);
    const fields = {
      name: input.name,
      timezone: input.timezone,
      ...(input.profile ? { profile: input.profile } : {}),
      ...(input.brand_kit ? { brand_kit: input.brand_kit } : {}),
      ...(input.posting_slots ? { posting_slots: input.posting_slots } : {}),
    };
    if (input.dry_run) {
      return {
        dry_run: true,
        would: existing ? 'update' : 'create',
        slug: input.slug,
        team: [
          ...input.owners.map((e) => ({ email: e, role: 'owner' })),
          ...input.managers.map((e) => ({ email: e, role: 'manager' })),
        ],
        connect_links_for: input.platforms,
      };
    }
    const saved = existing
      ? await upsertBrand(deps, caller, { brand: existing.id, ...fields })
      : await upsertBrand(deps, caller, { slug: input.slug, ...fields });
    const brand = (await findBrand(deps.db, input.slug))!;

    const team: Array<Record<string, unknown>> = [];
    for (const [list, role] of [
      [input.owners, 'owner'],
      [input.managers, 'manager'],
    ] as const) {
      for (const email of list) {
        try {
          await setMember(deps, { ...caller, need: 'owner' }, { brand: brand.id, email, role });
          team.push({ email, role, ok: true });
        } catch (err) {
          if (!(err instanceof ToolError)) throw err;
          team.push({ email, role, ok: false, error: err.code, message: err.message });
        }
      }
    }

    const active = new Set(
      (
        await many<{ platform: string }>(
          deps.db,
          "SELECT DISTINCT platform FROM accounts WHERE brand_id = $1 AND status = 'active'",
          [brand.id],
        )
      ).map((r) => r.platform),
    );
    const links: Array<Record<string, unknown>> = [];
    // Instagram connects through the Facebook sign-in (Page + linked Instagram account).
    for (const p of [
      ...new Set(input.platforms.map((x) => (x === 'instagram' ? 'facebook' : x))),
    ]) {
      if (active.has(p)) {
        links.push({ platform: p, already_connected: true });
        continue;
      }
      try {
        links.push(await createConnectLink(deps, caller, brand.id, p));
      } catch (err) {
        if (!(err instanceof ToolError)) throw err;
        links.push({ platform: p, error: err.code, message: err.message, fix: err.fix });
      }
    }

    const health = (await listAccountsView(deps, caller, brand.id)) as {
      accounts: Array<{ platform: string; healthy: boolean }>;
    };
    const checklist = await checklistFor(deps, brand, input, links, team);
    return {
      created: !existing,
      brand: (saved as { brand?: unknown }).brand ?? saved,
      team,
      connect_links: links,
      accounts: health.accounts,
      checklist,
      ready: checklist.every((c) => c.done),
      next_steps: [
        'Send each connect link to the person who administers that account (one-time, 24 h).',
        'Upload the logo and any licensed music with upload_brand_asset.',
        'Run the plan_week prompt for the first week.',
      ],
    };
  });
}

async function checklistFor(
  deps: Deps,
  brand: BrandRow,
  input: z.infer<typeof OnboardInput>,
  links: Array<Record<string, unknown>>,
  team: Array<Record<string, unknown>>,
): Promise<Check[]> {
  const profile = (brand.profile ?? {}) as z.infer<typeof ProfileSchema>;
  const kit = (brand.brand_kit ?? {}) as z.infer<typeof BrandKitSchema>;
  const logo = await one<{ n: number }>(
    deps.db,
    "SELECT count(*)::int AS n FROM brand_assets WHERE brand_id = $1 AND kind = 'logo' AND retired_at IS NULL",
    [brand.id],
  );
  const owners = await one<{ n: number }>(
    deps.db,
    "SELECT count(*)::int AS n FROM brand_members WHERE brand_id = $1 AND role = 'owner'",
    [brand.id],
  );
  const connected = new Set(
    (
      await many<{ platform: string }>(
        deps.db,
        "SELECT DISTINCT platform FROM accounts WHERE brand_id = $1 AND status = 'active'",
        [brand.id],
      )
    ).map((r) => r.platform),
  );
  const checks: Check[] = [
    {
      item: 'Profile: industry, location and services',
      done: Boolean(profile.industry && profile.location && profile.services?.length),
      fix: 'onboard_brand or upsert_brand with profile.industry, location and services.',
    },
    {
      item: 'Voice and default hashtags',
      done: Boolean(kit.voice && kit.default_hashtags?.length),
      fix: 'Add brand_kit.voice and brand_kit.default_hashtags.',
    },
    {
      item: 'Posting times',
      done: Array.isArray(brand.posting_slots) && brand.posting_slots.length > 0,
      fix: 'Add posting_slots, e.g. [{"days":[1,3,5],"time":"10:00"}].',
    },
    {
      item: 'Logo uploaded',
      done: (logo?.n ?? 0) > 0,
      fix: 'upload_brand_asset kind:"logo".',
    },
    {
      item: 'At least one client owner on the team',
      done: (owners?.n ?? 0) > 0,
      fix: 'Pass owners, or set_team_member role:"owner".',
    },
    ...team
      .filter((t) => !t.ok)
      .map((t) => ({ item: `Team: ${String(t.email)}`, done: false, fix: String(t.message) })),
    ...[...new Set(input.platforms.map((p) => (p === 'instagram' ? 'facebook' : p)))].map((p) => {
      const link = links.find((l) => l.platform === p);
      return {
        item: `${p} connected`,
        done: connected.has(p),
        fix: link?.error
          ? String(link.fix ?? link.message)
          : 'Waiting for the account owner to open the connect link.',
      };
    }),
  ];
  return checks.map((c) => (c.done ? { item: c.item, done: true } : c));
}
