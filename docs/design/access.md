# Platform API access and going live (#46, Meta: #1)

Every platform needs some kind of approval before a business app may use its API for
client accounts: Meta App Review, the TikTok and YouTube audits, Google Business Profile
access, LinkedIn Community Management tiers, Pinterest Standard access. These take days to
weeks and are filed by the owner (docs/ACTIONS-FOR-HANZALA.md §1). The code must not wait for
them, and the switch must not need a deploy of new code.

## Decision

`src/rules/access.ts` holds one gate per platform. A gate reads one `.env` value and gives
the platform an access level:

| Level                   | Meaning                                                                                                                             | Connect / post                                                        |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `awaiting_api_approval` | Not approved: no live call at all                                                                                                   | refused with `awaiting_api_approval` + issue link; drafts still saved |
| `development`           | The platform's limits for unreviewed apps apply (Meta: app-role users only; TikTok/YouTube: private; Pinterest Trial: private pins) | allowed; `access_notice` says what the limit is                       |
| `live`                  | Approved                                                                                                                            | allowed                                                               |
| `disabled`              | Switched off on purpose (X unless `X_ENABLED=true`) or unknown                                                                      | refused with `platform_disabled`                                      |

The gate is checked in three places, so nothing reaches a platform that is not open:
`get_connect_link`, target resolution in `create_post`/`update_post` (not for drafts), and
the publisher just before the adapter runs (a post queued before an approval was withdrawn
fails with `awaiting_api_approval` and the `go_live` setting in its fix).
`get_platform_rules` reports the level for each platform.

Adapters are complete and contract-tested with recorded fixtures at every level; the gate
only decides whether the live API may be called.

## Current gates

| Platform              | Setting           | Default       | Issue |
| --------------------- | ----------------- | ------------- | ----- |
| facebook, instagram   | `META_APP_REVIEW` | `development` | #1    |
| linkedin (members)    | none (self-serve) | live          | –     |
| google_drive (import) | none              | live          | –     |

The Meta default is `development` because the Growistan Meta app exists and is in
Development mode: the owner's own Pages work, client Pages do not until App Review. The
platforms added in Milestone C add their rows here and in `GATES`.

## Proof that going live is config-only

`test/integration/go-live.test.ts` loops over every gate that has a setting and, changing
only the environment passed to `loadConfig`, checks: `pending` refuses the connect link and
the post (with the issue link), lets a draft through and fails an already queued post;
`development` connects with the notice; `approved` connects with none. Adding a gate adds
it to the loop.
