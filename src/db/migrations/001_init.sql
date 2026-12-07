-- Growistan Social MCP: initial schema.
-- Every brand-owned row carries brand_id; every query in src/db filters by it.
-- All timestamps are timestamptz (UTC); brand time zones are applied at the edges.

CREATE TABLE settings (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text NOT NULL
);

CREATE TABLE brands (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug          text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  name          text NOT NULL,
  profile       jsonb NOT NULL DEFAULT '{}'::jsonb,
  brand_kit     jsonb NOT NULL DEFAULT '{}'::jsonb,
  timezone      text NOT NULL,
  posting_slots jsonb NOT NULL DEFAULT '[]'::jsonb,
  policy        jsonb NOT NULL,
  paused        boolean NOT NULL DEFAULT false,
  paused_reason text,
  paused_by     text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- A connected platform identity owned by one brand (Page, IG account, LinkedIn member, Drive).
CREATE TABLE accounts (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id           uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  platform           text NOT NULL,
  remote_id          text NOT NULL,
  display_name       text NOT NULL,
  username           text,
  status             text NOT NULL DEFAULT 'active'
                     CHECK (status IN ('active', 'needs_reconnect', 'disabled')),
  token_ciphertext   text,
  token_expires_at   timestamptz,
  refresh_ciphertext text,
  refresh_expires_at timestamptz,
  scopes             text[] NOT NULL DEFAULT '{}',
  meta               jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_error         text,
  last_error_at      timestamptz,
  last_published_at  timestamptz,
  last_checked_at    timestamptz,
  connected_at       timestamptz NOT NULL DEFAULT now(),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (brand_id, platform, remote_id)
);
CREATE INDEX accounts_brand_idx ON accounts (brand_id);

-- One-time "connect your account" links handed to humans.
CREATE TABLE connect_links (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash  text NOT NULL UNIQUE,
  brand_id    uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  platform    text NOT NULL,
  created_by  text NOT NULL,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Short-lived state for any browser redirect flow (platform OAuth, Google login, consent).
CREATE TABLE flow_states (
  state_hash  text PRIMARY KEY,
  kind        text NOT NULL,
  payload     jsonb NOT NULL,
  expires_at  timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE media (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id     uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('image', 'video')),
  mime         text NOT NULL,
  width        integer NOT NULL,
  height       integer NOT NULL,
  duration_ms  integer,
  bytes        bigint NOT NULL,
  sha256       text NOT NULL,
  storage_key  text NOT NULL,
  source       jsonb NOT NULL,
  filename     text,
  tags         text[] NOT NULL DEFAULT '{}',
  alt_text     text,
  probe        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (brand_id, sha256)
);
CREATE INDEX media_brand_created_idx ON media (brand_id, created_at DESC);

CREATE TABLE media_renditions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  media_id     uuid NOT NULL REFERENCES media(id) ON DELETE CASCADE,
  brand_id     uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  platform     text NOT NULL,
  rules_version text NOT NULL,
  storage_key  text NOT NULL,
  public_url   text NOT NULL,
  mime         text NOT NULL,
  width        integer NOT NULL,
  height       integer NOT NULL,
  bytes        bigint NOT NULL,
  changes      jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (media_id, platform, rules_version)
);

CREATE TABLE approvals (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id     uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('post', 'policy')),
  subject_id   uuid,
  token_hash   text NOT NULL UNIQUE,
  token_ciphertext text NOT NULL,
  status       text NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'superseded')),
  payload      jsonb NOT NULL DEFAULT '{}'::jsonb,
  requested_by text NOT NULL,
  decided_by   text,
  decided_at   timestamptz,
  note         text,
  expires_at   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX approvals_subject_idx ON approvals (subject_id);

CREATE TABLE posts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id        uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  status          text NOT NULL,
  caption         text NOT NULL DEFAULT '',
  media_ids       uuid[] NOT NULL DEFAULT '{}',
  overrides       jsonb NOT NULL DEFAULT '{}'::jsonb,
  when_spec       jsonb NOT NULL,
  scheduled_at    timestamptz,
  created_by      text NOT NULL,
  idempotency_key text,
  request_hash    text,
  approval_id     uuid REFERENCES approvals(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (brand_id, idempotency_key)
);
CREATE INDEX posts_brand_sched_idx ON posts (brand_id, scheduled_at);

