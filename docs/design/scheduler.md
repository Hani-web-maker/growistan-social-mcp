# Scheduler and exactly-once publishing

Code: `src/worker/publisher.ts`, `src/worker/run.ts`. Tests: `test/integration/posts.test.ts`,
`demo-path.test.ts`.

1. **Claim**: `SELECT … FOR UPDATE SKIP LOCKED` due targets (`scheduled|retry_wait`,
   `next_attempt_at <= now`, brand not paused, kill switch off), set `publishing`,
   `lease_owner = worker id`, `lease_expires_at = now + 10 min`.
2. **Publish**: adapters save a **checkpoint before every irreversible call**
   (`publish_call_at`, `container_id`, uploaded photo ids…) and the remote id right after.
   Every write back is fenced on `lease_owner`, so a worker that lost its lease can't overwrite.
3. **Crash recovery**: expired leases are re-claimed; the adapter's `reconcile` uses the
   checkpoint: remote id known → published; publish call never sent → safe to retry; sent but
   unknown → search the platform (FB feed, IG recent media) → found/not found; if the platform
   cannot tell (LinkedIn), the target goes to **`needs_review`** and `retry_post` requires
   `confirm_not_published: true`.
4. **Errors** (`AdapterError.kind`): `retryable` → retry after 2, 10, 30 min, then `failed`;
   `rate_limited`/`defer` → wait, attempt not consumed; `auth`/`permission` → `failed`,
   account `needs_reconnect`, alert, no retry; `invalid` → `failed` with the fix.
5. **Missed**: more than 6 h late (server down) → `missed`, never published late silently;
   `retry_post` publishes now.
6. **Wake-up**: `create_post`/approvals `NOTIFY gsm_due`; the worker LISTENs and also polls
   every 5 s. Timezones are resolved at create time with luxon (DST gaps rejected with a fix,
   ambiguous times take the first occurrence and warn).

## A publish call sent but never answered (review fix, Milestone A)

The checkpoint marker `publish_call_at` is saved just before the irreversible call. If the
call then fails with a temporary error (5xx, timeout, lost response), the platform may
already have created the post. Before any later attempt sends again (an automatic retry or
a `retry_post` on a failed target) the publisher asks the adapter's `reconcile`:
`published` finishes the target with the existing post, `not_published` clears the marker
and sends once more, `unknown` sets `needs_review`. Facebook videos are exempt: their finish
call is safe to resend (`finishOnce`).

The 6-hour lateness rule is skipped only once the irreversible step has started
(`committed()`: marker, finished upload, or a post id). A partly uploaded post that waited
through a pause is still marked missed rather than published days late.
