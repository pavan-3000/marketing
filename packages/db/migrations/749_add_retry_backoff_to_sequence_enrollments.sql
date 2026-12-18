-- Up Migration
--
-- Stage 7 hardening (docs/STAGE_6_7_GAP_REPORT.md): advanceSequences.ts's
-- email/WhatsApp send failure path previously retried a failed send on
-- every single scheduler tick (every 15 minutes) forever, with no backoff
-- and no cap — a dead credential or a permanently-rejected recipient would
-- retry indefinitely. consecutive_failure_count/next_retry_at give a real
-- exponential-backoff + circuit-breaker: after too many consecutive
-- failures, the enrollment is stopped (status='stopped_failed') instead of
-- retrying forever, and is never silently abandoned (still visible, still
-- queryable, same as every other stopped_* reason).
ALTER TABLE sequence_enrollments
  ADD COLUMN consecutive_failure_count integer NOT NULL DEFAULT 0,
  ADD COLUMN next_retry_at timestamptz;

ALTER TABLE sequence_enrollments DROP CONSTRAINT sequence_enrollments_status_check;
ALTER TABLE sequence_enrollments ADD CONSTRAINT sequence_enrollments_status_check CHECK (
  status IN ('active', 'stopped_replied', 'stopped_unsubscribed', 'stopped_bounced', 'stopped_meeting_booked', 'stopped_manual', 'stopped_failed', 'completed')
);

CREATE INDEX idx_sequence_enrollments_next_retry_at ON sequence_enrollments (next_retry_at) WHERE next_retry_at IS NOT NULL;

-- Down Migration

DROP INDEX IF EXISTS idx_sequence_enrollments_next_retry_at;

ALTER TABLE sequence_enrollments DROP CONSTRAINT sequence_enrollments_status_check;
ALTER TABLE sequence_enrollments ADD CONSTRAINT sequence_enrollments_status_check CHECK (
  status IN ('active', 'stopped_replied', 'stopped_unsubscribed', 'stopped_bounced', 'stopped_meeting_booked', 'stopped_manual', 'completed')
);

ALTER TABLE sequence_enrollments
  DROP COLUMN consecutive_failure_count,
  DROP COLUMN next_retry_at;
