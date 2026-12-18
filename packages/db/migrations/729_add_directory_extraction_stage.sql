-- Up Migration
--
-- Sprint 1.5 — directory-to-institution extraction gets its own
-- pipeline_stage_executions stage name (recorded once per directory-
-- classified organization a discovery run processes), alongside the
-- 'discovery_source_attempt' stage 727 already added. Additive only: no
-- existing stage's semantics change.
ALTER TABLE pipeline_stage_executions DROP CONSTRAINT pipeline_stage_executions_stage_check;
ALTER TABLE pipeline_stage_executions ADD CONSTRAINT pipeline_stage_executions_stage_check
  CHECK (stage = ANY (ARRAY[
    'discovery'::text, 'discovery_source_attempt'::text, 'directory_extraction'::text, 'company_verification'::text,
    'icp_matching'::text, 'decision_maker_discovery'::text, 'contact_enrichment'::text,
    'contact_verification'::text, 'qualification'::text
  ]));

-- Down Migration

ALTER TABLE pipeline_stage_executions DROP CONSTRAINT pipeline_stage_executions_stage_check;
ALTER TABLE pipeline_stage_executions ADD CONSTRAINT pipeline_stage_executions_stage_check
  CHECK (stage = ANY (ARRAY[
    'discovery'::text, 'discovery_source_attempt'::text, 'company_verification'::text,
    'icp_matching'::text, 'decision_maker_discovery'::text, 'contact_enrichment'::text,
    'contact_verification'::text, 'qualification'::text
  ]));
