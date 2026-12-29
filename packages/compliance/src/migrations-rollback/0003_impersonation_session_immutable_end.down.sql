-- Rollback for 0003_impersonation_session_immutable_end.sql.
-- Removes the one-way ended_at lock trigger, its trigger function, and its schema_version entry
-- (when present) so the next migration runner pass re-applies the lock.

DROP TRIGGER IF EXISTS impersonation_session_no_reopen ON impersonation_session;
DROP FUNCTION IF EXISTS impersonation_session_lock_ended_at();

DO $$
BEGIN
  IF to_regclass('schema_version') IS NOT NULL THEN
    DELETE FROM schema_version
     WHERE checksum = 'c955427a0faed072e899aaee45194f7f0ae7e7e7ad39bdb2e2529c517c9ca4a7';
  END IF;
END $$;
