-- Metrics at 1 h / 24 h / 7 d after publishing (#16) and deleting published posts (#17).
-- Design: docs/design/metrics-delete.md

-- ---------- deleted targets ----------
ALTER TABLE post_targets DROP CONSTRAINT post_targets_status_check;
ALTER TABLE post_targets ADD CONSTRAINT post_targets_status_check CHECK (status IN (
  'draft', 'pending_approval', 'scheduled', 'publishing', 'retry_wait', 'published', 'failed',
  'missed', 'cancelled', 'needs_review', 'rejected', 'deleted'));
ALTER TABLE post_targets ADD COLUMN deleted_at timestamptz;

-- ---------- metrics ----------
-- One row per (target, window) for the scheduled windows; 'live' rows (get_metrics refresh)
-- may repeat. status: ok (values in metrics), error (retried up to 3 times), not_supported
-- (the platform offers no metrics for this post; recorded once so it is not asked again).
ALTER TABLE metrics_snapshots
  ADD COLUMN status   text NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'error', 'not_supported')),
  ADD COLUMN attempts integer NOT NULL DEFAULT 1,
  ADD COLUMN error    text,
  ADD COLUMN due_at   timestamptz;
CREATE UNIQUE INDEX metrics_snapshots_window
  ON metrics_snapshots (target_id, window_label)
  WHERE target_id IS NOT NULL AND window_label IN ('1h', '24h', '7d');
CREATE INDEX metrics_snapshots_target ON metrics_snapshots (target_id, captured_at DESC);
CREATE INDEX post_targets_published ON post_targets (published_at) WHERE status = 'published';

-- Windows whose reading is due: published long enough ago, no settled row yet (an error row
-- is retried after 30 minutes, at most 3 times). Posts older than 30 days are left alone.
CREATE FUNCTION worker_metrics_due(p_now timestamptz, p_limit int)
RETURNS TABLE (target_id uuid, brand_id uuid, window_label text, due_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT t.id, t.brand_id, w.label, t.published_at + w.after
    FROM post_targets t
   CROSS JOIN (VALUES ('1h', interval '1 hour'), ('24h', interval '24 hours'),
                      ('7d', interval '7 days')) AS w(label, after)
   WHERE t.status = 'published'
     AND t.published_at + w.after <= p_now
     AND t.published_at > p_now - interval '30 days'
     AND NOT EXISTS (
       SELECT 1 FROM metrics_snapshots s
        WHERE s.target_id = t.id AND s.window_label = w.label
          AND (s.status <> 'error' OR s.attempts >= 3
               OR s.captured_at > p_now - interval '30 minutes'))
   ORDER BY t.published_at + w.after
   LIMIT p_limit
$$;
REVOKE ALL ON FUNCTION worker_metrics_due(timestamptz, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION worker_metrics_due(timestamptz, int) TO gsm_worker;

-- ---------- token expiry warnings (#23) ----------
-- When the 7-days-ahead warning for the current token was sent (once per token).
ALTER TABLE accounts ADD COLUMN expiry_warned_at timestamptz;
