-- Row-level security: brand isolation enforced by Postgres, not only by WHERE clauses.
--
-- Roles (created here as NOLOGIN; `migrate-cli` turns on LOGIN with the passwords taken from
-- DATABASE_URL / WORKER_DATABASE_URL):
--   gsm_app    web server + MCP tools. Not superuser, no BYPASSRLS, owns no table.
--   gsm_worker publisher + maintenance. Same restrictions; sees exactly one brand at a time.
-- The migrating role (table owner) is the only one that bypasses RLS, and no long-running
-- process holds its credentials.
--
-- Session context (set by src/db/scope.ts on every connection checkout, never by user input):
--   app.user      principal: a user's email, 'system:worker', or 'system:link'
--   app.brand_id  optional narrowing to one brand (always set for the worker and links)
--   app.link      'connect:<uuid>' or 'approval:<uuid>' for token-authorised web pages
-- Design note: docs/design/rls.md

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gsm_app') THEN
    CREATE ROLE gsm_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gsm_worker') THEN
    CREATE ROLE gsm_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END $$;

-- ---------- people ----------

CREATE TABLE users (
  email       text PRIMARY KEY CHECK (email = lower(email) AND email LIKE '%_@_%'),
  name        text,
  -- Agency admins see and manage every brand. Synced from ALLOWED_GOOGLE_EMAILS by migrate-cli.
  is_admin    boolean NOT NULL DEFAULT false,
  disabled_at timestamptz,
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE brand_members (
  brand_id    uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  user_email  text NOT NULL REFERENCES users(email) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN ('owner', 'manager', 'viewer')),
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (brand_id, user_email)
);
CREATE INDEX brand_members_user_idx ON brand_members (user_email);

-- ---------- context helpers ----------

CREATE FUNCTION app_user() RETURNS text LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('app.user', true), '') $$;

CREATE FUNCTION app_brand() RETURNS uuid LANGUAGE plpgsql STABLE AS $$
DECLARE v text := nullif(current_setting('app.brand_id', true), '');
BEGIN
  IF v IS NULL OR v !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN NULL;
  END IF;
  RETURN v::uuid;
END $$;

-- SECURITY DEFINER so they can read users/brand_members/links without recursing into RLS.
-- Each pins search_path. Called once per statement through (SELECT ...) in the policies.

CREATE FUNCTION app_is_admin() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
  SELECT session_user = 'gsm_app' AND EXISTS (
    SELECT 1 FROM users WHERE email = app_user() AND is_admin AND disabled_at IS NULL)
$$;

/** Brand the current token-authorised link belongs to, or NULL. */
CREATE FUNCTION app_link_brand() RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE
  v text := nullif(current_setting('app.link', true), '');
  kind text;
  ref uuid;
  b uuid;
BEGIN
  IF v IS NULL OR v !~* '^(connect|approval):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN NULL;
  END IF;
  kind := split_part(v, ':', 1);
  ref := split_part(v, ':', 2)::uuid;
  IF kind = 'connect' THEN
    SELECT c.brand_id INTO b FROM connect_links c WHERE c.id = ref;
  ELSE
    SELECT a.brand_id INTO b FROM approvals a WHERE a.id = ref;
  END IF;
  RETURN b;
END $$;

/**
 * Brands the current session may read. Empty array = nothing.
 * Worker: only app.brand_id. Link pages: only the link's brand. Users: admin → all brands,
 * otherwise their memberships. app.brand_id, when set, narrows further.
 */
CREATE FUNCTION app_visible_brands() RETURNS uuid[] LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE
  u text := app_user();
  b uuid := app_brand();
  ids uuid[];
BEGIN
  IF session_user = 'gsm_worker' THEN
    RETURN CASE WHEN u = 'system:worker' AND b IS NOT NULL THEN ARRAY[b] ELSE '{}'::uuid[] END;
  END IF;
  IF session_user <> 'gsm_app' OR u IS NULL THEN
    RETURN '{}'::uuid[];
  END IF;
  IF u = 'system:link' THEN
    ids := CASE WHEN app_link_brand() IS NULL THEN '{}'::uuid[] ELSE ARRAY[app_link_brand()] END;
  ELSIF app_is_admin() THEN
    SELECT coalesce(array_agg(id), '{}') INTO ids FROM brands;
  ELSE
    SELECT coalesce(array_agg(m.brand_id), '{}') INTO ids
      FROM brand_members m JOIN users x ON x.email = m.user_email
     WHERE m.user_email = u AND x.disabled_at IS NULL;
  END IF;
  IF b IS NOT NULL THEN
    ids := CASE WHEN b = ANY(ids) THEN ARRAY[b] ELSE '{}'::uuid[] END;
  END IF;
  RETURN ids;
END $$;

/** Brands the current session may change: like visible, minus brands where the user is a viewer. */
CREATE FUNCTION app_writable_brands() RETURNS uuid[] LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE
  u text := app_user();
  vis uuid[] := app_visible_brands();
