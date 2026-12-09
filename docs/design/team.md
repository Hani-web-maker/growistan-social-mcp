# Team access (issue #40)

## Roles

| Role                | Who                                        | Can                                                                                                        |
| ------------------- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Agency admin        | `ALLOWED_GOOGLE_EMAILS` (`users.is_admin`) | Everything on every brand; create brands; global kill switch                                               |
| `owner` (per brand) | `brand_members.role`                       | Everything on the brand, including the team (`set_team_member`, `remove_team_member`) and policy approvals |
| `manager`           | `brand_members.role`                       | Create, change, schedule and cancel posts; media and studio; replies; pause; approve posts and replies     |
| `viewer`            | `brand_members.role`                       | Read only: posts, metrics, reports, inbox, team, activity log                                              |

A brand always keeps at least one owner (`last_owner`). Admins cannot be added as members
(`is_admin`): they already see everything.

## Who may sign in

`personAllowed(email)` (`src/auth/people.ts`): an admin, or a `users` row that is not disabled
and has at least one membership. It is checked on Google sign-in (approval pages), when an
authorization code is exchanged, on every refresh and on **every access token use**, so
removing someone's last membership or disabling them locks them out on their next request.

## Enforcement, in two layers

1. **Postgres RLS** (the real guard, `rls.md`). Every query of a tool call runs as the person
   behind the connection (`app.user` = their email): `app_visible_brands()` gives reads,
   `app_writable_brands()` drops viewer brands, `app_owned_brands()` limits team changes.
   Members' and users' tables have their own policies: an owner can add non-admin people to
   their own brands only.
2. **Clear errors before a query fails.** Each tool declares the role it needs (read-only
   tools: viewer; other tools: manager; team tools: owner). `requireBrand` (and, for tools
   that name a post or a target, a check before the locking read) returns `forbidden` with the
   role you have and the role you need. The global kill switch and brand creation are admin
   only.

The caller is rebuilt from the database on every `/mcp` request (`callerFor`), so a role change
applies at once.

## Approval pages

The person signed in on an approval page must be an owner or manager of the approval's brand
(an owner for a policy change). Viewers and other brands' members get a 403 page that says who
to ask. Emails go only to owners and managers (`worker_approvals_to_notify`).

## Audit

Every audit row records the client and the person (`claude-client-1 (owner@client.com)`),
including team changes: `team.member_added`, `team.role_changed` (with before and after),
`team.member_removed` (with the reason).

## Tests

`test/integration/team.test.ts`: sign-in rules, brand visibility, owner/manager/viewer matrix,
a sweep that every write tool fails for a viewer without an `ok` audit row, approval page roles,
last-owner guard, removal and disabling taking effect at once. `rls.test.ts` covers the
database policies directly.
