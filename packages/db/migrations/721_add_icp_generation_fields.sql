-- Up Migration
--
-- AI-Powered ICP Generator (Stage 4 sprint): a NEW, third way an icp_profiles
-- row can come to exist, alongside manual creation (routes/icpProfiles.ts
-- POST /) and the growthAnalyzer.ts "accept-icp" flow. That accept-icp flow
-- already overloads firmographics.source = "growth_analyzer" to track
-- provenance since icp_profiles has no real provenance column — this
-- migration adds one, rather than introducing a second overload of the same
-- jsonb field for a different generator.
--
-- generation_method distinguishes how a row was created: 'manual' (the
-- existing default — a human typed it in), 'growth_analyzer' (the existing
-- keyword-heuristic accept-icp flow — NOT backfilled onto existing rows,
-- since growthAnalyzer.ts's own firmographics.source marker remains the
-- source of truth for those pre-existing rows; new rows from that flow
-- could optionally also set this column going forward, but that's out of
-- this migration's scope), 'ai_generated' (new: a real LLM call via
-- icpGenerator.ts, grounded in the project's saved business profile).
--
-- generation_context stores real provenance for an ai_generated row
-- (provider name, model id, generatedAt, a summary of the real context fed
-- to the model) — same shape as onboarding.ts's existing `provenance` block
-- returned from GET /ai-recommendations, persisted here instead of only
-- returned once. generation_rationale is the model's own stated reasoning
-- for proposing this specific segment, kept as its own text column (not
-- buried in firmographics) so the Stage 4 UI can show "Why this segment"
-- honestly without string-parsing a jsonb blob.
ALTER TABLE icp_profiles
  ADD COLUMN generation_method text NOT NULL DEFAULT 'manual'
    CHECK (generation_method IN ('manual', 'growth_analyzer', 'ai_generated')),
  ADD COLUMN generation_context jsonb,
  ADD COLUMN generation_rationale text;

CREATE INDEX idx_icp_profiles_generation_method ON icp_profiles (generation_method);

-- Down Migration

DROP INDEX IF EXISTS idx_icp_profiles_generation_method;
ALTER TABLE icp_profiles
  DROP COLUMN IF EXISTS generation_rationale,
  DROP COLUMN IF EXISTS generation_context,
  DROP COLUMN IF EXISTS generation_method;
