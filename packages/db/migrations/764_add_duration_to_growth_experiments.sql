-- Up Migration
--
-- Stage 9 "Growth Analytics & Optimization" dashboard round: the Create
-- Experiment workflow lets a customer configure a planned experiment
-- duration alongside minimum sample size (apps/dashboard's
-- GrowthExperimentsPage create form). There was previously nowhere to
-- store that choice -- growth_experiments only ever recorded started_at
-- (set the moment status flips to 'running') with no planned end date.
--
-- planned_duration_days is purely informational/display (an expected-end
-- estimate shown next to started_at): nothing in the backend auto-stops an
-- experiment when it elapses. A human still always decides when to stop
-- or conclude an experiment (PATCH status=abandoned, or apply-winner),
-- exactly like today -- this column never changes what applyWinningVariant
-- or the approval-gated executor does. Nullable and additive so every
-- existing experiment (created before this round) is unaffected.
ALTER TABLE growth_experiments
  ADD COLUMN planned_duration_days integer
    CHECK (planned_duration_days IS NULL OR planned_duration_days > 0);

-- Down Migration

ALTER TABLE growth_experiments
  DROP COLUMN IF EXISTS planned_duration_days;
