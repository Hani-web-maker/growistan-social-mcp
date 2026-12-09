# Growistan Social MCP v1.0.0

The first complete release. Claude can run social media for Growistan Ventures and its client
brands end to end. That covers onboarding a client, planning and drafting, getting the client's
approval, publishing on time exactly once, answering comments and reviews, and reporting
monthly. The server, not the model, enforces each brand's policy.

**The code is finished. Going live is configuration only:** the server, app credentials and
each platform's approval. See "Going live" below and
[ACTIONS-FOR-HANZALA.md](ACTIONS-FOR-HANZALA.md).

## What is in it

| Area      | What Claude can do                                                                                                                                                                                                                                                                                                                                     | PR / issues |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------- |
| Core      | <ul><li>OAuth 2.1 remote MCP server with Google sign-in.</li><li>Brands, a per-brand policy (autonomy, caps, spacing, duplicates, banned words, disclaimers, regulated industries) and an audit log.</li><li>Tokens are encrypted with AES-256-GCM.</li><li>Row-level security per brand.</li></ul>                                                    | #27         |
| Hardening | <ul><li>RLS per person, as the restricted `gsm_app` and `gsm_worker` roles.</li><li>Video publishing, metrics and delete.</li><li>Encrypted off-site backups with a restore drill.</li><li>Every platform fact checked against official docs ([VERIFY.md](VERIFY.md)).</li><li>A secret scrub.</li><li>The go-live gate.</li></ul>                     | #47         |
| Studio    | <ul><li>`make_video`: clips, captions in Urdu and English, logo watermark, licensed music only.</li><li>`render_graphic`: brand templates.</li><li>Drive folder import.</li><li>ffmpeg and Chromium are sandboxed with time, CPU, memory and network limits.</li></ul>                                                                                 | #48         |
| Platforms | <ul><li>Facebook Pages, Instagram and Threads.</li><li>LinkedIn: profile and company pages.</li><li>Google Business Profile, YouTube, TikTok and Pinterest.</li><li>X, behind a flag and off by default.</li></ul>Each platform has its own connect link, token refresh, its rules as data, contract tests and exactly-once publishing with reconcile. | #49         |
| Manager   | <ul><li>Content calendar with categories, `suggest_slots` and the content mix.</li><li>Near-duplicate image detection.</li><li>Analytics: top posts, best times, the weekly report.</li><li>Approval links by email, with a preview per platform and caption edits.</li><li>The comments and reviews inbox, with replies gated by policy.</li></ul>    | #50         |
| Agency    | <ul><li>Client team roles: owner, manager and viewer, each signing in from their own Claude.</li><li>`onboard_brand` in one call.</li><li>The monthly report, as data and as a PDF behind a signed link.</li><li>`/health`, `/ready` and Prometheus `/metrics`.</li><li>A daily ops email.</li><li>A warning 7 days before a token expires.</li></ul>  | #40–#44     |
| Proof     | <ul><li>The master acceptance test, a week of a construction brand ([ACCEPTANCE.md](ACCEPTANCE.md)).</li><li>A load test: 50 brands × 8 platforms, 500 posts due in the same minute ([perf.md](perf.md)).</li></ul>                                                                                                                                    | #45         |

In numbers:

- 47 tools and 7 prompts.
- 10 platforms plus X.
- 9 database migrations.

## Evidence

| Check                                                          | Result                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Unit, contract and integration tests (real Postgres and Redis) | 60 files, 891 tests, all passing; CI runs them on every push                                                                                                                                                                                                             |
| Coverage                                                       | 94.21 % of statements and 95.76 % of lines overall. **100 %** on policy, auth and sign-in, the RLS scope, the domain rules and the publisher; the build fails below either.                                                                                              |
| End to end through the MCP client                              | Every tool and prompt (`mcp-tools.test.ts`). The master acceptance week passes 9 of 9 steps.                                                                                                                                                                             |
| Load                                                           | 4,000 of 4,000 posts published with **0 double posts and 0 missing**, at 1, 2, 4 and 8 workers, with crashed workers, lost responses and 503s injected. Throughput: 267 posts/s at 8 workers.                                                                            |
| Fuzzing                                                        | Seeded random inputs from every tool's schema. Checks: no internal errors, no stack traces, SQL text or secrets in answers, no leaked connections.                                                                                                                       |
| SSRF and path traversal                                        | <ul><li>Every outbound URL is pinned to the platform's hosts (`trusted-url.ts`).</li><li>Media fetches refuse private, loopback, link-local and metadata addresses after DNS resolution.</li><li>Storage keys refuse `..`, absolute paths and odd characters.</li></ul>  |
| Secrets                                                        | <ul><li>No tool returns a secret (`no-secret-leaves.test.ts`, the fuzzer and the acceptance week).</li><li>gitleaks scans every push.</li><li>No secret has been committed. The test fixtures use placeholders, listed by fingerprint in `.gitleaksignore`.</li></ul>    |
| Supply chain and image                                         | <ul><li>`pnpm audit --prod` at high.</li><li>CodeQL (security-extended).</li><li>Trivy image scan: critical fixable issues fail the build.</li><li>Containers drop all capabilities, run as non-root with `no-new-privileges`, and have pid and memory limits.</li></ul> |

## Changes since the Milestone D branch

These come from writing the acceptance and security tests:

- **Approval link expiry** came from the database clock while it was checked against the server
  clock. It now uses one clock.
- **Hardening found by the fuzzer.**
  - A NUL character in any argument is refused (`invalid_text`).
  - Bad cursors give `invalid_cursor`.
  - Platform names like `__proto__` are unknown platforms.
  - An unresolvable media host gives `url_unresolvable`.
- **Upload URLs that platforms return** are only followed to that platform's own hosts.
- **The runtime image** applies Debian security updates and no longer ships npm, npx or corepack.

## Upgrading

From any earlier branch, run `./deploy/update.sh`. It applies the migrations. Nothing in
`.env` has to change. New optional settings:

- `METRICS_TOKEN`, for `/metrics`;
- `OPS_EMAIL_HOUR` and `OPS_TIMEZONE`, for the daily ops email to `ALERT_EMAIL_TO`;
- `APP_MEM_LIMIT` and `WORKER_MEM_LIMIT`.

## Going live

The platforms run as follows until each approval is recorded:

- **Live as soon as the server is up:**
  - LinkedIn profile;
  - Facebook, Instagram and Threads in development mode (people with a role on the app);
  - YouTube in development mode (unaudited uploads are private).
- **Waiting for the platform's approval:**

  | Platform         | Approval                  |
  | ---------------- | ------------------------- |
  | Facebook Pages   | Meta App Review           |
  | Instagram        | Meta App Review           |
  | Threads          | Threads review            |
  | LinkedIn Pages   | Community Management API  |
  | Business Profile | GBP API access            |
  | YouTube          | Audit, for public uploads |
  | TikTok           | Content Posting audit     |
  | Pinterest        | Standard access           |

  Each is one flag in `.env` once approved (see the table in ACTIONS-FOR-HANZALA.md).
  `go-live.test.ts` proves that the flag alone is the switch.

The one-sitting go-live procedure is in [RUNBOOK.md](RUNBOOK.md), under "Go-live in one sitting".
