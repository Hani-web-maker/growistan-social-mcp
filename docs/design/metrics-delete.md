# Metrics, deleting posts, token-expiry warnings

Issues #16, #17, #23. Code: `src/services/metrics.ts`, `src/services/delete.ts`,
`src/adapters/meta/insights.ts`, `src/worker/maintenance.ts`,
`src/db/migrations/004_metrics_delete.sql`.

## Adapter capabilities

Every adapter declares `capabilities: { delete, metrics }`, each `{ supported: true }` or
`{ supported: false, reason, docUrl }`. Tools never call an unsupported operation; they return
the typed result `not_supported_by_platform` with the reason and the documentation link.

| Platform  | Delete                                         | Metrics                                                                                                  |
| --------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Facebook  | `DELETE /{post-id}` / `/{video-id}`            | post insights + counts; `video_insights` for videos/Reels                                                |
| Instagram | `DELETE /{ig-media-id}` (announced 2025-12-03) | media insights (`views`, `reach`, `likes`, ...)                                                          |
| LinkedIn  | `DELETE /rest/posts/{urn}` (404 = gone)        | not supported for member posts (needs `r_member_postAnalytics`, not granted to "Share on LinkedIn" apps) |

Sources:
https://developers.facebook.com/docs/pages-api/posts,
https://developers.facebook.com/docs/graph-api/reference/insights,
https://developers.facebook.com/docs/instagram-platform/reference/instagram-media/insights,
https://developers.facebook.com/blog/post/2025/12/03/instragram-api-updates/,
https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api,
https://learn.microsoft.com/en-us/linkedin/marketing/community-management/members/post-statistics.
Metric names changed in 2025 (Facebook `post_impressions*` → `post_media_view` /
`post_total_media_view_unique`; Instagram impressions/plays → `views`); details carry
`VERIFY` markers.

## Metrics windows (#16)

Each published target is read **1 hour, 24 hours and 7 days** after `published_at`; one row per
(target, window) in `metrics_snapshots` (unique index). The worker asks
`worker_metrics_due(now, limit)` (SECURITY DEFINER, `gsm_worker` only) on every loop and reads
each due window inside the brand's RLS scope.

- `ok`: normalised fields (`views, reach, reactions, comments, shares, saves, clicks`) where the
  platform has an equivalent, plus `raw` with the platform's own names.
- `error`: retried after 30 minutes, at most 3 attempts in total; then left as an error.
- `not_supported`: recorded once with the reason; never asked again.
- A late worker still reads every window; the row keeps `due_at`, and `get_metrics` shows
  `late_by_minutes` when a reading was more than an hour late. Posts older than 30 days are
  not read again.

`get_metrics {post_id, live?}` returns the stored windows per platform; `live: true` also
reads the current values (not stored).

## Deleting published posts (#17)

`delete_published_post` passes three gates, in order:

1. **Policy**: the brand's `can_delete` must be on. It is off by default, and turning it on is
   a loosening, so a Claude request returns an approval link for a human.
2. **Confirmation**: `confirm` must be exactly `DELETE <post_id>`. Claude is told to ask the
   user first; `dry_run` shows what would be deleted and the exact string.
3. **Platform**: unsupported platforms return `not_supported_by_platform` + `doc_url`.

Deleted targets move to status `deleted` (`deleted_at` set); a post whose live targets are all
deleted becomes `deleted`, one with some still live `partially_published`. Every attempt is
in the audit log with the reason. Deletion is idempotent: a post already gone on the platform
counts as deleted, and the tool takes an `idempotency_key` like every write tool.

## Token-expiry warnings (#23)

The daily account check sends **one alert per token, 7 days before it expires**, for tokens we
cannot refresh ourselves (LinkedIn member tokens, ~60 days; refreshable Google tokens are
skipped). `accounts.expiry_warned_at` records it; a reconnect stores a new expiry, which re-arms
the warning. `list_accounts` already shows `token_expires_in_days` and a warning, and an
expired token marks the account `needs_reconnect`.
