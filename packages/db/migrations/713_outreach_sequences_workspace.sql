-- Up Migration
--
-- Outreach Automation Workspace: turns the existing minimal sequences
-- feature (sequences.is_active as the only lifecycle state, no approval
-- gate, no AI-generation support, no campaign linkage, no per-enrollment
-- draft traceability) into a full lifecycle, reusing the EXISTING
-- approvals/message_drafts/campaigns infrastructure rather than building
-- parallel systems. Every column here is additive; is_active is kept and
-- kept in sync with status by the application (routes/sequences.ts) so
-- advanceSequences.ts / sequenceSchedulerCron.ts (the real send engine,
-- heavily tested, cross-imported by apps/worker) needs NO changes to its
-- own is_active-based "due" query.
--
-- sequences: adds the real lifecycle (draft/pending_approval/active/
-- paused/completed/archived) mirroring campaigns.status's shape
-- (packages/db/migrations/711_add_campaign_strategy_fields.sql) but with
-- its own values, since a sequence actually executes over time (campaigns
-- has no "active" execution state of its own) — see routes/approvals.ts's
-- decision handler for how 'pending_approval' -> 'active'/'draft' is
-- resolved generically, the same way it already resolves campaigns.
ALTER TABLE sequences ADD COLUMN status text NOT NULL DEFAULT 'draft';
ALTER TABLE sequences ADD CONSTRAINT sequences_status_check
  CHECK (status = ANY (ARRAY['draft', 'pending_approval', 'active', 'paused', 'completed', 'archived']));
-- Backfill existing rows from the only state that existed before this
-- migration (is_active) — a currently-enabled sequence is "active" (it was
-- already live/executing under the old single-flag model), a disabled one
-- is "paused" (not deleted, not never-launched).
UPDATE sequences SET status = CASE WHEN is_active THEN 'active' ELSE 'paused' END;

ALTER TABLE sequences ADD COLUMN description text;
ALTER TABLE sequences ADD COLUMN objective text;
ALTER TABLE sequences ADD COLUMN generation_source text NOT NULL DEFAULT 'manual';
ALTER TABLE sequences ADD CONSTRAINT sequences_generation_source_check
  CHECK (generation_source = ANY (ARRAY['manual', 'ai']));
ALTER TABLE sequences ADD COLUMN generation_meta jsonb;
ALTER TABLE sequences ADD COLUMN campaign_id uuid REFERENCES campaigns(id) ON DELETE SET NULL;
ALTER TABLE sequences ADD COLUMN target_icp_profile_id uuid REFERENCES icp_profiles(id) ON DELETE SET NULL;

CREATE INDEX idx_sequences_status ON sequences(status);
CREATE INDEX idx_sequences_campaign_id ON sequences(campaign_id) WHERE campaign_id IS NOT NULL;

-- approvals: sequences join the existing generic approval-subject pattern
-- exactly like campaign_id (023_add_campaign_id_to_approvals.sql) —
-- extends the already-multiply-widened approvals_exactly_one_subject
-- CHECK rather than inventing a parallel "sequence approval" mechanism.
ALTER TABLE approvals ADD COLUMN sequence_id uuid REFERENCES sequences(id) ON DELETE CASCADE;
CREATE INDEX idx_approvals_sequence_id ON approvals(sequence_id);
ALTER TABLE approvals DROP CONSTRAINT approvals_exactly_one_subject;
ALTER TABLE approvals ADD CONSTRAINT approvals_exactly_one_subject CHECK (
  (
    (agent_execution_id IS NOT NULL)::int +
    (campaign_id IS NOT NULL)::int +
    (message_draft_id IS NOT NULL)::int +
    (social_post_id IS NOT NULL)::int +
    (growth_advisor_action_id IS NOT NULL)::int +
    (social_content_calendar_id IS NOT NULL)::int +
    (growth_experiment_action_id IS NOT NULL)::int +
    (sequence_id IS NOT NULL)::int
  ) = 1
);

-- message_drafts: sequence_enrollment_id is purely additive traceability
-- ("this evidence-grounded draft bundle was prepared for this specific
-- enrollment") — message_drafts/message_draft_variants themselves are
-- UNCHANGED (still one draft = one lead's full set of channel variants,
-- via lib/draftMessage.ts/lib/leadEvidence.ts, exactly as routes/
-- messaging.ts already uses them). advanceSequences.ts's variant lookup
-- prefers a draft scoped to the firing enrollment (when one exists and is
-- approved) over the previous "any approved draft for this lead+channel"
-- match, which was ambiguous whenever a lead was in more than one
-- sequence — see that file's own updated comment for the exact,
-- backward-compatible (ORDER BY tie-break, not a WHERE-clause narrowing)
-- query change.
ALTER TABLE message_drafts ADD COLUMN sequence_enrollment_id uuid REFERENCES sequence_enrollments(id) ON DELETE SET NULL;
CREATE INDEX idx_message_drafts_sequence_enrollment_id ON message_drafts(sequence_enrollment_id) WHERE sequence_enrollment_id IS NOT NULL;

-- Down Migration

DROP INDEX IF EXISTS idx_message_drafts_sequence_enrollment_id;
ALTER TABLE message_drafts DROP COLUMN IF EXISTS sequence_enrollment_id;

ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_exactly_one_subject;
ALTER TABLE approvals ADD CONSTRAINT approvals_exactly_one_subject CHECK (
  (
    (agent_execution_id IS NOT NULL)::int +
    (campaign_id IS NOT NULL)::int +
    (message_draft_id IS NOT NULL)::int +
    (social_post_id IS NOT NULL)::int +
    (growth_advisor_action_id IS NOT NULL)::int +
    (social_content_calendar_id IS NOT NULL)::int +
    (growth_experiment_action_id IS NOT NULL)::int
  ) = 1
);
DROP INDEX IF EXISTS idx_approvals_sequence_id;
ALTER TABLE approvals DROP COLUMN IF EXISTS sequence_id;

DROP INDEX IF EXISTS idx_sequences_campaign_id;
DROP INDEX IF EXISTS idx_sequences_status;
ALTER TABLE sequences DROP COLUMN IF EXISTS target_icp_profile_id;
ALTER TABLE sequences DROP COLUMN IF EXISTS campaign_id;
ALTER TABLE sequences DROP COLUMN IF EXISTS generation_meta;
ALTER TABLE sequences DROP CONSTRAINT IF EXISTS sequences_generation_source_check;
ALTER TABLE sequences DROP COLUMN IF EXISTS generation_source;
ALTER TABLE sequences DROP COLUMN IF EXISTS objective;
ALTER TABLE sequences DROP COLUMN IF EXISTS description;
ALTER TABLE sequences DROP CONSTRAINT IF EXISTS sequences_status_check;
ALTER TABLE sequences DROP COLUMN IF EXISTS status;
