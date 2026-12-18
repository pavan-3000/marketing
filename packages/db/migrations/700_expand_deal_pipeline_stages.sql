-- Up Migration
--
-- Stage 8 (CRM and Sales Pipeline) master spec: "Kanban pipeline with
-- configurable stages: New Lead -> Contacted -> Interested -> Qualified ->
-- Meeting Scheduled -> Proposal Sent -> Negotiation -> Won -> Lost."
--
-- deals.stage (278_create_deals.sql) currently only has 6 stages: new,
-- contacted, qualified, proposal, won, lost — apps/api/src/lib/
-- salesPipeline.ts's DEAL_STAGES. This widens the CHECK constraint to the
-- 9 real stages the spec names, and migrates existing data honestly rather
-- than leaving old rows holding a stage value that would fail validation
-- on the next write:
--   'new'      -> 'new_lead'       (same meaning, spec's exact name)
--   'proposal' -> 'proposal_sent'  (same meaning, spec's exact name)
-- 'contacted', 'qualified', 'won', 'lost' are unchanged. 'interested',
-- 'meeting_scheduled' and 'negotiation' are genuinely new stages a deal
-- can now sit in — no existing row needs backfilling into them, since
-- nothing in this schema has ever recorded that distinction.
--
-- idx_deals_tenant_stage / idx_deals_tenant_stage_changed_at
-- (278_create_deals.sql) key on the stage VALUE, not its allowed set, so
-- neither index needs to change.
ALTER TABLE deals DROP CONSTRAINT deals_stage_check;

UPDATE deals SET stage = 'new_lead' WHERE stage = 'new';
UPDATE deals SET stage = 'proposal_sent' WHERE stage = 'proposal';

ALTER TABLE deals ADD CONSTRAINT deals_stage_check
  CHECK (stage IN (
    'new_lead', 'contacted', 'interested', 'qualified',
    'meeting_scheduled', 'proposal_sent', 'negotiation', 'won', 'lost'
  ));

ALTER TABLE deals ALTER COLUMN stage SET DEFAULT 'new_lead';

-- Down Migration

ALTER TABLE deals ALTER COLUMN stage SET DEFAULT 'new';

ALTER TABLE deals DROP CONSTRAINT deals_stage_check;

UPDATE deals SET stage = 'new' WHERE stage = 'new_lead';
UPDATE deals SET stage = 'proposal' WHERE stage = 'proposal_sent';
-- A deal left in one of the 3 genuinely-new stages has no honest
-- pre-expansion equivalent; fold it back to the closest surviving
-- non-terminal stage rather than violating the restored, narrower
-- constraint.
UPDATE deals SET stage = 'contacted' WHERE stage = 'interested';
UPDATE deals SET stage = 'qualified' WHERE stage IN ('meeting_scheduled', 'negotiation');

ALTER TABLE deals ADD CONSTRAINT deals_stage_check
  CHECK (stage IN ('new', 'contacted', 'qualified', 'proposal', 'won', 'lost'));
