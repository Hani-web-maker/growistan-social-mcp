-- Milestone D, engagement (#35): one inbox of comments and reviews across platforms.
-- Design: docs/design/manager.md
--   inbox_items   comments (on our published posts) and reviews, synced by the worker every
--                 15 minutes per account; classification decides what may be answered without
--                 a human (policy/engine.ts replyDecision)
--   status        open → replied | reply_pending_approval → reply_queued → reply_sending → replied/reply_failed
--                 (reply_sending is a short lease claimed before the platform call: at most one send)
--                 | hidden | dismissed

CREATE TABLE inbox_items (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id          uuid NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  account_id        uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  platform          text NOT NULL,
  kind              text NOT NULL CHECK (kind IN ('comment', 'review')),
  remote_id         text NOT NULL,
  post_remote_id    text,
  parent_remote_id  text,
  target_id         uuid REFERENCES post_targets(id) ON DELETE SET NULL,
  author_name       text,
  author_id         text,
  body              text NOT NULL DEFAULT '',
  rating            integer CHECK (rating IS NULL OR rating BETWEEN 0 AND 5),
  remote_created_at timestamptz NOT NULL,
  first_seen_at     timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  mine              boolean NOT NULL DEFAULT false,
  hidden            boolean NOT NULL DEFAULT false,
  classification    text NOT NULL CHECK (classification IN
                      ('legal', 'sensitive', 'negative', 'question', 'positive', 'neutral', 'spam')),
  signals           text[] NOT NULL DEFAULT '{}',
  needs_reply       boolean NOT NULL DEFAULT false,
  status            text NOT NULL DEFAULT 'open' CHECK (status IN
                      ('open', 'replied', 'reply_pending_approval', 'reply_queued', 'reply_sending',
                       'reply_failed', 'hidden', 'dismissed')),
  draft_reply       text,
  approval_id       uuid REFERENCES approvals(id) ON DELETE SET NULL,
  reply_text        text,
  reply_remote_id   text,
  replied_at        timestamptz,
  replied_by        text,
  reply_attempts    integer NOT NULL DEFAULT 0,
  reply_next_at     timestamptz,
  reply_error       text,
  UNIQUE (account_id, kind, remote_id)
);
CREATE INDEX inbox_items_brand_time ON inbox_items (brand_id, remote_created_at DESC);
CREATE INDEX inbox_items_needs_reply ON inbox_items (brand_id, remote_created_at DESC) WHERE needs_reply;
CREATE INDEX inbox_items_queued ON inbox_items (reply_next_at) WHERE status = 'reply_queued';

ALTER TABLE accounts
  ADD COLUMN engagement_synced_at timestamptz,
  ADD COLUMN engagement_error     text;

ALTER TABLE approvals DROP CONSTRAINT approvals_kind_check;
ALTER TABLE approvals ADD CONSTRAINT approvals_kind_check CHECK (kind IN ('post', 'policy', 'reply'));

GRANT SELECT, INSERT, UPDATE, DELETE ON inbox_items TO gsm_app, gsm_worker;
ALTER TABLE inbox_items ENABLE ROW LEVEL SECURITY;
CREATE POLICY inbox_items_select ON inbox_items FOR SELECT
  USING (brand_id = ANY ((SELECT app_visible_brands())::uuid[]));
CREATE POLICY inbox_items_insert ON inbox_items FOR INSERT
  WITH CHECK (brand_id = ANY ((SELECT app_writable_brands())::uuid[]));
CREATE POLICY inbox_items_update ON inbox_items FOR UPDATE
  USING (brand_id = ANY ((SELECT app_writable_brands())::uuid[]))
  WITH CHECK (brand_id = ANY ((SELECT app_writable_brands())::uuid[]));
CREATE POLICY inbox_items_delete ON inbox_items FOR DELETE
  USING (brand_id = ANY ((SELECT app_writable_brands())::uuid[]));

-- Accounts whose comments/reviews are due for a sync (every 15 minutes), across brands.
CREATE FUNCTION worker_engagement_due(p_now timestamptz, p_platforms text[], p_limit int)
RETURNS TABLE (account_id uuid, brand_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT a.id, a.brand_id FROM accounts a
   WHERE a.status = 'active' AND a.platform = ANY(p_platforms)
     AND (a.engagement_synced_at IS NULL OR a.engagement_synced_at < p_now - interval '15 minutes')
   ORDER BY a.engagement_synced_at NULLS FIRST
   LIMIT p_limit
$$;
REVOKE ALL ON FUNCTION worker_engagement_due(timestamptz, text[], int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION worker_engagement_due(timestamptz, text[], int) TO gsm_worker;

-- Approved replies waiting to be sent (retried every 10 minutes, at most 5 times).
CREATE FUNCTION worker_replies_due(p_now timestamptz, p_limit int)
RETURNS TABLE (item_id uuid, brand_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT i.id, i.brand_id FROM inbox_items i
   WHERE i.status = 'reply_queued' AND (i.reply_next_at IS NULL OR i.reply_next_at <= p_now)
   ORDER BY i.reply_next_at NULLS FIRST
   LIMIT p_limit
$$;
REVOKE ALL ON FUNCTION worker_replies_due(timestamptz, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION worker_replies_due(timestamptz, int) TO gsm_worker;

-- A send that never finished (worker crash) leaves reply_sending behind. The platform may or may
-- not have the reply, so it is never retried blindly: it fails with a note to check first.
CREATE FUNCTION worker_expire_reply_leases(p_now timestamptz)
RETURNS TABLE (item_id uuid, brand_id uuid)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  UPDATE inbox_items i
     SET status = 'reply_failed',
         reply_error = 'Sending was interrupted; check the platform before replying again.',
         updated_at = now()
   WHERE i.status = 'reply_sending' AND i.reply_next_at <= p_now
  RETURNING i.id, i.brand_id
$$;
REVOKE ALL ON FUNCTION worker_expire_reply_leases(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION worker_expire_reply_leases(timestamptz) TO gsm_worker;
