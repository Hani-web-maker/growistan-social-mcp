# Manager: calendar, analytics, approval email, engagement (Milestone D)

Issues #35–#39. Pure logic sits in `src/analytics/*`, `src/engagement/classify.ts` and
`src/policy/engine.ts` (unit-tested without I/O); services in `src/services/{analytics,calendar,engagement,approvals}.ts`
do the database and platform work under RLS.

## Content calendar (#39)

- **Categories.** `posts.category` (`^[a-z][a-z0-9_]{0,39}$`, optional). The brand's target
  mix is `profile.content_mix` (category → weight 1–100, ≤ 20 entries); without one the
  default categories (`templates://studio`) are weighted evenly.
- **`suggest_slots`** (`analytics/calendar.ts`, pure). Inputs: platforms (default: connected
  ones), existing planned/published targets, caps (`max_posts_per_day` per platform,
  `min_minutes_between_posts`), the brand's posting slots and best hours. It walks brand-local
  days from `from`, places at most one slot per day on the first pass and fills more on later
  passes, skips local times that do not exist on a daylight-saving change, keeps a 10-minute
  lead from now, and never puts two slots closer than the spacing on any platform. Each slot
  carries the category most under its target. `full_days` lists days with no room.
- **`content_mix_report`**: counts posts in the last `days` plus the next 14, per category
  and platform, against the target; says which categories to post next.
- **Duplicates.** Captions: normalised text similarity (existing). Media: the same stored
  file (sha256), or a **perceptual hash** (dHash: greyscale, 9×8, adjacent-pixel comparison →
  64 bits). Hamming distance ≤ 10 counts as "a photo that looks the same". Images with almost no
  detail (popcount < 5 or > 59, e.g. flat colour) are not compared, because every flat image
  hashes alike. Hashes are stored on `media.phash` and copied to `post_targets.media_phashes`
  so the policy check needs no join; a worker job backfills hashes for older media and
  records undecodable files instead of retrying forever.

## Analytics (#36)

- Each published target has readings at 1 h, 24 h and 7 d (`metrics_snapshots`). Analytics
  uses the most settled reading per target: 7d > lifetime > 24h > 1h.
- **Engagement** = reactions + comments + shares + saves + clicks; **rate** = engagement / reach
  (or views when reach is missing). Missing numbers stay missing; they are never treated as 0.
- **`best_times`**: per platform, groups the brand's own posts by brand-local hour and ranks by
  mean engagement rate. Confidence from sample size: high ≥ 40 posts over ≥ 5 distinct hours,
  medium ≥ 15/3, low ≥ 5/2, else `none` with the fallback (posting slots, then general
  defaults) and the reason. Advice from someone else's audience is never presented as the
  brand's own.
- **`weekly_report_data`**: Monday–Sunday in the brand's time zone, totals with absolute and
  percent change against the previous week (`null` when the previous value is 0 or missing),
  per-platform breakdown, top 3, failures, content mix.
- **Backfill**: `worker_metrics_backfill_due` finds posts published 30–365 days ago without a
  settled 7d reading (e.g. connected after publishing, or the server was down) and stores one
  `lifetime` reading; errors are retried daily at most 3 times. A unique index keeps one
  lifetime row per target.

## Approval links by email (#37)

- Transactional outbox: creating an approval and its email intent happen in one transaction
  (`approvals.notified_at IS NULL`). The worker (`sendApprovalEmails`) picks due rows through
  `worker_approvals_to_notify`, sends to the brand's active owners and managers (admins when a
  brand has none) and marks them sent. Failures retry after 10 min × attempts, at most 5; the
  error is kept on the row. Times come from the app clock (`notify_next_at`), not the DB clock.
- The link itself is the existing signed, single-use, expiring approval URL. The email holds
  nothing else that grants access: opening it needs Google sign-in of an allow-listed human
  and a CSRF-bound POST.
