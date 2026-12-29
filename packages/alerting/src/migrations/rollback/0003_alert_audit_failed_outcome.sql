-- Roll back the writer first. Preserve historical failed deliveries while
-- restoring the previous list of outcomes for new rows.
ALTER TABLE alert_audit_log
  DROP CONSTRAINT alert_audit_log_outcome_check,
  ADD CONSTRAINT alert_audit_log_outcome_check
    CHECK (outcome IN ('delivered', 'suppressed', 'held', 'digested')) NOT VALID;
