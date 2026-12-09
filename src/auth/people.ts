import type { Caller, Deps } from '../context.js';
import type { Actor } from '../domain.js';
import { one } from '../db/repo.js';
import { principalOf, withScope } from '../db/scope.js';
import { ToolError } from '../lib/errors.js';

/**
 * Who may use the server (issue #40).
 *
 * - Agency admins: ALLOWED_GOOGLE_EMAILS (synced to users.is_admin at migrate time). They see
 *   and manage every brand.
 * - Team members: a users row that is not disabled and has at least one brand_members role
 *   (owner, manager or viewer). They see only their brands.
 *
 * The roles themselves are enforced by Postgres RLS (app_visible/writable/owned_brands); the
 * checks here only give clear errors before a query would fail. Design: docs/design/team.md
 */
export type Role = 'viewer' | 'manager' | 'owner';
export const ROLE_RANK: Record<Role, number> = { viewer: 1, manager: 2, owner: 3 };

export function isEnvAdmin(deps: Pick<Deps, 'cfg'>, email: string): boolean {
  const e = email.trim().toLowerCase();
  return deps.cfg.ALLOWED_GOOGLE_EMAILS.some((a) => a.trim().toLowerCase() === e);
}

/** True if this Google account may sign in (admin, or an active member of some brand). */
export async function personAllowed(
  deps: Pick<Deps, 'cfg' | 'db'>,
  email: string,
): Promise<boolean> {
  const e = email.trim().toLowerCase();
  if (!e) return false;
  if (isEnvAdmin(deps, e)) return true;
  // As that person: RLS lets a user read their own row and their own memberships.
  return withScope({ user: e }, async () => {
    const row = await one<{ ok: boolean }>(
      deps.db,
      `SELECT EXISTS (SELECT 1 FROM users u JOIN brand_members m ON m.user_email = u.email
                       WHERE u.email = $1 AND u.disabled_at IS NULL) AS ok`,
      [e],
    );
    return row?.ok === true;
  });
}

/** The current scope's role on a brand (admins count as owner), or null when it cannot see it. */
export async function roleOn(deps: Pick<Deps, 'db'>, brandId: string): Promise<Role | null> {
  const row = await one<{ role: Role | null }>(
    deps.db,
    `SELECT CASE WHEN $1::uuid = ANY (app_owned_brands()) THEN 'owner'
                 WHEN $1::uuid = ANY (app_writable_brands()) THEN 'manager'
                 WHEN $1::uuid = ANY (app_visible_brands()) THEN 'viewer' END AS role`,
    [brandId],
  );
  return row?.role ?? null;
}

/** Whether the current scope is an agency admin. */
export async function isAdmin(deps: Pick<Deps, 'db'>): Promise<boolean> {
  const row = await one<{ ok: boolean }>(deps.db, 'SELECT app_is_admin() AS ok');
  return row?.ok === true;
}

/**
 * Build the caller for one MCP request from the person behind the token. Read fresh on every
 * request, so removing someone from a brand takes effect on their next call.
 */
export async function callerFor(deps: Pick<Deps, 'db'>, actor: Actor): Promise<Caller> {
  const user = principalOf(actor);
  const row = await withScope({ user }, () =>
    one<{ admin: boolean; brands: string[] }>(
      deps.db,
      'SELECT app_is_admin() AS admin, app_visible_brands()::text[] AS brands',
    ),
  );
  return { actor, brandAccess: row?.admin ? 'all' : (row?.brands ?? []) };
}

/** The role a tool needs, and a clear error when the caller lacks it on this brand. */
export async function requireRole(
  deps: Pick<Deps, 'db'>,
  brandId: string,
  need: Role,
): Promise<Role> {
  const have = await roleOn(deps, brandId);
  if (have && ROLE_RANK[have] >= ROLE_RANK[need]) return have;
  throw new ToolError(
    'forbidden',
    have
      ? `This needs the ${need} role on the brand; you are a ${have}.`
      : 'You cannot access this brand.',
    need === 'owner'
      ? 'Ask a brand owner or a Growistan admin to do it, or to make you an owner.'
      : 'Ask a brand owner or a Growistan admin to make the change, or to give you the manager role.',
  );
}
