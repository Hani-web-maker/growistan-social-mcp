# Growistan Social MCP

A remote MCP server that lets Claude act as a full social media manager for
Growistan Ventures and its client brands. Claude connects to it as a **custom
connector**; the server plans nothing by itself, but it validates, schedules,
publishes and audits everything Claude asks for, under a per-brand policy that
the server (not the model) enforces.

- **MCP endpoint:** `https://social.growistan.com/mcp` (Streamable HTTP, OAuth 2.1)
- **Public media:** `https://media.growistan.com/…`
- **Runs 24/7** on our VPS: scheduled posts go out with no Claude session open.

## Status

**v1.0.0** ([release notes](docs/RELEASE-1.0.0.md)). Everything is built and tested:
<ul><li>the core;</li><li>10 platforms (Facebook, Instagram, Threads, LinkedIn profile and page, Google Business Profile, YouTube, TikTok and Pinterest, plus X behind a flag);</li><li>video and graphics;</li><li>the calendar, analytics, approval links, comments and reviews;</li><li>client teams, onboarding, monthly reports and ops.</li></ul>

Going live needs the server, the platform app credentials and each platform's approval. See
[docs/ACTIONS-FOR-HANZALA.md](docs/ACTIONS-FOR-HANZALA.md).

## Develop

```bash
pnpm install
```

```bash
docker run -d --name gsm-pg -e POSTGRES_PASSWORD=test -e POSTGRES_DB=gsm_test -p 5432:5432 postgres:17-alpine
```

```bash
docker run -d --name gsm-redis -p 6379:6379 redis:7-alpine
```

```bash
pnpm typecheck && pnpm lint && pnpm coverage
```

Two more suites run on their own. `pnpm test:load` is the full load test
([docs/perf.md](docs/perf.md)). `FUZZ_RUNS=200 pnpm test test/integration/fuzz-tools.test.ts`
is a longer fuzz run.

Tests migrate a fresh schema as the owner and then run everything as the restricted
`gsm_app` / `gsm_worker` roles, so row-level security is always on. To run the server
locally, migrate first (`MIGRATE_DATABASE_URL=<owner url> pnpm build && pnpm migrate`)
and point `DATABASE_URL` at `postgres://gsm_app:<password>@…`.

Tests never call real platform APIs: adapters are tested against recorded response shapes,
the OAuth flow and every tool run end to end through the official MCP client.

## Documentation

| File                              | What it is                                                                  |
| --------------------------------- | --------------------------------------------------------------------------- |
| `docs/setup/META-APP.md`          | Meta app checklist (do this first)                                          |
| `docs/SETUP.md`                   | VPS, env and every platform app, step by step (Roman Urdu + English)        |
| `docs/CONNECT-TO-CLAUDE.md`       | Adding the custom connector in Claude                                       |
| `docs/TOOLS.md`                   | Every MCP tool, its inputs and results                                      |
| `docs/RUNBOOK.md`                 | Token expired, account restricted, API version retired, restore from backup |
| `docs/VERIFY.md`                  | Every platform fact we could not confirm against official docs              |
| `docs/ACCEPTANCE.md`              | The master acceptance test: a week of a construction brand                  |
| `docs/perf.md`                    | Load test: 50 brands × 8 platforms, exactly-once publishing                 |
| `docs/RELEASE-1.0.0.md`           | What v1.0.0 contains, and what going live needs                             |
| `docs/ACTIONS-FOR-HANZALA.md`     | Owner-only steps: accounts, app reviews, secrets                            |
| `docs/GO-LIVE-DAY.md`             | One ordered checklist from buying the server to filing every review         |
| `docs/setup/SCREENCASTS.md`       | Scene-by-scene scripts for every platform review video                      |
| `deploy/.env.production.template` | Every server setting, non-secret values filled, secrets explained           |
| `docs/design/`                    | One design note per component                                               |

## Licence

Proprietary. All rights reserved, Growistan Ventures. See `LICENSE`.
