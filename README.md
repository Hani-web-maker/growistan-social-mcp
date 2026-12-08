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

Phase 1 (core + Facebook Pages, Instagram, LinkedIn personal) is built and tested on the
`phase-1` branch; the live run on the VPS waits for the server and platform app credentials.
Open work is tracked in the GitHub milestone **Phase 1 hardening**.

## Develop

```bash
pnpm install
```

```bash
docker run -d --name gsm-pg -e POSTGRES_PASSWORD=test -e POSTGRES_DB=gsm_test -p 5432:5432 postgres:17-alpine
```

```bash
pnpm typecheck && pnpm lint && pnpm coverage
```

Tests migrate a fresh schema as the owner and then run everything as the restricted
`gsm_app` / `gsm_worker` roles, so row-level security is always on. To run the server
locally, migrate first (`MIGRATE_DATABASE_URL=<owner url> pnpm build && pnpm migrate`)
and point `DATABASE_URL` at `postgres://gsm_app:<password>@…`.

Tests never call real platform APIs: adapters are tested against recorded response shapes,
the OAuth flow and every tool run end to end through the official MCP client.

## Documentation

| File                        | What it is                                                                  |
| --------------------------- | --------------------------------------------------------------------------- |
| `docs/setup/META-APP.md`    | Meta app checklist (do this first)                                          |
| `docs/SETUP.md`             | VPS, env and every platform app, step by step (Roman Urdu + English)        |
| `docs/CONNECT-TO-CLAUDE.md` | Adding the custom connector in Claude                                       |
| `docs/TOOLS.md`             | Every MCP tool, its inputs and results                                      |
| `docs/RUNBOOK.md`           | Token expired, account restricted, API version retired, restore from backup |
| `docs/VERIFY.md`            | Every platform fact we could not confirm against official docs              |
| `docs/design/`              | One design note per component                                               |

## Licence

Proprietary. All rights reserved, Growistan Ventures. See `LICENSE`.