-- One row per (post, account). This table is the publishing queue.
CREATE TABLE post_targets (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id         uuid NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  brand_id        uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  account_id      uuid NOT NULL REFERENCES accounts(id),
  platform        text NOT NULL,
  status          text NOT NULL CHECK (status IN (
                    'draft', 'pending_approval', 'scheduled', 'publishing', 'retry_wait',
                    'published', 'failed', 'missed', 'cancelled', 'needs_review', 'rejected')),
  content         jsonb NOT NULL,
  caption_norm    text NOT NULL DEFAULT '',
  media_hashes    text[] NOT NULL DEFAULT '{}',
  scheduled_at    timestamptz,
  next_attempt_at timestamptz,
  attempts        integer NOT NULL DEFAULT 0,
  lease_owner     text,
  lease_until     timestamptz,
  attempt_started_at timestamptz,
  checkpoint      jsonb NOT NULL DEFAULT '{}'::jsonb,
  remote_id       text,
  remote_url      text,
  error_code      text,
  error_message   text,
  error_fix       text,
  published_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (post_id, account_id)
);
CREATE INDEX post_targets_due_idx ON post_targets (next_attempt_at)
  WHERE status IN ('scheduled', 'retry_wait');
CREATE INDEX post_targets_lease_idx ON post_targets (lease_until) WHERE status = 'publishing';
CREATE INDEX post_targets_brand_platform_idx ON post_targets (brand_id, platform, scheduled_at);

-- Generic idempotency for every write tool.
CREATE TABLE idempotency_keys (
  scope        text NOT NULL,
  key          text NOT NULL,
  request_hash text NOT NULL,
  response     jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, key)
);

-- Append-only audit log. UPDATE/DELETE are rejected by trigger.
CREATE TABLE audit_log (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  brand_id    uuid,
  actor       text NOT NULL,
  actor_type  text NOT NULL CHECK (actor_type IN ('claude', 'human', 'system')),
  action      text NOT NULL,
  target      text,
  result      text NOT NULL CHECK (result IN ('ok', 'blocked', 'error', 'dry_run')),
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb,
  before      jsonb,
  after       jsonb,
  request_id  text
);
CREATE INDEX audit_brand_at_idx ON audit_log (brand_id, at DESC);

CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only';
END $$;
CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_immutable();

-- OAuth 2.1 authorization server for Claude.
CREATE TABLE oauth_clients (
  client_id   text PRIMARY KEY,
  info        jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE oauth_codes (
  code_hash      text PRIMARY KEY,
  client_id      text NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  user_email     text NOT NULL,
  code_challenge text NOT NULL,
  redirect_uri   text NOT NULL,
  scopes         text[] NOT NULL DEFAULT '{}',
  resource       text,
  family_id      uuid NOT NULL,
  expires_at     timestamptz NOT NULL,
  used_at        timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE oauth_tokens (
  token_hash     text PRIMARY KEY,
  kind           text NOT NULL CHECK (kind IN ('access', 'refresh')),
  client_id      text NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  user_email     text NOT NULL,
  scopes         text[] NOT NULL DEFAULT '{}',
  resource       text,
  family_id      uuid NOT NULL,
  expires_at     timestamptz NOT NULL,
  revoked_at     timestamptz,
  rotated_at     timestamptz,
  -- For a short grace window after rotation, the replacement token pair, encrypted,
  -- so a client that retries a refresh (network blip, parallel refresh) is not locked out.
  replacement_ciphertext text,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX oauth_tokens_family_idx ON oauth_tokens (family_id);

CREATE TABLE web_sessions (
  id_hash     text PRIMARY KEY,
  email       text NOT NULL,
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE metrics_snapshots (
  id          bigserial PRIMARY KEY,
  brand_id    uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  target_id   uuid REFERENCES post_targets(id) ON DELETE CASCADE,
  account_id  uuid REFERENCES accounts(id) ON DELETE CASCADE,
  captured_at timestamptz NOT NULL DEFAULT now(),
  window_label text NOT NULL,
  metrics     jsonb NOT NULL
);
