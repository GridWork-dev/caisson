-- Rollback for 0002_access_review_campaign_immutable_close.sql.
-- Removes the one-way closed_at lock trigger, its trigger function, and its schema_version entry
-- (when present) so the next migration runner pass re-applies the lock.

DROP TRIGGER IF EXISTS access_review_campaign_no_reopen ON access_review_campaign;
DROP FUNCTION IF EXISTS access_review_campaign_lock_closed_at();

DO $$
BEGIN
  IF to_regclass('schema_version') IS NOT NULL THEN
    DELETE FROM schema_version
     WHERE checksum = '165233588e09adb3b2c03921c0b132c1dc4079135fc77cbf3e0edb3f03d8a030';
  END IF;
END $$;
