# Runbook

All commands run in `/opt/growistan-social-mcp` on the VPS.

| Situation                         | Do this                                                                                                                                                                                     |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status                            | `docker compose ps`; `curl -s https://social.growistan.com/health`                                                                                                                          |
| Logs                              | `docker compose logs -f --tail 200 app worker` (JSON; tokens redacted)                                                                                                                      |
| Stop all publishing now           | `docker compose exec app node dist/admin-cli.js kill-switch on "reason"` (Claude can also engage it)                                                                                        |
| Resume publishing                 | `docker compose exec app node dist/admin-cli.js kill-switch off`                                                                                                                            |
| Update                            | `./deploy/update.sh origin/main` (or push to main with deploy secrets set)                                                                                                                  |
| Roll back                         | `./deploy/update.sh <previous tag or sha>`                                                                                                                                                  |
| Post stuck `needs_review`         | Check the platform. If it is live, leave it. If not: ask Claude to `retry_post` with `confirm_not_published: true`.                                                                         |
| Account `needs_reconnect`         | Ask Claude for `get_connect_link` for that brand/platform; the owner opens it.                                                                                                              |
| `LinkedIn-Version ... not active` | Set `LINKEDIN_API_VERSION` in `.env` to a current `YYYYMM`, `docker compose up -d`.                                                                                                         |
| Graph version deprecated          | Set `META_GRAPH_VERSION` (e.g. `v27.0`), `docker compose up -d`, watch the next publish.                                                                                                    |
| Server was down for hours         | Targets more than 6 h late become `missed` (never published late silently); retry them with Claude if still wanted.                                                                         |
| Restore database                  | `gunzip -c backups/growistan-<ts>.sql.gz \| docker compose exec -T postgres psql -U growistan -d growistan` (into an empty DB)                                                              |
| Off-site backups                  | Copy `backups/` and the Garage volumes off the server (Hetzner Storage Box or R2); see hardening issue.                                                                                     |
| Rotate encryption key             | `docker compose exec app node dist/admin-cli.js gen-key` → prepend `k2:<key>,` to `ENCRYPTION_KEYS`, set `ENCRYPTION_ACTIVE_KEY_ID=k2`, restart. Old rows stay readable; new writes use k2. |
| Revoke Claude's access            | Remove the email from `ALLOWED_GOOGLE_EMAILS` and restart: every token stops working at once.                                                                                               |
| Uptime monitor                    | `docker compose --profile monitoring up -d`; `ssh -L 3001:127.0.0.1:3001 root@<VPS>`; open http://localhost:3001; monitor `https://social.growistan.com/health`.                            |
| Alerts by email                   | Set `SMTP_URL` and `ALERT_EMAIL_TO` in `.env` (otherwise alerts are only logged).                                                                                                           |
