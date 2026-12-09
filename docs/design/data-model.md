# Data model

Migrations: `src/db/migrations/*.sql`, applied by the one-shot `migrate` service as the database owner (advisory lock), before the app and worker start.

- `brands` (slug, timezone, profile, brand_kit, posting_slots, policy JSON validated by `PolicySchema`, paused).
- `accounts` (brand_id, platform, remote_id, encrypted tokens, status `active|needs_reconnect|error`).
- `media`, `media_renditions` (per platform + rules version; public key for Instagram).
- `posts` (brand_id, idempotency_key unique per brand), `post_targets` (one per platform;
  the queue: status, scheduled_at, next_attempt_at, attempts, lease_owner/lease_expires_at,
  checkpoint JSON, remote_id, url, error_*).
- `approvals` (post or policy; token hash + encrypted token; 14-day expiry; supersession).
- `audit_log` (append-only by trigger), `idempotency_keys`, `connect_links`, `flow_states`.
- OAuth: `oauth_clients`, `oauth_codes`, `oauth_tokens` (hashes, family_id), `web_sessions` (hash).

- People: `users` (email, `is_admin`, disabled_at) and `brand_members` (brand, user, role
  `owner|manager|viewer`).

**Tenant isolation** has two layers. Every service query still filters by the brand from
`requireBrand(caller)`. Underneath, Postgres row-level security enforces the same rule for
the `gsm_app`/`gsm_worker` roles, whatever the query says. See `rls.md`.
