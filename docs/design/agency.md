# Agency features: onboarding, monthly reports, operations (issues #41–#44)

Team roles, the fourth part of the agency milestone, have their own note: [team.md](team.md).

## Onboarding (`onboard_brand`, #41)

One tool call and one prompt turn "we have a new client" into a working brand. The code is in
`src/services/onboard.ts`.

**What one call does, in order:**

1. Create or update the brand with its profile, brand kit and posting slots. Creating a brand is
   for agency admins only. A new brand starts with the safe `approve_first` policy; onboarding
   never loosens the policy.
2. Add each client owner and manager with `setMember`, which carries the same checks as
   `set_team_member` (`is_admin`, `last_owner`). A failure for one person is reported in `team`
   and does not stop the rest.
3. Make one connect link per platform.
   - `instagram` is folded into `facebook`, because one Meta sign-in connects the Page and its
     Instagram account.
   - Platforms that already have an active account are skipped.
   - A platform still awaiting API approval returns the typed error in place of a link
     (`awaiting_api_approval` with its issue).
4. Return `checklist`, `accounts` (health) and `ready`. The checklist covers profile, voice,
   posting times, logo, at least one client owner, and each platform connected.

**Calling it again** is the expected way to finish onboarding:

- the brand is updated, not duplicated;
- connected platforms are skipped;
- people already on the team keep their role (`setMember` is idempotent).

**`dry_run`** returns what would be created and changes nothing.

## Monthly client report (`monthly_report_data`, `make_monthly_report`, #42)

### The data

- **Shared with the weekly report.** `periodReportOf` (`src/services/analytics.ts`) serves both
  the weekly and the monthly report: one implementation of totals, change on the previous
  period, top posts, posts that did not publish, and content mix.
- **The month** is a calendar month in the brand's own time zone. A post at 00:30 Karachi time
  on the 1st belongs to that month, not the previous one.
- **Next month's plan**: targets already `scheduled`, `pending_approval` or `retry_wait` in
  that month, the categories the content-mix report says to post next, and best times.
- **No invented numbers.** Missing numbers are said plainly in `metrics_note`, `audience_note`
  and `partial_note`; the PDF prints those notes.

### The PDF

- `src/reports/monthly-html.ts` builds four A4 pages: cover, KPIs, top posts with thumbnails,
  platform breakdown, and next month.
- **Rendering.** `renderPdf` uses the same isolated Chromium as the studio graphics. JavaScript
  is off, the context is offline, every network request is aborted, and the page has a
  `default-src 'none'` CSP.
- **Images.** Thumbnails and the logo are re-encoded by sharp and inlined as `data:` URLs, so
  the page loads nothing.
- **Text and colour.** Every text value is HTML-escaped, and the brand colour must be a hex colour
  (`#rgb` or `#rrggbb`, `safeColor`); an image source must be a base64 `data:image/…` URL
  (`safeImg`).

### Storage and the link

- **Storage.** PDFs are stored in the **private** bucket at
  `reports/<brand_id>/<YYYY-MM>-<random>.pdf`, never at a public URL.
- **The link.** It is `/reports/<token>`, where token =
  `base64url({k: key, e: expires}).HMAC-SHA256(SESSION_SECRET, "report:" + body)`. It is valid
  for 30 days and opens without sign-in, because clients forward it to people who have no
  account.

**What protects the link:**

| Risk                 | Control                                                                                                                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Forged token         | The HMAC covers both the key and the expiry, and is compared in constant time. The key must match `reports/<brand uuid>/<name>.pdf`. A wrong or altered token gets 404; an expired one gets 410. |
| Guessed key          | The key is only reachable through the HMAC token, and the key name itself carries 16 random characters.                                                                                          |
| Caching and indexing | Responses carry `Cache-Control: private, no-store`, `X-Robots-Tag: noindex, nofollow`, `Referrer-Policy: no-referrer` and `Content-Disposition: inline`.                                         |
| Leaked link          | It expires on its own after 30 days. Rotating `SESSION_SECRET` voids every link at once (RUNBOOK).                                                                                               |
| Who can make reports | Managers and owners only (`make_monthly_report` needs `manager`). Viewers can read `monthly_report_data`.                                                                                        |

Every PDF made is audited as `report.monthly`, with the month and its size.

## Operations (#43)

### `ops_snapshot(now)`

`ops_snapshot(now)` (migration 009) is a SECURITY DEFINER function that returns **counts only**
across all brands. No names, captions or ids leave it.

- **What it counts:** brands (and how many are paused), targets per status, overdue targets
  (due more than 5 minutes ago), published and failed in the last 24 h, accounts per status,
  tokens expiring within 7 days, approvals pending and approval emails failing, inbox items
  needing a reply, failed replies, comment sync errors, and studio jobs per status.
- **State it reports:** the worker heartbeat, the kill switch and the applied migrations.
- **Who may call it:** `gsm_app` and `gsm_worker` may execute it. Neither role can read other
  brands' rows directly.

### Endpoints

| Endpoint   | Auth                                                                                                                               | What                                                                                                                                                                                                                                                            |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/health`  | none                                                                                                                               | Liveness: database, storage, Redis.                                                                                                                                                                                                                             |
| `/ready`   | none                                                                                                                               | Ready to serve: database, storage, Redis, **and every migration this build ships is applied**. Also reports `worker_heartbeat_age_s`, which is informational: the app can serve while the worker restarts. Returns 503 with the failing check.                  |
| `/metrics` | `Authorization: Bearer METRICS_TOKEN`. The token is compared as SHA-256 digests in constant time. 404 when no token is configured. | Prometheus text: the snapshot gauges (`gsm_post_targets{status}`, `gsm_post_targets_overdue`, `gsm_tokens_expiring_7d`, `gsm_worker_heartbeat_age_seconds`, `gsm_kill_switch`…), HTTP counters and durations by **route group**, and process memory and uptime. |

**Why route groups.** HTTP counters use a fixed label set: `mcp`, `oauth`, `approve`,
`connect`, `reports`, `health`, `legal`, `auth` and `other`. A token in a URL path can never become a label
value, and scanners cannot blow up label cardinality.

### Worker duties

**Heartbeat.** The worker writes `settings.worker_heartbeat` at the end of every loop.

**Daily ops email.**

- **When.** Once a day after `OPS_EMAIL_HOUR`, in `OPS_TIMEZONE`.
- **To whom.** `ALERT_EMAIL_TO`.
- **What.** It lists what needs attention first, then the counts.
- **Exactly once.** Several workers may run. The day is claimed with one conditional upsert on
  `settings.ops_email_last`, so exactly one of them sends. If the send fails, the claim is
  released so the next loop retries.

**Token-expiry warning, 7 days ahead.**

- **Which token.** The warning uses the refresh token's expiry when the account has one,
  because the access token renews by itself until then. Otherwise it uses the access token's
  expiry.
- **When it is skipped.** It is not sent for an account whose token was just renewed in the
  same pass.
- **How often.** One warning per account per expiry date: `expiry_warned_at` records it, and
  a new expiry (after reconnecting) re-arms it. Each warning is audited as
  `account.expiry_warning`.

## Load (#44)

Publishing at agency scale is measured in [../perf.md](../perf.md):

- 50 brands × 8 platforms, 500 posts (4,000 targets) due in one minute, with 1–8 workers;
- injected faults and a dead worker;
- 0 double posts and 0 missing posts in every run.

A small version runs in CI: `test/integration/load-small.test.ts`.
