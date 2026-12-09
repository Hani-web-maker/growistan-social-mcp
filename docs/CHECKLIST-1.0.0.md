# v1.0.0 final checklist, with evidence

Every line of the v1.0 brief, and where it is proven. Paths are relative to the repository root.
CI runs every test file listed here on every push. The exceptions are the full-size load test
(`pnpm test:load`, results committed) and Docker, which runs only in CI.

## Milestone E: agency

| ✓   | Requirement                                                                                        | Evidence                                                                                                                                                              |
| --- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ✓   | Team roles owner, manager and viewer, backed by RLS and audited (#40)                              | `test/integration/team.test.ts`, `rls.test.ts`, and the acceptance week's Friday step                                                                                 |
| ✓   | `onboard_brand` tool and prompt (#41)                                                              | `test/integration/agency.test.ts`, `mcp-tools.test.ts` ("agency tools through MCP"), and the acceptance week's Sunday step                                            |
| ✓   | Monthly report data, plus a PDF behind a signed link (#42)                                         | `agency.test.ts`, `test/unit/monthly-html.test.ts`, and the acceptance week's next-Monday step (it fetches the real PDF). Link security: `docs/design/agency.md`      |
| ✓   | `/health`, `/ready`, Prometheus metrics, the daily ops email, the 7-day token-expiry warning (#43) | `test/integration/ops.test.ts`, the acceptance week's trail step, and RUNBOOK rows                                                                                    |
| ✓   | Load test: 50 brands × 8 platforms, 500 posts in one minute, no double posts (#44)                 | `test/load/`, `docs/perf.md`: 4,000 of 4,000 published and 0 double posts at 1, 2, 4 and 8 workers. A small version runs in CI: `test/integration/load-small.test.ts` |

## Security gates

| ✓   | Requirement                                                           | Evidence                                                                                                                                                                                                                                                                              |
| --- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ✓   | Threat model updated                                                  | `docs/design/security.md`, which covers report links, report rendering, `/metrics`, worker races and the CI gates table                                                                                                                                                               |
| ✓   | Fuzz tests on every tool schema                                       | `test/integration/fuzz-tools.test.ts` (seeded, `FUZZ_RUNS`/`FUZZ_SEED`). Its findings were fixed in c8f0f45.                                                                                                                                                                          |
| ✓   | SSRF tests on every URL fetch                                         | `test/unit/ssrf.test.ts` (media fetch after DNS), `test/unit/trusted-url.test.ts` (every upload URL a platform returns), and the adapter tests that use the real platform hosts                                                                                                       |
| ✓   | Path-traversal tests                                                  | `test/unit/path-traversal.test.ts` (storage keys, both S3 and memory)                                                                                                                                                                                                                 |
| ✓   | ffmpeg and Playwright sandboxed with limits                           | `test/unit/video.test.ts` sandbox block (CPU, memory, time; HLS, concat and file playlists refused, no network); `test/unit/studio-graphics.test.ts` (render and PDF timeouts, JavaScript off, offline). Containers: `docker-compose.yml` with the CI "Containers are contained" step |
| ✓   | Dependency audit, Docker image scan, gitleaks, CodeQL in CI           | `.github/workflows/ci.yml` (jobs: dependency-audit; docker with Trivy; gitleaks) and `.github/workflows/codeql.yml`                                                                                                                                                                   |
| ✓   | Coverage ≥ 90 % overall, 100 % on policy, auth, RLS and the publisher | `vitest.config.ts` thresholds (the build fails below them). Last run: statements 94.21 %, lines 95.76 %, every 100 % gate met                                                                                                                                                         |
| ✓   | No secret leaves the server (tested)                                  | `test/integration/no-secret-leaves.test.ts`, the fuzzer's secret check, and the acceptance week's final check                                                                                                                                                                         |

## Final deliverables

| ✓   | Requirement                                         | Evidence                                                                                                                       |
| --- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| ✓   | Master acceptance test through the MCP client (#45) | `test/integration/acceptance-week.test.ts` (9 of 9) and `docs/ACCEPTANCE.md`                                                   |
| ✓   | v1.0.0 release notes                                | `docs/RELEASE-1.0.0.md`. The version is 1.0.0 in `package.json`, `/health` and the MCP handshake (`test/unit/version.test.ts`) |
| ✓   | SETUP in Roman Urdu and English                     | `docs/SETUP.md` §1–12                                                                                                          |
| ✓   | CONNECT-TO-CLAUDE                                   | `docs/CONNECT-TO-CLAUDE.md`, including client staff and roles                                                                  |
| ✓   | TOOLS                                               | `docs/TOOLS.md` (47 tools, 7 prompts)                                                                                          |
| ✓   | RUNBOOK, with go-live in one sitting                | `docs/RUNBOOK.md`                                                                                                              |
| ✓   | ACCEPTANCE and perf                                 | `docs/ACCEPTANCE.md`, `docs/perf.md`                                                                                           |
| ✓   | VERIFY regenerated                                  | `pnpm verify:report` leaves `docs/VERIFY.md` unchanged: 0 open markers                                                         |
| ✓   | Owner-only steps written down                       | `docs/ACTIONS-FOR-HANZALA.md`                                                                                                  |

## Definition of done, for every item

| ✓   | Rule                                                                             | Evidence                                                                                                                                                                                                            |
| --- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ✓   | No stubs, TODO/FIXME, `any`, skipped tests, `.only` or hidden flags              | `grep -rnE "TODO\|FIXME\|\.skip\(\|\.only\(" src test` finds none. ESLint fails on `any` in `src`; tests use `any` only to read JSON tool answers. The platform flags are documented approvals, not unfinished work |
| ✓   | Unit, contract, integration (real Postgres and Redis) and e2e via the MCP client | 60 test files, 891 tests                                                                                                                                                                                            |
| ✓   | Docs updated                                                                     | See "Final deliverables" above, and `docs/design/agency.md`                                                                                                                                                         |
| ✓   | CI green                                                                         | The PR's checks: gitleaks, tests and coverage, dependency audit, Docker with Trivy, CodeQL                                                                                                                          |
| ✓   | Self-review, with its findings fixed                                             | The PR description's "Self-review" section                                                                                                                                                                          |
