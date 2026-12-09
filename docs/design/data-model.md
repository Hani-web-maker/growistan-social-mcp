# Data model

Migration: `src/db/migrations/001_init.sql` (applied at boot under an advisory lock).

- `brands` (slug, timezone, profile, brand_kit, posting_slots, policy JSON validated by `PolicySchema`, paused).
- `accounts` (brand_id, platform, remote_id, encrypted tokens, status `active|needs_reconnect|error`).
- `media`, `media_renditions` (per platform + rules version; public key for Instagram).
- `posts` (brand_id, idempotency_key unique per brand), `post_targets` (one per platform;
  the queue: status, scheduled_at, next_attempt_at, attempts, lease_owner/lease_expires_at,
  checkpoint JSON, remote_id, url, error_*).
- `approvals` (post or policy; token hash + encrypted token; 14-day expiry; supersession).
- `audit_log` (append-only by trigger), `idempotency_keys`, `connect_links`, `flow_states`.
- OAuth: `oauth_clients`, `oauth_codes`, `oauth_tokens` (hashes, family_id), `web_sessions` (hash).

**Tenant isolation:** every service query takes the brand id from `requireBrand(caller)` and
filters by it, including child lookups (media, targets). Tests create two brands and check
cross-access fails. RLS is a hardening issue.
