-- Up Migration
--
-- "Business contact verification depth". Confirmed by audit before writing
-- this migration: this codebase already has real, separate building blocks
-- for contact verification —
--   - hunterEmailVerification.ts's CombinedVerificationStatus (email
--     deliverability: valid/invalid/risky/accept_all/unknown/not_verified/
--     provider_error)
--   - phoneVerification.ts's PhoneVerificationResult (format/carrier phone
--     checks, a separate, uncombined system from email)
--   - contactFreshness.ts's ContactFreshness (staleness of the last
--     verification)
--   - decision_maker_cache.contacts[].roleClassification
--     (746_add_role_classification_to_decision_maker_cache.sql — role
--     relevance of a candidate's title)
-- — but confirmed via grep: NOTHING anywhere checks whether a discovered
-- email actually plausibly corresponds to the SPECIFIC person's name
-- (identity correspondence) or to the organization's own verified domain
-- (domain correspondence). A syntactically-valid, SMTP-deliverable email at
-- the wrong domain, or at the right domain but for a name that doesn't
-- match the local-part pattern at all, was previously indistinguishable
-- from a genuinely-confirmed decision-maker contact.
--
-- contact_correspondence_evidence is a NEW, append-only evidence ledger
-- (same pattern as organization_verification_evidence,
-- 741_create_organization_verification_evidence.sql) — one row per
-- correspondence check run against one discovered_contacts row. It does
-- NOT replace or duplicate any of the systems above; it composes them
-- (apps/api/src/lib/contactCorrespondenceVerification.ts) and persists
-- their combined verdict as REAL, SEPARATE, QUERYABLE columns — never
-- collapsed into one opaque score, so a caller can tell exactly which
-- dimension passed/failed/is unknown:
--
--   identity_confidence      - does the email's local-part plausibly
--                               derive from the contact's actual name
--                               (plausible/implausible/unknown — never a
--                               boolean dressed up as certainty)
--   domain_correspondence     - does the email's domain match the
--                               organization's own normalized domain
--                               (match/mismatch/unknown)
--   employment_confidence     - anti-inflation rule: only a genuinely
--                               positive, non-stale verification counts
--                               (confirmed/unconfirmed/unknown) — an
--                               accept-all mail-server result or a
--                               format-only phone check must NEVER count
--                               as positive employment evidence
--   role_relevance_status     - decision_maker/influencer/
--                               department_contact/unrelated_employee/
--                               unknown, read defensively from
--                               decision_maker_cache.contacts[].roleClassification
--                               when present (never assumed/fabricated if
--                               absent)
--   email_validity            - CombinedVerificationStatus, folded onto the
--                               shared verified/invalid/risky/unknown
--                               reporting vocabulary (this migration's #3
--                               requirement)
--   phone_validity             - phoneVerification.ts's result, folded onto
--                               the SAME verified/invalid/risky/unknown
--                               vocabulary even though phone's underlying
--                               checks are entirely separate from email's
--   contact_freshness_days     - contactFreshness.ts's daysSinceVerified at
--                               the time of this check, null if never
--                               verified
--   evidence                  - the full structured evidence object (every
--                               intermediate computation — candidate
--                               local-part patterns tried, the freshness
--                               object, the role-relevance lookup, the raw
--                               phone/email verification results) so a
--                               reviewer can see exactly why a verdict was
--                               reached, never just the verdict itself.
--
-- Append-only (no update/upsert) so a contact's correspondence history is
-- fully auditable over time, same rationale as organization_verification_evidence.
CREATE TABLE contact_correspondence_evidence (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  project_id              uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  contact_id              uuid NOT NULL REFERENCES discovered_contacts (id) ON DELETE CASCADE,
  organization_id         uuid NOT NULL REFERENCES discovered_organizations (id) ON DELETE CASCADE,
  identity_confidence     text NOT NULL CHECK (identity_confidence IN ('plausible', 'implausible', 'unknown')),
  domain_correspondence   text NOT NULL CHECK (domain_correspondence IN ('match', 'mismatch', 'unknown')),
  employment_confidence   text NOT NULL CHECK (employment_confidence IN ('confirmed', 'unconfirmed', 'unknown')),
  role_relevance_status   text NOT NULL CHECK (role_relevance_status IN (
                            'decision_maker', 'influencer', 'department_contact', 'unrelated_employee', 'unknown'
                          )),
  email_validity          text NOT NULL CHECK (email_validity IN ('verified', 'invalid', 'risky', 'unknown')),
  phone_validity          text NOT NULL CHECK (phone_validity IN ('verified', 'invalid', 'risky', 'unknown')),
  contact_freshness_days  integer,
  evidence                jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at              timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_contact_correspondence_evidence_contact ON contact_correspondence_evidence (contact_id, created_at DESC);
CREATE INDEX idx_contact_correspondence_evidence_organization ON contact_correspondence_evidence (organization_id, created_at DESC);
CREATE INDEX idx_contact_correspondence_evidence_tenant_project ON contact_correspondence_evidence (tenant_id, project_id);

ALTER TABLE contact_correspondence_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE contact_correspondence_evidence FORCE ROW LEVEL SECURITY;

-- RLS gotcha (see 651_fix_rls_empty_string_guc.sql / 744_fix_rls_empty_string_guc_regressions.sql):
-- a pooled connection's app.current_tenant_id GUC reverts to the EMPTY
-- STRING '' (not NULL) after the transaction that first SET LOCAL's it
-- commits/rolls back. Comparing '' directly against a uuid column throws
-- 22P02 rather than cleanly denying access, so every policy here wraps the
-- GUC read in NULLIF(..., '') before the ::uuid cast.
CREATE POLICY contact_correspondence_evidence_isolation ON contact_correspondence_evidence
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- Down Migration

DROP POLICY IF EXISTS contact_correspondence_evidence_isolation ON contact_correspondence_evidence;
DROP TABLE IF EXISTS contact_correspondence_evidence;
