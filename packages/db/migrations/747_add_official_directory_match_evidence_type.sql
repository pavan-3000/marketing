-- Up Migration
--
-- Additive-only extension of organization_verification_evidence
-- (741_create_organization_verification_evidence.sql), for the new
-- "official directory corroboration" evidence producer
-- (apps/api/src/lib/officialDirectorySource.ts + aisheDirectoryConnector.ts
-- + educationDirectoryEvidence.ts). This does NOT add a new table, does NOT
-- change companyVerification.ts's state-transition logic, and does NOT
-- touch any existing row or existing evidence_type value — it only widens
-- the evidence_type CHECK constraint with one more allowed value so a match
-- against a real, independently-published official institutional directory
-- (e.g. AISHE's Higher Education Directory, republished with an OGL licence
-- via the Government of India's AIKosh dataset platform) can be recorded as
-- an additional, corroborating evidence row the existing verification state
-- machine in companyVerification.ts can read alongside its own crawl-derived
-- evidence — never as a standalone "verified" shortcut.
--
-- Research note (see this task's final report for full detail): of the
-- three sources investigated (AISHE, UGC, AICTE), only AISHE was found to
-- have a real, officially-published, structured directory dataset with a
-- stated open licence. UGC's and AICTE's own public-facing tools are
-- client-side-rendered pages with no documented public API and no bulk
-- download path, so no connector was built for them; this migration adds
-- only the one evidence_type value needed for the AISHE connector, not
-- separate values per source, since `source_provider` (already a free-text
-- column on this table) is what distinguishes which directory produced a
-- given row.

ALTER TABLE organization_verification_evidence
  DROP CONSTRAINT organization_verification_evidence_evidence_type_check;

ALTER TABLE organization_verification_evidence
  ADD CONSTRAINT organization_verification_evidence_evidence_type_check
  CHECK (evidence_type IN (
    'name_domain_match', 'official_site_crawl', 'parked_domain_check',
    'redirect_check', 'dead_domain_check', 'duplicate_candidate',
    'reverification_attempt', 'official_directory_match'
  ));

-- Down Migration

ALTER TABLE organization_verification_evidence
  DROP CONSTRAINT organization_verification_evidence_evidence_type_check;

ALTER TABLE organization_verification_evidence
  ADD CONSTRAINT organization_verification_evidence_evidence_type_check
  CHECK (evidence_type IN (
    'name_domain_match', 'official_site_crawl', 'parked_domain_check',
    'redirect_check', 'dead_domain_check', 'duplicate_candidate',
    'reverification_attempt'
  ));
