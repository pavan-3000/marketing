-- Up Migration
--
-- Fix for the confirmed zero-discovery-run silent-failure gap: when every
-- configured discovery_sources row failed (e.g. all 3 Overpass mirrors
-- unreachable), runDiscoveryPipelineForProject recorded the run as
-- 'completed' with 0/0 and a blank error_message — outcome.attempts (the
-- real per-source failure reasons runDiscoveryWaterfall already computes)
-- was discarded entirely. apps/api/src/lib/discoveryRun.ts's new
-- persistDiscoverySourceAttempts now writes one pipeline_stage_executions
-- row per real source attempt so that detail survives. The existing stage
-- CHECK constraint (720_create_prospect_pipeline_tables.sql) only allows
-- the fixed discover->qualify pipeline stage names, so a new
-- 'discovery_source_attempt' value needs its own additive migration — no
-- new table, no change to any existing stage's semantics.
ALTER TABLE pipeline_stage_executions DROP CONSTRAINT pipeline_stage_executions_stage_check;
ALTER TABLE pipeline_stage_executions ADD CONSTRAINT pipeline_stage_executions_stage_check
  CHECK (stage = ANY (ARRAY[
    'discovery'::text, 'discovery_source_attempt'::text, 'company_verification'::text,
    'icp_matching'::text, 'decision_maker_discovery'::text, 'contact_enrichment'::text,
    'contact_verification'::text, 'qualification'::text
  ]));

-- Down Migration

ALTER TABLE pipeline_stage_executions DROP CONSTRAINT pipeline_stage_executions_stage_check;
ALTER TABLE pipeline_stage_executions ADD CONSTRAINT pipeline_stage_executions_stage_check
  CHECK (stage = ANY (ARRAY[
    'discovery'::text, 'company_verification'::text, 'icp_matching'::text,
    'decision_maker_discovery'::text, 'contact_enrichment'::text,
    'contact_verification'::text, 'qualification'::text
  ]));
