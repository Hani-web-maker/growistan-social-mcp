-- Milestone E, operations (#43): one read-only snapshot across every brand for /ready,
-- /metrics and the daily ops email. SECURITY DEFINER because the runtime roles cannot see
-- other brands' rows; it returns counts only (no ids, names, captions or tokens).
-- Design: docs/design/agency.md

CREATE FUNCTION ops_snapshot(p_now timestamptz) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT jsonb_build_object(
    'brands', (SELECT count(*) FROM brands),
    'brands_paused', (SELECT count(*) FROM brands WHERE paused),
    'targets', (SELECT coalesce(jsonb_object_agg(status, n), '{}') FROM
                 (SELECT status, count(*) AS n FROM post_targets GROUP BY status) s),
    'overdue', (SELECT count(*) FROM post_targets
                 WHERE status IN ('scheduled', 'retry_wait')
                   AND COALESCE(next_attempt_at, scheduled_at) < p_now - interval '5 minutes'),
    'published_24h', (SELECT count(*) FROM post_targets
                       WHERE status = 'published' AND published_at >= p_now - interval '24 hours'),
    'failed_24h', (SELECT count(*) FROM post_targets
                    WHERE status IN ('failed', 'missed', 'needs_review')
                      AND updated_at >= p_now - interval '24 hours'),
    'accounts', (SELECT coalesce(jsonb_object_agg(status, n), '{}') FROM
                  (SELECT status, count(*) AS n FROM accounts GROUP BY status) s),
    'tokens_expiring_7d', (SELECT count(*) FROM accounts
                            WHERE status = 'active'
                              AND CASE WHEN refresh_ciphertext IS NOT NULL THEN refresh_expires_at
                                       ELSE token_expires_at END
                                  BETWEEN p_now AND p_now + interval '7 days'),
    'approvals_pending', (SELECT count(*) FROM approvals
                           WHERE status = 'pending' AND expires_at > p_now),
    'approval_emails_failing', (SELECT count(*) FROM approvals
                                 WHERE status = 'pending' AND notified_at IS NULL AND notify_attempts > 0),
    'inbox_needs_reply', (SELECT count(*) FROM inbox_items WHERE needs_reply AND NOT mine),
    'replies_failed', (SELECT count(*) FROM inbox_items WHERE status = 'reply_failed'),
    'engagement_sync_errors', (SELECT count(*) FROM accounts
                                WHERE status = 'active' AND engagement_error IS NOT NULL),
    'studio_jobs', (SELECT coalesce(jsonb_object_agg(status, n), '{}') FROM
                     (SELECT status, count(*) AS n FROM studio_jobs GROUP BY status) s),
    'worker_heartbeat', (SELECT value->>'at' FROM settings WHERE key = 'worker_heartbeat'),
    'kill_switch', (SELECT coalesce((value->>'on')::boolean, false) FROM settings
                     WHERE key = 'global_kill_switch'),
    'migrations', (SELECT coalesce(jsonb_agg(name ORDER BY name), '[]') FROM schema_migrations)
  )
$$;
REVOKE ALL ON FUNCTION ops_snapshot(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ops_snapshot(timestamptz) TO gsm_app, gsm_worker;
