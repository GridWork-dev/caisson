-- 0003_impersonation_session_immutable_end.sql — forbid reopening or rewriting ended sessions.
--
-- The app role holds `UPDATE (ended_at)` so `endImpersonation` can stamp `ended_at` once. Without a
-- BEFORE UPDATE trigger, a direct SQL statement from the `app` role could reset `ended_at = NULL`
-- (reopening an ended session) or overwrite `ended_at` with another timestamp. This migration locks
-- `ended_at` to a one-way NULL -> non-NULL transition and rejects any mutation of immutable audit
-- columns on UPDATE, while still allowing administrative updates to `operator_email` (for PII
-- erasure) or newly added columns.
--
-- Rollback (see src/migrations-rollback/0003_impersonation_session_immutable_end.down.sql):
--   Drops trigger and function and deletes this migration's row from `schema_version` if present.

CREATE OR REPLACE FUNCTION impersonation_session_lock_ended_at()
  RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.ended_at IS NOT NULL THEN
    RAISE EXCEPTION 'impersonation_session: ended session % cannot be modified or reopened', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.ended_at IS NULL THEN
    RAISE EXCEPTION 'impersonation_session: ended_at must be set to a non-null timestamp on update'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.account_id IS DISTINCT FROM OLD.account_id
     OR NEW.operator_id IS DISTINCT FROM OLD.operator_id
     OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.started_at IS DISTINCT FROM OLD.started_at
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
    RAISE EXCEPTION 'impersonation_session: immutable columns cannot be modified on update'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS impersonation_session_no_reopen ON impersonation_session;
CREATE TRIGGER impersonation_session_no_reopen
  BEFORE UPDATE OF id, account_id, operator_id, reason, started_at, expires_at, ended_at
  ON impersonation_session
  FOR EACH ROW EXECUTE FUNCTION impersonation_session_lock_ended_at();
