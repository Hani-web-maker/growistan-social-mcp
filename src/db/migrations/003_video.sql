-- Video renditions (#15, #31). A video rendition is made by the worker, not in the request:
-- prepare_media / publishing insert a 'pending' row, the worker claims it with a lease,
-- transcodes in a sandbox, uploads the MP4 (+ a cover JPEG) and marks it 'ready'.
-- Images keep being made inline and are 'ready' at once.
-- Design: docs/design/video.md

ALTER TABLE media_renditions
  ADD COLUMN variant      text NOT NULL DEFAULT '',
  ADD COLUMN status       text NOT NULL DEFAULT 'ready'
                          CHECK (status IN ('pending', 'ready', 'failed')),
  ADD COLUMN duration_ms  integer,
  ADD COLUMN sha256       text,
  ADD COLUMN cover_key    text,
  ADD COLUMN cover_url    text,
  ADD COLUMN error_code   text,
  ADD COLUMN error_message text,
  ADD COLUMN attempts     integer NOT NULL DEFAULT 0,
  ADD COLUMN lease_owner  text,
  ADD COLUMN lease_until  timestamptz,
  ADD COLUMN updated_at   timestamptz NOT NULL DEFAULT now(),
  ALTER COLUMN storage_key DROP NOT NULL,
  ALTER COLUMN public_url DROP NOT NULL,
  ALTER COLUMN mime DROP NOT NULL,
  ALTER COLUMN width DROP NOT NULL,
  ALTER COLUMN height DROP NOT NULL,
  ALTER COLUMN bytes DROP NOT NULL;

ALTER TABLE media_renditions ADD CONSTRAINT media_renditions_ready_complete CHECK (
  status <> 'ready' OR (storage_key IS NOT NULL AND public_url IS NOT NULL AND mime IS NOT NULL
                        AND width IS NOT NULL AND height IS NOT NULL AND bytes IS NOT NULL)
);

ALTER TABLE media_renditions DROP CONSTRAINT media_renditions_media_id_platform_rules_version_key;
ALTER TABLE media_renditions
  ADD CONSTRAINT media_renditions_unique UNIQUE (media_id, platform, variant, rules_version);

CREATE INDEX media_renditions_pending ON media_renditions (created_at) WHERE status = 'pending';

-- Claim pending renditions across brands (the worker then works inside each row's brand scope).
-- A lease that ran out (worker died mid-transcode) makes the row claimable again; after
-- p_max_attempts claims the row fails for good, so a poison video cannot loop forever.
CREATE FUNCTION worker_claim_renditions(p_owner text, p_now timestamptz, p_limit int,
                                        p_until timestamptz, p_max_attempts int)
RETURNS SETOF media_renditions LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE media_renditions SET status = 'failed', error_code = 'video_processing_failed',
         error_message = 'The video could not be converted after several tries.',
         lease_owner = NULL, lease_until = NULL, updated_at = now()
   WHERE status = 'pending' AND attempts >= p_max_attempts
     AND (lease_until IS NULL OR lease_until < p_now);
  RETURN QUERY
  WITH due AS (
    SELECT id FROM media_renditions
     WHERE status = 'pending' AND (lease_until IS NULL OR lease_until < p_now)
     ORDER BY created_at
     FOR UPDATE SKIP LOCKED
     LIMIT p_limit
  )
  UPDATE media_renditions r SET lease_owner = p_owner, lease_until = p_until,
         attempts = r.attempts + 1, updated_at = now()
    FROM due WHERE r.id = due.id RETURNING r.*;
END $$;

REVOKE ALL ON FUNCTION worker_claim_renditions(text, timestamptz, int, timestamptz, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION worker_claim_renditions(text, timestamptz, int, timestamptz, int)
  TO gsm_worker;
