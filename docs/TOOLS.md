# Tools

Every tool returns JSON text. Errors come back as `isError` results:
`{"error": "<code>", "message": "...", "fix": "...", "details": {...}}`. State-changing tools
accept `idempotency_key` (same key + same input → same result, never a second action).
Times are shown as `YYYY-MM-DD HH:mm Zone (UTC±hh:mm)` next to ISO UTC.

## Brands

| Tool                                                                                           | Purpose                                                                                                                          |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `list_brands`                                                                                  | Brands with slug, timezone, autonomy, paused.                                                                                    |
| `get_brand {brand}`                                                                            | Profile, brand kit (voice, do/don't words, default hashtags, CTA, colours), posting slots, policy. Read before writing captions. |
| `upsert_brand {brand? , slug, name, timezone, profile?, brand_kit?, posting_slots?, dry_run?}` | Create (slug + timezone required) or update. New brands start `approve_first`.                                                   |

## Accounts

| `list_accounts {brand}`              | Connected accounts with status and warnings (expiry, needs_reconnect). Never returns tokens.                                             |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `get_connect_link {brand, platform}` | 24 h single-use link for the account owner: `facebook` (also connects linked Instagram), `instagram` (same), `linkedin`, `google_drive`. |

## Media

| `import_media {brand, source, tags?, alt_text?}`            | `source`: `{type:"drive_folder", path:"Social/Photos", pick:"latest", limit:1}`, `{type:"drive_file", file_id}`, `{type:"url", url}` (https, public only), `{type:"base64", data}`. Dedupes by content. |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_media {brand, tag?, kind?, unused?, cursor?, limit?}` | Library, newest first.                                                                                                                                                                                  |
| `prepare_media {brand, media_id, platforms, format?}`       | Builds platform renditions now (otherwise done at publish time); returns public URLs and what was changed. Videos convert in the background: `status: processing` first, then `ready` (+ `cover_url`).  |

## Platforms

| Tool                              | What it does                                                                                                                                                                                                                                                                 |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_platform_rules {platforms?}` | Caption, hashtag, image, carousel and video limits per platform, plus API access: `live`, `development` (works within the platform's limits for unreviewed apps, explained in `access_notice`), `awaiting_api_approval` (drafts only; `issue_url`, `go_live`) or `disabled`. |

A platform waiting for its API approval returns
`{"error": "awaiting_api_approval", "details": {"platform", "issue"}}` from `get_connect_link`
and from `create_post`/`update_post` for anything but a draft; a post already queued fails
with the same code. See [design/access.md](design/access.md).

## Posts

| `validate_post {...same as create_post}`                                                                                             | Dry check: per-platform issues (`error` / `auto_fix` / `warning`) with fixes and the policy outcome. Saves nothing.                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create_post {brand, caption, media_ids, targets, per_platform?, link?, first_comment?, alt_text?, when, idempotency_key, dry_run?}` | `targets`: platform names or account ids. `when`: `{type:"now"}`, `{type:"at", local:"2026-12-08T10:00", timezone?}`, `{type:"next_slot"}`, `{type:"draft"}`. Result: `scheduled`, `pending_approval` (+ `approval_url`), `draft`, or an error with fixes. |
| `update_post {post_id, ...fields}`                                                                                                   | Edit before publishing; re-validated and re-checked against policy.                                                                                                                                                                                        |
| `cancel_post {post_id, reason?}`                                                                                                     | Cancels targets not yet published.                                                                                                                                                                                                                         |
| `retry_post {target_id, confirm_not_published?}`                                                                                     | Retry a failed/missed target now; `needs_review` targets need `confirm_not_published: true` after a human checked the platform.                                                                                                                            |
| `list_posts {brand?, status?, from?, to?, cursor?, limit?}`                                                                          | Posts with per-platform status.                                                                                                                                                                                                                            |
| `delete_published_post {brand, post_id, platforms?, confirm, reason?, dry_run?}`                                                     | Removes a live post. Needs policy `can_delete` (off by default; turning it on needs a human) and `confirm` exactly `"DELETE <post_id>"`. Platforms that cannot delete return `not_supported_by_platform` + `doc_url`. Idempotent.                          |
| `get_metrics {post_id, live?}`                                                                                                       | Readings at 1 h, 24 h and 7 d after publishing (views, reach, reactions, comments, shares, saves, clicks + raw platform metrics); `live` also reads now. LinkedIn profiles: `not_supported_by_platform`.                                                   |
| `get_post {post_id}`                                                                                                                 | Status per platform, live URLs, errors with fixes, warnings.                                                                                                                                                                                               |

## Control

| `get_policy {brand}`                                         | Current policy.                                                               |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `set_policy {brand, policy, dry_run?}`                       | Tightening applies now; loosening returns an `approval_url` for a human.      |
| `pause_brand {brand, reason}` / `resume_brand {brand}`       | Hold/release all publishing for a brand (Claude cannot resume a human pause). |
| `engage_kill_switch {reason}`                                | Stops all publishing everywhere. Only a human on the server can turn it off.  |
| `get_activity_log {brand?, since?, until?, cursor?, limit?}` | Audit trail with a summary.                                                   |

## Resources and prompts

- `rules://platforms`: limits per platform with source URLs and `verified` flags.
- `brand://{slug}/kit`: brand kit for caption writing.
- Prompts: `daily_posting_run {brand}`, `plan_week {brand, week_start}`.
