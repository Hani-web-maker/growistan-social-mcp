-- Milestone D, approval links by email (#37). Design: docs/design/manager.md
-- A transactional outbox: creating an approval never sends mail inside the request's
-- transaction. The worker emails pending approvals whose notified_at is NULL, then sets it.
-- Failures retry every 10 minutes, at most 5 times.
ALTER TABLE approvals
  ADD COLUMN notified_at     timestamptz,
  ADD COLUMN notify_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN notify_error    text,
  ADD COLUMN notify_next_at  timestamptz,
  ADD COLUMN notified_to     text[];
-- Links created before this migration were already handed to Claude; do not email them now.
UPDATE approvals SET notified_at = now() WHERE notified_at IS NULL;
CREATE INDEX approvals_unsent ON approvals (created_at)
  WHERE status = 'pending' AND notified_at IS NULL;

-- Pending approvals to email, across brands, with who should get them: the brand's owners and
-- managers (active users), else the agency admins. SECURITY DEFINER because the worker role
-- cannot read users or brand_members.
CREATE FUNCTION worker_approvals_to_notify(p_now timestamptz, p_limit int)
RETURNS TABLE (approval_id uuid, brand_id uuid, recipients text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT a.id, a.brand_id,
         COALESCE(
           NULLIF(ARRAY(SELECT m.user_email FROM brand_members m JOIN users u ON u.email = m.user_email
                         WHERE m.brand_id = a.brand_id AND m.role IN ('owner', 'manager')
                           AND u.disabled_at IS NULL ORDER BY m.user_email), '{}'),
           ARRAY(SELECT u.email FROM users u WHERE u.is_admin AND u.disabled_at IS NULL
                  ORDER BY u.email))
    FROM approvals a
   WHERE a.status = 'pending' AND a.notified_at IS NULL AND a.expires_at > p_now
     AND a.notify_attempts < 5
     AND (a.notify_next_at IS NULL OR a.notify_next_at <= p_now)
   ORDER BY a.created_at
   LIMIT p_limit
$$;
REVOKE ALL ON FUNCTION worker_approvals_to_notify(timestamptz, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION worker_approvals_to_notify(timestamptz, int) TO gsm_worker;
