-- Up Migration
--
-- Phase 3 scoped-down Part 1: "Company Verification Evidence Model".
-- IMPORTANT PRE-EXISTING CONTEXT (confirmed by audit before writing this
-- migration, not assumed): this codebase ALREADY has a real verification
-- subsystem from an earlier "Prospect Intelligence Pipeline" sprint —
-- company_verifications (720_create_prospect_pipeline_tables.sql, an
-- append-only log of real Crawl4AI crawl ATTEMPTS against an organization's
-- own domain) and discovered_organizations.website_status (tri-state,
-- 723_add_website_classification_to_discovered_organizations.sql), both
-- driven by apps/worker/src/agents/companyVerification.ts. That subsystem
-- already does real SSRF-guarded crawling, real identity-vs-crawled-content
-- checks, and already refuses to fabricate "verified" from the absence of
-- evidence. This migration does NOT duplicate it with a second
-- crawl-attempt log — it adds the two things audited and confirmed genuinely
-- missing:
--
--   1. A granular, reusable EVIDENCE ledger (one row per individual signal
--      considered, not per crawl attempt) that company_verifications' shape
--      cannot express: a single crawl attempt yields several independent
--      evidence items (name/domain correspondence, parked-domain scan,
--      redirect-to-different-domain check, duplicate-candidate name
--      similarity) that deserve their own type/confidence/rejection_reason
--      rather than being flattened into one jsonb blob. Also doubles as the
--      home for duplicate/alternate-name resolution evidence (spec item 5),
--      which has no natural home in company_verifications at all (it isn't
--      a crawl attempt).
--
--   2. A real, honest 7-state verification lifecycle on
--      discovered_organizations itself. website_status's tri-state
--      (verified/unverified/unavailable) collapses "never checked",
--      "checked and failed", "checked and ambiguous", and "a transient
--      recheck failure" into a single 'unverified' bucket — which is
--      exactly how company_verification.ts's pre-existing mirroring logic
--      could silently flip a previously-verified org back to 'unverified'
--      on nothing more than a transient crawl4ai outage (confirmed live by
--      reading that code before this migration: the UPDATE ran
--      unconditionally whenever outcome.status !== 'not_configured', with
--      no read of the organization's prior state at all). verification_state
--      is additive — website_status/source_confidence/status are UNCHANGED
--      and every existing consumer of them keeps working exactly as before.
--
-- Reconciling with the existing confidence signals (deliberate, not
-- accidental overlap):
--   - source_confidence (268_add_prospect_discovery_fields.sql) answers "how
--     was this ORGANIZATION ROW sourced" (a real connector listing vs. a
--     human-entered guess) — unrelated to whether its website has been
--     verified. Left untouched.
--   - website_status answers "is the recorded domain currently believed to
--     represent this org's official site" — a derived, UI-facing tri-state
--     read by Lead Intelligence/Qualified Leads/Data Confidence scoring per
--     723's own comment. Left untouched in shape; the never-downgrade fix
--     changes its UPDATE logic, not its values or any reader of it.
--   - verification_state (new) is the authoritative, evidence-backed state
--     machine company_verification.ts now manages, with real transition
--     rules (never regress 'verified' on a transient failure). It is the
--     new source of truth for "is this organization verified" going
--     forward; website_status keeps being written (unchanged consumers),
--     derived FROM the same transition decision.

ALTER TABLE discovered_organizations
  ADD COLUMN verification_state text NOT NULL DEFAULT 'discovered'
    CHECK (verification_state IN (
      'discovered', 'pending_verification', 'verified', 'needs_review',
      'rejected', 'verification_failed', 'reverification_required'
    ));

-- Backfill from the existing, real signals — never guessed beyond what
-- those columns already recorded:
UPDATE discovered_organizations SET verification_state = 'rejected' WHERE status = 'rejected';
UPDATE discovered_organizations SET verification_state = 'needs_review' WHERE status = 'needs_review' AND verification_state = 'discovered';
UPDATE discovered_organizations SET verification_state = 'verified' WHERE website_status = 'verified' AND verification_state = 'discovered';
UPDATE discovered_organizations SET verification_state = 'pending_verification' WHERE website_status = 'unverified' AND verification_state = 'discovered';
-- website_status = 'unavailable' (no domain at all) correctly stays
-- 'discovered' — nothing to verify yet.

CREATE INDEX idx_discovered_organizations_verification_state ON discovered_organizations (verification_state);

-- organization_verification_evidence: append-only, one row per individual
-- evidence item (never per crawl attempt — that's company_verifications'
-- job). Never fabricated: every row must come from a real fetch/check
-- (ssrfGuard + crawl4aiClient/websiteCrawler, or a real dedup.ts comparison
-- run against real rows) — see apps/worker/src/agents/companyVerification.ts
-- and apps/api/src/lib/discoveryRun.ts for the only writers.
CREATE TABLE organization_verification_evidence (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  project_id          uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  organization_id     uuid NOT NULL REFERENCES discovered_organizations (id) ON DELETE CASCADE,
  evidence_type       text NOT NULL CHECK (evidence_type IN (
                        'name_domain_match', 'official_site_crawl', 'parked_domain_check',
                        'redirect_check', 'dead_domain_check', 'duplicate_candidate',
                        'reverification_attempt'
                      )),
  evidence_url        text,
  source_provider     text NOT NULL,
  extracted_claim      text,
  evidence_snippet     text,
  verification_result  text NOT NULL CHECK (verification_result IN ('supports', 'contradicts', 'inconclusive', 'failed_attempt')),
  confidence           text NOT NULL CHECK (confidence IN ('high', 'medium', 'low')),
  rejection_reason     text,
  first_seen_at        timestamptz NOT NULL DEFAULT now(),
  last_verified_at      timestamptz NOT NULL DEFAULT now(),
  created_at           timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_organization_verification_evidence_organization ON organization_verification_evidence (organization_id, last_verified_at DESC);
CREATE INDEX idx_organization_verification_evidence_tenant_project ON organization_verification_evidence (tenant_id, project_id);

ALTER TABLE organization_verification_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_verification_evidence FORCE ROW LEVEL SECURITY;

CREATE POLICY organization_verification_evidence_isolation ON organization_verification_evidence
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- Down Migration

DROP POLICY IF EXISTS organization_verification_evidence_isolation ON organization_verification_evidence;
DROP TABLE IF EXISTS organization_verification_evidence;
DROP INDEX IF EXISTS idx_discovered_organizations_verification_state;
ALTER TABLE discovered_organizations DROP COLUMN IF EXISTS verification_state;
