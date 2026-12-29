ALTER TABLE alert_audit_log
  DROP CONSTRAINT alert_audit_log_outcome_check,
  ADD CONSTRAINT alert_audit_log_outcome_check
    CHECK (outcome IN ('delivered', 'failed', 'suppressed', 'held', 'digested'));
