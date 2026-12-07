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
