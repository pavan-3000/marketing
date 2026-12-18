-- Up Migration
--
-- Stage 7 Phase 3 ("Conversion") — reply-classification depth (A) + meeting
-- workflow (B). Both changes here are PURELY ADDITIVE: every existing
-- column/value/constraint keeps its exact current meaning for every
-- existing row and every existing caller.
--
-- ---------------------------------------------------------------------
-- A. lead_replies: a SECOND, richer classification field ("intent"),
--    alongside the existing `classification` column
--    (058_create_lead_replies.sql), never replacing it.
--
-- Why additive, not a widened `classification` CHECK: `classification` is
-- read via literal SQL string-equality in several already-shipped modules
-- outside this phase's scope (apps/api/src/lib/dailyTaskList.ts,
-- objectionInsights.ts, unifiedCustomerProfile.ts, dealHealth.ts, and the
-- campaign_attribution VIEW in
-- 753_add_campaign_execution_evidence_linkage.sql, which has
-- interested_reply_count/unsubscribe_reply_count/not_now_reply_count/
-- wrong_person_reply_count baked in as literal comparisons). Changing what
-- `classification` means for NEW rows would silently break every one of
-- those going forward. See apps/api/src/lib/classifyReply.ts's
-- classifyReplyIntent() module doc for the full rationale.
--
-- `intent` is nullable: a row inserted before this migration (or via a
-- test fixture that predates it, e.g. apps/api/test/growthAdvisor.test.ts's
-- direct 8-column INSERT) never had it computed — NULL honestly means "not
-- classified under this taxonomy yet", never a fabricated default.
ALTER TABLE lead_replies ADD COLUMN intent text
  CHECK (intent IN (
    'positive_interest', 'meeting_request', 'pricing_inquiry',
    'request_for_information', 'objection', 'not_interested',
    'out_of_office', 'unsubscribe', 'bounce_or_delivery_failure', 'unknown'
  ));
-- Reuses the exact same confidence vocabulary as classification_confidence
-- (high/medium/low) — one confidence concept in this codebase, not two.
ALTER TABLE lead_replies ADD COLUMN intent_confidence text
  CHECK (intent_confidence IN ('high', 'medium', 'low'));
-- Verbatim substring of raw_content that justified `intent` (never a
-- paraphrase/summary) -- so a human reviewing a reply can see exactly what
-- triggered the classification.
ALTER TABLE lead_replies ADD COLUMN intent_evidence text;
-- Populated ONLY when intent = 'out_of_office' AND the reply text reliably
-- stated an explicit return date (see classifyReply.ts's
-- parseReliableReturnDate()) -- NULL means "retry later", never guessed.
ALTER TABLE lead_replies ADD COLUMN out_of_office_return_date date;

CREATE INDEX idx_lead_replies_tenant_intent ON lead_replies (tenant_id, intent);

