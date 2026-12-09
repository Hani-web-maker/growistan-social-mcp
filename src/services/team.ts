import { z } from 'zod';
import type { Caller, Deps } from '../context.js';
import { isEnvAdmin, type Role } from '../auth/people.js';
import { audit, many, one } from '../db/repo.js';
import { tx } from '../db/pool.js';
import { asActor } from '../db/scope.js';
import { ToolError } from '../lib/errors.js';
import { requireBrand } from './brands.js';

/**
 * Team access per brand (issue #40): owners add, change and remove people; managers create and
 * change content; viewers only read. Postgres RLS enforces the same rules (members_* and
 * users_* policies), so these checks give clear errors rather than being the only guard.
 * Design: docs/design/team.md
 */

const email = z
  .string()
  .trim()
  .toLowerCase()
  .email()
  .max(254)
  .describe('Google account email of the person.');

export const ListTeamInput = z.object({ brand: z.string() });

export const SetMemberInput = z.object({
  brand: z.string(),
  email,
  role: z
    .enum(['owner', 'manager', 'viewer'])
    .describe(
      'owner: everything incl. team and approvals; manager: create, schedule, reply, approve; viewer: read only.',
    ),
  dry_run: z.boolean().optional(),
});

export const RemoveMemberInput = z.object({
  brand: z.string(),
  email,
  reason: z.string().min(3).max(300).describe('Kept in the audit log.'),
});

interface MemberRow {
  user_email: string;
  role: Role;
  created_by: string;
  created_at: Date;
  disabled: boolean;
}

async function members(deps: Deps, brandId: string): Promise<MemberRow[]> {
  return many<MemberRow>(
    deps.db,
    `SELECT m.user_email, m.role, m.created_by, m.created_at, (u.disabled_at IS NOT NULL) AS disabled
       FROM brand_members m JOIN users u ON u.email = m.user_email
      WHERE m.brand_id = $1 ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'manager' THEN 1 ELSE 2 END, m.user_email`,
    [brandId],
  );
}

function view(m: MemberRow) {
  return {
    email: m.user_email,
    role: m.role,
    active: !m.disabled,
    added_by: m.created_by,
    added_at: m.created_at.toISOString(),
  };
}

export async function listTeam(deps: Deps, caller: Caller, input: z.infer<typeof ListTeamInput>) {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, input.brand);
    return {
      brand: brand.slug,
      members: (await members(deps, brand.id)).map(view),
      note: 'Growistan admins (ALLOWED_GOOGLE_EMAILS) can always manage every brand and are not listed.',
    };
  });
}

function lastOwner(list: MemberRow[], email: string): boolean {
  const owners = list.filter((m) => m.role === 'owner' && !m.disabled);
  return owners.length === 1 && owners[0]!.user_email === email;
}

export async function setMember(deps: Deps, caller: Caller, input: z.infer<typeof SetMemberInput>) {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, input.brand);
    if (isEnvAdmin(deps, input.email))
      throw new ToolError(
        'is_admin',
        `${input.email} is a Growistan admin and already manages every brand.`,
        'Nothing to do.',
      );
    const list = await members(deps, brand.id);
    const before = list.find((m) => m.user_email === input.email);
    if (before && before.role === 'owner' && input.role !== 'owner' && lastOwner(list, input.email))
      throw new ToolError(
        'last_owner',
        `${input.email} is the only owner of ${brand.slug}.`,
        'Make someone else owner first.',
      );
    if (input.dry_run)
      return {
        dry_run: true,
        brand: brand.slug,
        email: input.email,
        role: input.role,
        before: before?.role ?? null,
      };
    await tx(deps.db, async (c) => {
      // Owners may create non-admin people; an existing row (maybe in another brand, so not
      // visible to this owner) is reused. ON CONFLICT would need SELECT rights on that row, so
      // a plain INSERT inside a savepoint ignores the duplicate instead.
      await c.query('SAVEPOINT add_user');
      try {
        await c.query('INSERT INTO users (email, created_by) VALUES ($1, $2)', [
          input.email,
          caller.actor.email || caller.actor.id,
        ]);
      } catch (err) {
        if ((err as { code?: string }).code !== '23505') throw err;
        await c.query('ROLLBACK TO SAVEPOINT add_user');
      }
      if (before)
        await c.query(
          'UPDATE brand_members SET role = $3 WHERE brand_id = $1 AND user_email = $2',
          [brand.id, input.email, input.role],
        );
      else
        await c.query(
          'INSERT INTO brand_members (brand_id, user_email, role, created_by) VALUES ($1, $2, $3, $4)',
          [brand.id, input.email, input.role, caller.actor.email || caller.actor.id],
        );
      await audit(c, {
        brandId: brand.id,
        actor: caller.actor,
        action: before ? 'team.role_changed' : 'team.member_added',
        target: input.email,
        result: 'ok',
        before: before ? { role: before.role } : undefined,
        after: { role: input.role },
      });
    });
    const disabled = await one<{ disabled: boolean }>(
      deps.db,
      'SELECT (disabled_at IS NOT NULL) AS disabled FROM users WHERE email = $1',
      [input.email],
    );
    return {
      brand: brand.slug,
      email: input.email,
      role: input.role,
      before: before?.role ?? null,
      message: disabled?.disabled
        ? 'Saved, but this account is disabled by an admin; it cannot sign in until re-enabled.'
        : `Saved. ${input.email} can now sign in with Google (approval pages, and Claude via the Growistan connector) and works on ${brand.slug} as ${input.role}.`,
    };
  });
}

export async function removeMember(
  deps: Deps,
  caller: Caller,
  input: z.infer<typeof RemoveMemberInput>,
) {
  return asActor(caller.actor, async () => {
    const brand = await requireBrand(deps, caller, input.brand);
    const list = await members(deps, brand.id);
    const before = list.find((m) => m.user_email === input.email);
    if (!before)
      throw new ToolError(
        'member_not_found',
        `${input.email} is not on the ${brand.slug} team.`,
        'Call list_team to see who is.',
      );
    if (before.role === 'owner' && lastOwner(list, input.email))
      throw new ToolError(
        'last_owner',
        `${input.email} is the only owner of ${brand.slug}.`,
        'Make someone else owner first.',
      );
    await tx(deps.db, async (c) => {
      await c.query('DELETE FROM brand_members WHERE brand_id = $1 AND user_email = $2', [
        brand.id,
        input.email,
      ]);
      await audit(c, {
        brandId: brand.id,
        actor: caller.actor,
        action: 'team.member_removed',
        target: input.email,
        result: 'ok',
        before: { role: before.role },
        detail: { reason: input.reason },
      });
    });
    return {
      brand: brand.slug,
      removed: input.email,
      message:
        'Removed. Their next request to this brand is refused; if they belong to no other brand they can no longer sign in.',
    };
  });
}
