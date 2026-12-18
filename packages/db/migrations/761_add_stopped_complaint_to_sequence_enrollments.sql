-- Up Migration

-- Stage 7 outreach hardening: sequence_enrollments.status already has
-- 'stopped_bounced' and 'stopped_unsubscribed' (migration 749), but no code
-- path actually SET those values -- checkSendEligibility() blocking a send
-- on a permanent suppression_list entry only skipped the due step forever
-- while leaving status='active' (see advanceSequences.ts). That is being
-- fixed alongside this migration to actually transition the enrollment, and
-- a complaint-suppressed contact needs its own distinct status (a complaint
-- is not the same signal as a bounce or an explicit unsubscribe, and
-- campaign_attribution-style reporting should be able to tell them apart).
ALTER TABLE sequence_enrollments DROP CONSTRAINT IF EXISTS sequence_enrollments_status_check;
ALTER TABLE sequence_enrollments ADD CONSTRAINT sequence_enrollments_status_check CHECK (
  status IN ('active', 'stopped_replied', 'stopped_unsubscribed', 'stopped_bounced', 'stopped_complaint', 'stopped_meeting_booked', 'stopped_manual', 'stopped_failed', 'completed')
);

-- Down Migration

ALTER TABLE sequence_enrollments DROP CONSTRAINT IF EXISTS sequence_enrollments_status_check;
ALTER TABLE sequence_enrollments ADD CONSTRAINT sequence_enrollments_status_check CHECK (
  status IN ('active', 'stopped_replied', 'stopped_unsubscribed', 'stopped_bounced', 'stopped_meeting_booked', 'stopped_manual', 'stopped_failed', 'completed')
);