BEGIN
  IF session_user = 'gsm_worker' OR u = 'system:link' OR app_is_admin() THEN
    RETURN vis;
  END IF;
  RETURN ARRAY(
    SELECT m.brand_id FROM brand_members m
     WHERE m.user_email = u AND m.role IN ('owner', 'manager') AND m.brand_id = ANY(vis));
END $$;

/** Brands where the current user is an owner (may manage members). */
CREATE FUNCTION app_owned_brands() RETURNS uuid[] LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE vis uuid[] := app_visible_brands();
BEGIN
  IF session_user <> 'gsm_app' THEN RETURN '{}'::uuid[]; END IF;
  IF app_is_admin() THEN RETURN vis; END IF;
  RETURN ARRAY(
    SELECT m.brand_id FROM brand_members m
     WHERE m.user_email = app_user() AND m.role = 'owner' AND m.brand_id = ANY(vis));
END $$;

REVOKE ALL ON FUNCTION app_is_admin(), app_link_brand(), app_visible_brands(),
  app_writable_brands(), app_owned_brands() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_user(), app_brand(), app_is_admin(), app_link_brand(),
  app_visible_brands(), app_writable_brands(), app_owned_brands() TO gsm_app, gsm_worker;

-- ---------- grants ----------

GRANT USAGE ON SCHEMA public TO gsm_app, gsm_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  brands, accounts, connect_links, media, media_renditions, approvals, posts, post_targets,
  metrics_snapshots, settings, flow_states, idempotency_keys, oauth_clients, oauth_codes,
  oauth_tokens, web_sessions
  TO gsm_app, gsm_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON users, brand_members TO gsm_app;
GRANT SELECT ON users, brand_members TO gsm_worker;
GRANT SELECT, INSERT ON audit_log TO gsm_app, gsm_worker;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO gsm_app, gsm_worker;

-- ---------- policies on brand-owned tables ----------

ALTER TABLE brands ENABLE ROW LEVEL SECURITY;
-- Admins see every brand unless narrowed (also makes INSERT ... RETURNING of a new brand work:
-- app_visible_brands() is evaluated before the new row exists).
CREATE POLICY brands_select ON brands FOR SELECT
  USING (id = ANY ((SELECT app_visible_brands())::uuid[])
         OR ((SELECT app_is_admin()) AND (SELECT app_brand()) IS NULL));
CREATE POLICY brands_insert ON brands FOR INSERT
  WITH CHECK ((SELECT app_is_admin()));
CREATE POLICY brands_update ON brands FOR UPDATE
  USING (id = ANY ((SELECT app_writable_brands())::uuid[]))
  WITH CHECK (id = ANY ((SELECT app_writable_brands())::uuid[]));
CREATE POLICY brands_delete ON brands FOR DELETE
  USING ((SELECT app_is_admin()) AND id = ANY ((SELECT app_visible_brands())::uuid[]));

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['accounts', 'connect_links', 'media', 'media_renditions', 'approvals',
                           'posts', 'post_targets', 'metrics_snapshots'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (brand_id = ANY ((SELECT app_visible_brands())::uuid[]))', t || '_select', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (brand_id = ANY ((SELECT app_writable_brands())::uuid[]))', t || '_insert', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (brand_id = ANY ((SELECT app_writable_brands())::uuid[])) WITH CHECK (brand_id = ANY ((SELECT app_writable_brands())::uuid[]))', t || '_update', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR DELETE USING (brand_id = ANY ((SELECT app_writable_brands())::uuid[]))', t || '_delete', t);
  END LOOP;
END $$;

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY audit_select ON audit_log FOR SELECT
  USING (brand_id = ANY ((SELECT app_visible_brands())::uuid[])
         OR (brand_id IS NULL AND (SELECT app_is_admin())));
CREATE POLICY audit_insert ON audit_log FOR INSERT
  WITH CHECK (brand_id IS NULL OR brand_id = ANY ((SELECT app_visible_brands())::uuid[]));

ALTER TABLE users ENABLE ROW LEVEL SECURITY;
CREATE POLICY users_select ON users FOR SELECT USING (
  (SELECT app_is_admin()) OR email = (SELECT app_user())
  OR EXISTS (SELECT 1 FROM brand_members m
              WHERE m.user_email = users.email AND m.brand_id = ANY ((SELECT app_visible_brands())::uuid[])));
-- Owners may invite people (a non-admin row) into their brands; only admins create admins.
CREATE POLICY users_insert ON users FOR INSERT WITH CHECK (
  (SELECT app_is_admin()) OR (NOT is_admin AND cardinality((SELECT app_owned_brands())) > 0));
CREATE POLICY users_update ON users FOR UPDATE
  USING ((SELECT app_is_admin())) WITH CHECK ((SELECT app_is_admin()));
