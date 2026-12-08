# Runbook

All commands run in `/opt/growistan-social-mcp` on the VPS.

| Situation                            | Do this                                                                                                                                                                                                                                                                    |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status                               | `docker compose ps`; `curl -s https://social.growistan.com/health`                                                                                                                                                                                                         |
| Logs                                 | `docker compose logs -f --tail 200 app worker` (JSON; tokens redacted)                                                                                                                                                                                                     |
| Stop all publishing now              | `docker compose exec app node dist/admin-cli.js kill-switch on "reason"` (Claude can also engage it)                                                                                                                                                                       |
| Delete data on request (one account) | `docker compose exec app node dist/admin-cli.js forget-account <your-admin-email> <platform> <remote-id> "who asked, when"`: deletes its tokens, disables it, cancels its waiting posts. `remote-id` is the Page/account id from `list_accounts`.                          |
| Delete data on request (whole brand) | `docker compose exec app node dist/admin-cli.js erase-brand <your-admin-email> <slug> "ERASE <slug>" "reason"`: deletes its stored files, then every row (accounts, posts, media, metrics). Cannot be undone; encrypted backups age out on schedule (30 days / 12 months). |
| Resume publishing                    | `docker compose exec app node dist/admin-cli.js kill-switch off`                                                                                                                                                                                                           |
| Update                               | `./deploy/update.sh origin/main` (or push to main with deploy secrets set)                                                                                                                                                                                                 |
| Roll back                            | `./deploy/update.sh <previous tag or sha>`                                                                                                                                                                                                                                 |
| Post stuck `needs_review`            | Check the platform. If it is live, leave it. If not: ask Claude to `retry_post` with `confirm_not_published: true`.                                                                                                                                                        |
| Account `needs_reconnect`            | Ask Claude for `get_connect_link` for that brand/platform; the owner opens it.                                                                                                                                                                                             |
| `LinkedIn-Version ... not active`    | Set `LINKEDIN_API_VERSION` in `.env` to a current `YYYYMM`, `docker compose up -d`.                                                                                                                                                                                        |
| Graph version deprecated             | Set `META_GRAPH_VERSION` (e.g. `v27.0`), `docker compose up -d`, watch the next publish.                                                                                                                                                                                   |
| Server was down for hours            | Targets more than 6 h late become `missed` (never published late silently); retry them with Claude if still wanted.                                                                                                                                                        |
| Backups status                       | `docker compose logs --tail 50 backup`; `docker compose run --rm --entrypoint restore.sh backup list`                                                                                                                                                                      |
| Backup now                           | `docker compose run --rm backup once` (database + media; alert on failure)                                                                                                                                                                                                 |
| Restore drill (monthly)              | `docker compose run --rm --entrypoint restore.sh backup drill` (scratch database, production untouched)                                                                                                                                                                    |
| Restore database                     | Stop `app worker`; `docker compose exec postgres createdb -U growistan growistan_restored`; `docker compose run --rm --entrypoint restore.sh backup into growistan_restored [daily/<file>]`; then rename databases (see below)                                             |
| Restore media                        | `K=$(grep ^S3_ACCESS_KEY_ID= .env \| cut -d= -f2-); S=$(grep ^S3_SECRET_ACCESS_KEY= .env \| cut -d= -f2-); docker compose run --rm -e RESTORE_S3_ACCESS_KEY_ID="$K" -e RESTORE_S3_SECRET_ACCESS_KEY="$S" --entrypoint restore.sh backup media <bucket> garagerw:<bucket>`  |
| Off-site backups                     | Set `BACKUP_S3_*` in `.env` (ACTIONS-FOR-HANZALA.md), `docker compose up -d backup`. Keep `BACKUP_PASSPHRASE` in a password manager: without it nothing can be restored.                                                                                                   |
| Rotate encryption key                | `docker compose exec app node dist/admin-cli.js gen-key` → prepend `k2:<key>,` to `ENCRYPTION_KEYS`, set `ENCRYPTION_ACTIVE_KEY_ID=k2`, restart. Old rows stay readable; new writes use k2.                                                                                |
| Revoke Claude's access               | Remove the email from `ALLOWED_GOOGLE_EMAILS` and restart: every token stops working at once.                                                                                                                                                                              |
| Uptime monitor                       | `docker compose --profile monitoring up -d`; `ssh -L 3001:127.0.0.1:3001 root@<VPS>`; open http://localhost:3001; monitor `https://social.growistan.com/health`.                                                                                                           |
| Alerts by email                      | Set `SMTP_URL` and `ALERT_EMAIL_TO` in `.env` (otherwise alerts are only logged).                                                                                                                                                                                          |

## Swapping in a restored database

After `restore.sh into growistan_restored` reports the table and brand counts:

```bash
docker compose stop app worker
docker compose exec postgres psql -U growistan -d postgres -c "ALTER DATABASE growistan RENAME TO growistan_broken" -c "ALTER DATABASE growistan_restored RENAME TO growistan"
docker compose up -d
```

Keep `growistan_broken` until the app is confirmed healthy, then drop it. Posts published after
the dump's time are not in the restored database: check each platform for the last day and
use `retry_post` only for those that are missing.
