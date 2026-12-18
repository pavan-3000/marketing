-- Up Migration
--
-- Competitor Intelligence performance presets (Quick Scan / Balanced /
-- Deep Research — apps/api/src/lib/competitorIntelligencePresets.ts).
-- Recorded on the run row itself (not only inside the completed `result`
-- jsonb) so a client polling GET /discover/runs/:runId while the run is
-- still 'pending'/'running' can honestly show which preset was selected,
-- not just see it once the run finishes.
ALTER TABLE competitor_discovery_runs
  ADD COLUMN preset text NOT NULL DEFAULT 'balanced'
    CHECK (preset IN ('quick', 'balanced', 'deep'));

-- Down Migration

ALTER TABLE competitor_discovery_runs DROP COLUMN IF EXISTS preset;