CREATE POLICY users_delete ON users FOR DELETE USING ((SELECT app_is_admin()));

ALTER TABLE brand_members ENABLE ROW LEVEL SECURITY;
CREATE POLICY members_select ON brand_members FOR SELECT
  USING (brand_id = ANY ((SELECT app_visible_brands())::uuid[]));
CREATE POLICY members_insert ON brand_members FOR INSERT
  WITH CHECK (brand_id = ANY ((SELECT app_owned_brands())::uuid[]));
CREATE POLICY members_update ON brand_members FOR UPDATE
  USING (brand_id = ANY ((SELECT app_owned_brands())::uuid[]))
  WITH CHECK (brand_id = ANY ((SELECT app_owned_brands())::uuid[]));
CREATE POLICY members_delete ON brand_members FOR DELETE
  USING (brand_id = ANY ((SELECT app_owned_brands())::uuid[]));

-- ---------- worker queue entry points (cross-brand by design, narrow by construction) ----------
-- The worker cannot list other brands' rows; these functions return only what it needs to
-- pick work, and it then processes each row inside that row's brand scope.

CREATE FUNCTION worker_claim_due(p_owner text, p_now timestamptz, p_limit int, p_until timestamptz)
RETURNS SETOF post_targets LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH due AS (
    SELECT id FROM post_targets
     WHERE status IN ('scheduled', 'retry_wait') AND next_attempt_at <= p_now
     ORDER BY next_attempt_at
     FOR UPDATE SKIP LOCKED
     LIMIT p_limit
  )
  UPDATE post_targets t SET status = 'publishing', lease_owner = p_owner, lease_until = p_until,
         attempt_started_at = p_now, updated_at = now()
    FROM due WHERE t.id = due.id RETURNING t.*
$$;

CREATE FUNCTION worker_claim_expired(p_owner text, p_now timestamptz, p_limit int, p_until timestamptz)
RETURNS SETOF post_targets LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH stale AS (
    SELECT id FROM post_targets WHERE status = 'publishing' AND lease_until < p_now
     ORDER BY lease_until FOR UPDATE SKIP LOCKED LIMIT p_limit
  )
  UPDATE post_targets t SET lease_owner = p_owner, lease_until = p_until, updated_at = now()
    FROM stale WHERE t.id = stale.id RETURNING t.*
$$;

/** (account id, brand id) pairs whose daily health check is due. */
CREATE FUNCTION worker_accounts_due(p_before timestamptz, p_limit int)
RETURNS TABLE (id uuid, brand_id uuid) LANGUAGE sql SECURITY DEFINER
SET search_path = public, pg_temp AS $$
  SELECT a.id, a.brand_id FROM accounts a
   WHERE a.status = 'active' AND a.platform <> 'google_drive'
     AND (a.last_checked_at IS NULL OR a.last_checked_at < p_before)
   ORDER BY a.last_checked_at NULLS FIRST LIMIT p_limit
$$;

/** Every brand id, for per-brand maintenance loops (ids only, no data). */
CREATE FUNCTION worker_brand_ids() RETURNS SETOF uuid LANGUAGE sql SECURITY DEFINER
SET search_path = public, pg_temp AS $$ SELECT id FROM brands ORDER BY id $$;

/** Expire stale rows in brand-owned tables (the non-tenant tables are cleaned directly). */
CREATE FUNCTION worker_cleanup(p_now timestamptz) RETURNS void LANGUAGE sql SECURITY DEFINER
SET search_path = public, pg_temp AS $$
  DELETE FROM connect_links WHERE expires_at < p_now - interval '7 days';
  UPDATE approvals SET status = 'expired' WHERE status = 'pending' AND expires_at < p_now;
$$;

REVOKE ALL ON FUNCTION worker_claim_due(text, timestamptz, int, timestamptz),
  worker_claim_expired(text, timestamptz, int, timestamptz), worker_accounts_due(timestamptz, int),
  worker_brand_ids(), worker_cleanup(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION worker_claim_due(text, timestamptz, int, timestamptz),
  worker_claim_expired(text, timestamptz, int, timestamptz), worker_accounts_due(timestamptz, int),
  worker_brand_ids(), worker_cleanup(timestamptz) TO gsm_worker;

-- ---------- token lookups for web pages (return only an id + brand, given the secret hash) ----------

CREATE FUNCTION link_resolve_connect(p_hash text) RETURNS TABLE (id uuid, brand_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT id, brand_id FROM connect_links WHERE token_hash = p_hash
$$;
CREATE FUNCTION link_resolve_approval(p_hash text) RETURNS TABLE (id uuid, brand_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT id, brand_id FROM approvals WHERE token_hash = p_hash
$$;
REVOKE ALL ON FUNCTION link_resolve_connect(text), link_resolve_approval(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION link_resolve_connect(text), link_resolve_approval(text) TO gsm_app;
