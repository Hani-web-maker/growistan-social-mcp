-- Media studio (Milestone B, issues #32, #33, #34). Design: docs/design/studio.md
--
-- brand_assets  files a brand owns that are not post media: background music (always with a
--               licence note: make_video refuses music without one) and logos (watermark,
--               graphic templates).
-- studio_jobs   long work done by the worker, not in the tool call: make_video renders and
--               Drive folder imports. Claimed with a lease like media_renditions; a job whose
--               lease ran out is picked up again; after p_max_attempts claims it fails for good.

CREATE TABLE brand_assets (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id     uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('music', 'logo')),
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  mime         text NOT NULL,
  bytes        bigint NOT NULL,
  sha256       text NOT NULL,
  storage_key  text NOT NULL,
  width        integer,
  height       integer,
  duration_ms  integer,
  -- music: {"note": "...", "licensor": "...", "source_url": "...", "expires_on": "YYYY-MM-DD"}
  licence      jsonb,
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  retired_at   timestamptz,
  CONSTRAINT brand_assets_unique UNIQUE (brand_id, kind, sha256),
  -- The database refuses music without a licence note, whatever the code does.
  CONSTRAINT brand_assets_music_licence CHECK (
    kind <> 'music' OR (licence IS NOT NULL AND length(coalesce(licence->>'note', '')) >= 10))
);
CREATE INDEX brand_assets_brand_kind ON brand_assets (brand_id, kind, created_at DESC);

CREATE TABLE studio_jobs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id      uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  kind          text NOT NULL CHECK (kind IN ('make_video', 'drive_import')),
  spec          jsonb NOT NULL,
  -- sha256 of the canonical spec: the same request returns the same job (and, the render being
  -- deterministic, the same bytes).
  spec_hash     text NOT NULL,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'failed')),
  progress      jsonb NOT NULL DEFAULT '{}'::jsonb,
  result        jsonb,
  media_id      uuid REFERENCES media(id) ON DELETE SET NULL,
  error_code    text,
  error_message text,
  attempts      integer NOT NULL DEFAULT 0,
  lease_owner   text,
  lease_until   timestamptz,
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz
);
-- One job per request while it runs. A finished video also answers the same request again
-- (same spec, same bytes); a finished import does not (the folder may have new files since);
-- a failed job may always be asked for again.
CREATE UNIQUE INDEX studio_jobs_live ON studio_jobs (brand_id, kind, spec_hash)
  WHERE status = 'pending' OR (kind = 'make_video' AND status = 'ready');
CREATE INDEX studio_jobs_pending ON studio_jobs (created_at) WHERE status = 'pending';

-- Drive import skips files it already has without downloading them again.
CREATE INDEX media_drive_file ON media (brand_id, (source->>'file_id'))
  WHERE source->>'file_id' IS NOT NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON brand_assets, studio_jobs TO gsm_app, gsm_worker;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['brand_assets', 'studio_jobs'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (brand_id = ANY ((SELECT app_visible_brands())::uuid[]))', t || '_select', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (brand_id = ANY ((SELECT app_writable_brands())::uuid[]))', t || '_insert', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (brand_id = ANY ((SELECT app_writable_brands())::uuid[])) WITH CHECK (brand_id = ANY ((SELECT app_writable_brands())::uuid[]))', t || '_update', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR DELETE USING (brand_id = ANY ((SELECT app_writable_brands())::uuid[]))', t || '_delete', t);
  END LOOP;
END $$;

-- Claim pending studio jobs across brands; the worker then works inside each job's brand scope.
CREATE FUNCTION worker_claim_studio_jobs(p_owner text, p_now timestamptz, p_limit int,
                                         p_until timestamptz, p_max_attempts int)
RETURNS SETOF studio_jobs LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE studio_jobs SET status = 'failed', error_code = 'studio_job_failed',
         error_message = 'The job did not finish after several tries.',
         lease_owner = NULL, lease_until = NULL, updated_at = now(), finished_at = now()
   WHERE status = 'pending' AND attempts >= p_max_attempts
     AND (lease_until IS NULL OR lease_until < p_now);
  RETURN QUERY
  WITH due AS (
    SELECT id FROM studio_jobs
     WHERE status = 'pending' AND (lease_until IS NULL OR lease_until < p_now)
     ORDER BY created_at
     FOR UPDATE SKIP LOCKED
     LIMIT p_limit
  )
  UPDATE studio_jobs j SET lease_owner = p_owner, lease_until = p_until,
         attempts = j.attempts + 1, updated_at = now()
    FROM due WHERE j.id = due.id RETURNING j.*;
END $$;

REVOKE ALL ON FUNCTION worker_claim_studio_jobs(text, timestamptz, int, timestamptz, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION worker_claim_studio_jobs(text, timestamptz, int, timestamptz, int)
  TO gsm_worker;
