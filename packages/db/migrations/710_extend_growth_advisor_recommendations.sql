-- Up Migration
--
-- Master spec Stage 9 / Section 4: extends the EXISTING cross-module
-- recommendation engine (growth_advisor_recommendations,
-- 432_create_growth_advisor_recommendations.sql) rather than creating a
-- parallel table — this table already is the shared, cross-cutting
-- recommendation feed Section 4 describes (rules span prospecting
-- campaigns, leads, landing pages, SEO audits, deals, and the Growth
-- Journey; see apps/api/src/lib/growthAdvisor.ts's header comment). It is
-- deliberately NOT the same table as growth_recommendations
-- (261_create_growth_recommendations.sql), which is scoped 1:1 to a single
-- growth_analyses run from the ICP-focused Growth Analyzer and has a
-- different, narrower shape (growth_analysis_id NOT NULL, a 4-value
-- recommendation_type CHECK) — extending that one instead would force
-- every non-ICP rule to pretend to belong to a growth_analyses run that
-- never happened.
--
-- Adds, purely additively:
--   - related_growth_stage: which of the 7 REAL Growth Journey stages
--     (journeyStages.ts / journey_progress's own CHECK, see
--     650_create_journey_progress.sql) this recommendation most relates
--     to. Nullable — a rule may not cleanly map to one stage (e.g. the
--     existing 'incomplete_journey_stage' rule already names its own
--     stage in evidence; this column is for rules that don't).
--   - confidence: 0..1, NULLABLE. Only ever set when a rule's own sample
--     size genuinely supports a confidence estimate (never fabricated for
--     a rule that doesn't compute one) — "confidence where supportable"
--     per the spec, not "confidence always."
--   - expected_impact: jsonb, NULLABLE. Always labeled as an ESTIMATE in
--     its own shape (see growthAdvisor.ts's ExpectedImpact type) — never
--     presented as a guaranteed/measured result.
--   - outcome: jsonb, NULLABLE. Populated only once the underlying action
--     has actually been executed and verified (see
--     apps/api/src/routes/approvals.ts's growth_advisor_action_id
--     handling) — never set at "prepared" time. This is what lets the UI
--     honor "a recommendation must not be presented as successful until
--     the underlying action and outcome have actually been verified."
--
-- Status: the existing CHECK already had ('new','acknowledged','dismissed',
-- 'actioned'). 'actioned' was being set the moment an action was merely
-- PREPARED (pending human approval) — presenting an unapproved, unexecuted
-- action as done. This adds 'in_progress' (action prepared/pending
-- approval or approved-but-not-yet-verified) and 'completed' (action
-- executed AND verified via `outcome`) alongside the existing values
-- rather than removing 'actioned' outright, since a dev environment may
-- already have rows written with status='actioned' by earlier code in this
-- session — removing that value would break those rows. Application code
-- (apps/api/src/lib/growthAdvisor.ts, routes/growthAdvisor.ts,
-- routes/approvals.ts) is updated in the same round to stop ever writing
-- 'actioned' going forward and use 'in_progress'/'completed' instead.
ALTER TABLE growth_advisor_recommendations
  ADD COLUMN IF NOT EXISTS related_growth_stage text,
  ADD COLUMN IF NOT EXISTS confidence numeric(4, 3),
  ADD COLUMN IF NOT EXISTS expected_impact jsonb,
  ADD COLUMN IF NOT EXISTS outcome jsonb;

-- 9 stages, not the original 7: the Growth Journey was expanded in this same
-- integration round (apps/api/src/lib/journeyStages.ts's JOURNEY_STAGE_KEYS)
-- to add visitor_analytics and outreach — included here so a rule can
-- honestly point at either of those two new stages too.
ALTER TABLE growth_advisor_recommendations
  ADD CONSTRAINT growth_advisor_recommendations_related_growth_stage_check
  CHECK (related_growth_stage IS NULL OR related_growth_stage IN (
    'business_setup', 'market_intelligence', 'visitor_analytics', 'icp', 'lead_generation',
    'marketing_engagement', 'outreach', 'sales_conversion', 'growth_optimization'
  ));

ALTER TABLE growth_advisor_recommendations
  ADD CONSTRAINT growth_advisor_recommendations_confidence_check
  CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1));

ALTER TABLE growth_advisor_recommendations
  DROP CONSTRAINT growth_advisor_recommendations_status_check;

ALTER TABLE growth_advisor_recommendations
  ADD CONSTRAINT growth_advisor_recommendations_status_check
  CHECK (status IN ('new', 'acknowledged', 'dismissed', 'actioned', 'in_progress', 'completed'));

-- Down Migration

ALTER TABLE growth_advisor_recommendations
  DROP CONSTRAINT IF EXISTS growth_advisor_recommendations_status_check;

ALTER TABLE growth_advisor_recommendations
  ADD CONSTRAINT growth_advisor_recommendations_status_check
  CHECK (status IN ('new', 'acknowledged', 'dismissed', 'actioned'));

ALTER TABLE growth_advisor_recommendations
  DROP CONSTRAINT IF EXISTS growth_advisor_recommendations_confidence_check,
  DROP CONSTRAINT IF EXISTS growth_advisor_recommendations_related_growth_stage_check;

ALTER TABLE growth_advisor_recommendations
  DROP COLUMN IF EXISTS outcome,
  DROP COLUMN IF EXISTS expected_impact,
  DROP COLUMN IF EXISTS confidence,
  DROP COLUMN IF EXISTS related_growth_stage;
