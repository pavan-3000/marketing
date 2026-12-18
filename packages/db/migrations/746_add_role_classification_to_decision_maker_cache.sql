-- Up Migration
--
-- "Decision-maker role relevance" classification (Prospect Intelligence
-- Pipeline follow-on). decisionMakerIdentification.ts already has a real,
-- working numeric title-relevance scorer (scoreTitleAgainstRole /
-- rankDecisionMakersByRelevance) that ranks a contact's title against a
-- tenant's ICP decision_maker_titles — but the outcome was only ever a bare
-- number, never persisted, and never collapsed into a discrete,
-- product-facing category. decision_maker_cache.contacts (269_create_
-- decision_maker_cache.sql) stores candidates as a flat jsonb array with no
-- structured role-classification field at all (confirmed by audit).
--
-- This migration does NOT replace that jsonb array or introduce a second
-- source of truth for contact data — the full per-contact detail
-- (classification category + grounded reason + score + matched target role)
-- is embedded directly into each contact object already inside the existing
-- `contacts` jsonb column (classifyDecisionMakerCandidates in
-- decisionMakerIdentification.ts attaches a `roleClassification` field per
-- contact before persistence) — additive, no existing field removed or
-- renamed, so every existing reader of decision_maker_cache.contacts keeps
-- working unchanged.
--
-- What IS new here are two summary columns promoted onto the cache row
-- itself: the single BEST classification across all cached contacts for
-- this organization (priority order decision_maker > influencer >
-- department_contact > unrelated_employee > unknown — see
-- summarizeBestClassification). These are a deliberate denormalization,
-- justified the same way website_status/verification_state coexist on
-- discovered_organizations (741_create_organization_verification_evidence.sql):
-- a derived, UI/qualification-facing summary field that can be filtered and
-- indexed with plain SQL (`WHERE best_contact_classification =
-- 'decision_maker'`) without every caller needing to parse/iterate the
-- jsonb array just to answer "is there at least one real decision-maker
-- here". Nullable because a row with contacts = '[]' (not_configured /
-- no_result) legitimately has no classification yet.
ALTER TABLE decision_maker_cache
  ADD COLUMN best_contact_classification text
    CHECK (best_contact_classification IN (
      'decision_maker', 'influencer', 'department_contact', 'unrelated_employee', 'unknown'
    )),
  ADD COLUMN best_contact_classification_reason text;

CREATE INDEX idx_decision_maker_cache_best_contact_classification
  ON decision_maker_cache (best_contact_classification);

-- Down Migration

DROP INDEX IF EXISTS idx_decision_maker_cache_best_contact_classification;
ALTER TABLE decision_maker_cache
  DROP COLUMN IF EXISTS best_contact_classification,
  DROP COLUMN IF EXISTS best_contact_classification_reason;