- The page shows a preview per platform and, for post approvals, an editable caption per
  target. Edits are re-validated (platform rules, banned words, required disclaimers); a
  failure returns 422 with the problems and changes nothing. Accepted edits update the target
  and `posts.overrides.per_platform`, and are audited (`approval.caption_edited`).
- Mobile: one column under 600 px, full-width buttons and textareas.
- Body parsers are scoped to their own routes (`/approve` 400 kB, others 20 kB); a too-large
  body is a 413 `request_too_large` error, not a 500.

## Engagement (#35, #38)

### Sync

Every 15 minutes per account (`worker_engagement_due`), and on `refresh:true`, the worker reads
comments on the account's posts from the last 30 days (at most 25 posts) and reviews where
the platform has them, upserting `inbox_items` (unique on account, kind, remote id). A comment
the account itself answered (in the app or through us) becomes `replied`. Sync errors are kept on
`accounts.engagement_error` and retried at the next interval.

| Platform                               | Comments                                                                   | Reply                                 | Hide                    | Reviews                    |
| -------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------- | ----------------------- | -------------------------- |
| Facebook Page                          | `/{post}/comments`                                                         | `POST /{comment}/comments`            | `is_hidden`             | no API (ratings read-only) |
| Instagram                              | `/{media}/comments` + replies                                              | `POST /{comment}/replies`             | `hide`                  | —                          |
| Threads                                | `/{media}/conversation`                                                    | `/me/threads` `reply_to_id` → publish | `/{reply}/manage_reply` | —                          |
| YouTube                                | `commentThreads`                                                           | `comments.insert`                     | `setModerationStatus`   | —                          |
| LinkedIn company page                  | `socialActions/{urn}/comments`                                             | as the organization                   | no API                  | —                          |
| Business Profile                       | —                                                                          | `PUT …/reviews/{id}/reply`            | —                       | v4 `reviews.list`          |
| LinkedIn profile, TikTok, Pinterest, X | not available to this app: `not_covered` with the reason and a source link |                                       |                         |                            |

Sources are cited next to each client in `src/engagement/clients.ts`.

### Classification

`classify(text, rating?)` runs in a fixed order and errs towards a human: legal > sensitive >
star rating (1–2 negative; 3 neutral unless the text is negative; 4–5 classified by their text) > spam > negative
(including negated praise such as "not good") > question > positive > neutral. Word lists cover
English and Roman Urdu; terms ending in `*` are stems. `needs_reply` is true for questions,
negative, legal and sensitive items, and every unanswered review.

### Who may answer

`replyDecision(policy, item, text)` in the policy engine, checked in this order:

1. Banned words in the reply, or a spam item → **block**.
2. Legal, sensitive or negative item (1–2 star reviews are negative) → **draft**, always.
3. Autonomy other than `full_auto` → draft.
4. `can_reply_comments` / `can_reply_reviews`: `off` (default) → draft; `positive_only` →
   send only when positive; `all` → send.

A draft creates a `reply` approval (emailed). Approving queues it; rejecting reopens the item.

### Sending exactly once

Status machine: `open → replied`, or `open → reply_pending_approval → reply_queued →
reply_sending → replied | reply_failed`, plus `hidden` and `dismissed`. Before any platform
call the sender claims the row with one atomic `UPDATE … SET status = 'reply_sending' WHERE
status = <expected>`; only one worker or tool call can win. Retryable errors go back to
`reply_queued` after 10 min × attempts (at most 5); permanent ones become `reply_failed`. A
claim older than 5 minutes (a crash mid-send) becomes `reply_failed` with "check the platform
before replying again"; it is never resent blindly, because the platform may already have it.

## Prompts and resources

Prompts `daily_posting_run`, `plan_week`, `reply_to_new_comments`, `weekly_client_report`,
`onboard_brand` only orchestrate tools; every rule is enforced by the server, never by the prompt.
Resources `brand://{slug}/kit`, `brand://{slug}/calendar`, `templates://studio`,
`rules://platforms` read under the caller's RLS scope.
