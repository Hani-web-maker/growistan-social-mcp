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

Phase 1 (core + Facebook Pages, Instagram, LinkedIn personal) is in progress on
the `phase-1` branch. See `docs/` for setup, design notes and open verification items.

## Documentation

| File                        | What it is                                                                  |
| --------------------------- | --------------------------------------------------------------------------- |
| `docs/setup/META-APP.md`    | Meta app checklist (do this first)                                          |
| `docs/SETUP.md`             | VPS, env and every platform app, step by step (Roman Urdu + English)        |
| `docs/CONNECT-TO-CLAUDE.md` | Adding the custom connector in Claude                                       |
| `docs/TOOLS.md`             | Every MCP tool with an example call                                         |
| `docs/RUNBOOK.md`           | Token expired, account restricted, API version retired, restore from backup |
| `docs/VERIFY.md`            | Every platform fact we could not confirm against official docs              |
| `docs/design/`              | One design note per component                                               |

## Licence

Proprietary. All rights reserved, Growistan Ventures. See `LICENSE`.