-- ---------------------------------------------------------------------
-- B. meetings: support a reply that asked for a meeting but gave no
--    concrete time ("requested, not yet scheduled" -- Phase 3 spec).
--
-- The existing schema (280_create_meetings.sql) can only represent an
-- ALREADY-timed meeting: scheduled_at is NOT NULL and status has no
-- "asked for one, nobody has picked a time yet" value. That is a genuine,
-- real-world case this phase introduces (a lead replying "let's set up a
-- call" with no proposed time) that the existing manual-booking path
-- (apps/api/src/routes/meetings.ts, always human-entered with a real time)
-- never needed to represent. Rather than inventing a second,
-- parallel "meeting requests" table, this additively widens the one real
-- meetings table that already exists:
--   - 'requested' is added to the status CHECK.
--   - scheduled_at becomes nullable, but ONLY for 'requested' rows -- a new
--     CHECK (meetings_scheduled_at_required_unless_requested) keeps the
--     existing "every other status always has a real scheduled_at"
--     guarantee completely unchanged for the pre-existing manual-booking
--     path and every other status transition.
--   - 'reply_detected' is added to booking_provider's CHECK, a third real
--     value (alongside 'manual' and the not-implemented 'calendly')
--     distinguishing "a human recorded this" from "this row was
--     auto-created because a reply asked for a meeting, nobody has
--     confirmed anything yet" -- never conflating the two.
-- A 'requested' meeting naturally becomes a real 'scheduled' one the same
-- way any other meeting does -- apps/api/src/routes/meetings.ts's existing
-- PATCH .../reschedule endpoint (unchanged) already sets a real
-- scheduled_at + status='scheduled' for ANY current status, so no route
-- changes were needed for that transition to work.
ALTER TABLE meetings ALTER COLUMN scheduled_at DROP NOT NULL;

ALTER TABLE meetings DROP CONSTRAINT meetings_status_check;
ALTER TABLE meetings ADD CONSTRAINT meetings_status_check
  CHECK (status IN ('requested', 'scheduled', 'completed', 'no_show', 'rescheduled', 'cancelled'));

ALTER TABLE meetings ADD CONSTRAINT meetings_scheduled_at_required_unless_requested
  CHECK (status = 'requested' OR scheduled_at IS NOT NULL);

ALTER TABLE meetings DROP CONSTRAINT meetings_booking_provider_check;
ALTER TABLE meetings ADD CONSTRAINT meetings_booking_provider_check
  CHECK (booking_provider IN ('manual', 'calendly', 'reply_detected'));

-- ---------------------------------------------------------------------
-- C. follow_up_tasks: a fourth trigger_reason, 'meeting_requested', so the
--    CRM task created for a meeting-requesting reply has a real,
--    structured "why" (same documented purpose as the existing
--    'stage_stalled'/'meeting_outcome' reasons in
--    281_create_follow_up_tasks.sql), rather than being forced into
--    'manual' (which that table's own doc comment defines as "created
--    directly via POST .../follow-up-tasks rather than by the automatic
--    ... checks" -- using it for this automatic path would misrepresent
--    why the row exists).
ALTER TABLE follow_up_tasks DROP CONSTRAINT follow_up_tasks_trigger_reason_check;
ALTER TABLE follow_up_tasks ADD CONSTRAINT follow_up_tasks_trigger_reason_check
  CHECK (trigger_reason IN ('stage_stalled', 'meeting_outcome', 'meeting_requested', 'manual'));

ALTER TABLE follow_up_tasks DROP CONSTRAINT follow_up_tasks_reason_target;
ALTER TABLE follow_up_tasks ADD CONSTRAINT follow_up_tasks_reason_target CHECK (
    (trigger_reason = 'stage_stalled' AND deal_id IS NOT NULL)
    OR (trigger_reason = 'meeting_outcome' AND meeting_id IS NOT NULL)
    OR (trigger_reason = 'meeting_requested' AND meeting_id IS NOT NULL)
    OR (trigger_reason = 'manual')
);

-- Down Migration

ALTER TABLE follow_up_tasks DROP CONSTRAINT IF EXISTS follow_up_tasks_reason_target;
ALTER TABLE follow_up_tasks ADD CONSTRAINT follow_up_tasks_reason_target CHECK (
    (trigger_reason = 'stage_stalled' AND deal_id IS NOT NULL)
    OR (trigger_reason = 'meeting_outcome' AND meeting_id IS NOT NULL)
    OR (trigger_reason = 'manual')
);
ALTER TABLE follow_up_tasks DROP CONSTRAINT IF EXISTS follow_up_tasks_trigger_reason_check;
ALTER TABLE follow_up_tasks ADD CONSTRAINT follow_up_tasks_trigger_reason_check
  CHECK (trigger_reason IN ('stage_stalled', 'meeting_outcome', 'manual'));

ALTER TABLE meetings DROP CONSTRAINT IF EXISTS meetings_booking_provider_check;
ALTER TABLE meetings ADD CONSTRAINT meetings_booking_provider_check
  CHECK (booking_provider IN ('manual', 'calendly'));

ALTER TABLE meetings DROP CONSTRAINT IF EXISTS meetings_scheduled_at_required_unless_requested;

ALTER TABLE meetings DROP CONSTRAINT IF EXISTS meetings_status_check;
ALTER TABLE meetings ADD CONSTRAINT meetings_status_check
  CHECK (status IN ('scheduled', 'completed', 'no_show', 'rescheduled', 'cancelled'));

ALTER TABLE meetings ALTER COLUMN scheduled_at SET NOT NULL;

DROP INDEX IF EXISTS idx_lead_replies_tenant_intent;
ALTER TABLE lead_replies DROP COLUMN IF EXISTS out_of_office_return_date;
ALTER TABLE lead_replies DROP COLUMN IF EXISTS intent_evidence;
ALTER TABLE lead_replies DROP COLUMN IF EXISTS intent_confidence;
ALTER TABLE lead_replies DROP COLUMN IF EXISTS intent;
