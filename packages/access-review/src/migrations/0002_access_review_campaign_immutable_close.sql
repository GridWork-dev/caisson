-- 0002_access_review_campaign_immutable_close.sql — forbid reopening or rewriting closed campaigns.
--
-- The app role holds `UPDATE (closed_at)` so `closeCampaign` can stamp `closed_at` once. Without a
-- BEFORE UPDATE trigger, a direct SQL statement from the `app` role could reset `closed_at = NULL`
-- (reopening a closed review campaign) or overwrite `closed_at` with another timestamp. This
-- migration locks `closed_at` to a one-way NULL -> non-NULL transition and rejects any mutation of
-- immutable columns on UPDATE, while still allowing administrative backfills on newly added columns.
--
-- Rollback (see src/migrations-rollback/0002_access_review_campaign_immutable_close.down.sql):
--   Drops trigger and function and deletes this migration's row from `schema_version` if present.

CREATE OR REPLACE FUNCTION access_review_campaign_lock_closed_at()
  RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'access_review_campaign: closed campaign % cannot be modified or reopened', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.closed_at IS NULL THEN
    RAISE EXCEPTION 'access_review_campaign: closed_at must be set to a non-null timestamp on update'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.account_id IS DISTINCT FROM OLD.account_id
     OR NEW.reviewer_id IS DISTINCT FROM OLD.reviewer_id
     OR NEW.reviewees IS DISTINCT FROM OLD.reviewees
     OR NEW.opened_at IS DISTINCT FROM OLD.opened_at
     OR NEW.deadline_at IS DISTINCT FROM OLD.deadline_at THEN
    RAISE EXCEPTION 'access_review_campaign: immutable columns cannot be modified on update'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS access_review_campaign_no_reopen ON access_review_campaign;
CREATE TRIGGER access_review_campaign_no_reopen
  BEFORE UPDATE OF id, account_id, reviewer_id, reviewees, opened_at, deadline_at, closed_at
  ON access_review_campaign
  FOR EACH ROW EXECUTE FUNCTION access_review_campaign_lock_closed_at();
