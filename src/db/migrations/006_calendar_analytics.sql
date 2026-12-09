-- Milestone D, content calendar (#39). Design: docs/design/manager.md
--   media.phash               perceptual hash (dHash, 16 hex) of an image; NULL for video or
--                             until the backfill job has computed it for older rows
--   post_targets.media_phashes the phashes of the target's media, compared by the policy engine
--   posts.category            content category for content_mix_report (free text, lower-case)

ALTER TABLE media ADD COLUMN phash text CHECK (phash IS NULL OR phash ~ '^[0-9a-f]{16}$');
ALTER TABLE post_targets ADD COLUMN media_phashes text[] NOT NULL DEFAULT '{}';
ALTER TABLE posts ADD COLUMN category text
  CHECK (category IS NULL OR category ~ '^[a-z][a-z0-9_]{0,39}$');
CREATE INDEX posts_brand_category ON posts (brand_id, category) WHERE category IS NOT NULL;

-- Images without a phash, across brands, for the backfill job; it then works in each brand's scope.
CREATE FUNCTION worker_phash_due(p_limit int)
RETURNS TABLE (media_id uuid, brand_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT id, brand_id FROM media
   WHERE kind = 'image' AND phash IS NULL
     AND NOT (probe ? 'phash_error')
   ORDER BY created_at
   LIMIT p_limit
$$;
REVOKE ALL ON FUNCTION worker_phash_due(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION worker_phash_due(int) TO gsm_worker;

-- ---------- metrics backfill (#36) ----------
-- worker_metrics_due reads the 1 h / 24 h / 7 d windows of posts up to 30 days old. Older
-- published posts without a settled 7-day reading (the worker was down, the account was
-- reconnected later, or the post predates metrics) get one 'lifetime' reading instead: the
-- platform's current totals, labelled for what they are. Errors retry at most 3 times, daily.
CREATE UNIQUE INDEX metrics_snapshots_lifetime
  ON metrics_snapshots (target_id) WHERE target_id IS NOT NULL AND window_label = 'lifetime';

CREATE FUNCTION worker_metrics_backfill_due(p_now timestamptz, p_limit int)
RETURNS TABLE (target_id uuid, brand_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT t.id, t.brand_id
    FROM post_targets t
   WHERE t.status = 'published'
     AND t.published_at <= p_now - interval '30 days'
     AND t.published_at > p_now - interval '365 days'
     AND NOT EXISTS (
       SELECT 1 FROM metrics_snapshots s
        WHERE s.target_id = t.id AND s.window_label = '7d' AND s.status <> 'error')
     AND NOT EXISTS (
       SELECT 1 FROM metrics_snapshots s
        WHERE s.target_id = t.id AND s.window_label = 'lifetime'
          AND (s.status <> 'error' OR s.attempts >= 3
               OR s.captured_at > p_now - interval '1 day'))
   ORDER BY t.published_at DESC
   LIMIT p_limit
$$;
REVOKE ALL ON FUNCTION worker_metrics_backfill_due(timestamptz, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION worker_metrics_backfill_due(timestamptz, int) TO gsm_worker;
