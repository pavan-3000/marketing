/**
 * Centralized lead qualification service (Stage 5 spec, Part 4).
 *
 * Implements the spec's strict, literal 3-requirement "qualified lead"
 * definition against REAL existing data only — never fabricates a company,
 * decision-maker, or contact to make a row pass:
 *
 *   1. Verified company    — the discovered_organizations row itself was
 *                             confirmed by a real source (source_confidence
 *                             = 'verified', from 268_add_prospect_discovery_fields.sql)
 *                             AND has a real domain (a name-only listing
 *                             with no domain cannot be independently
 *                             verified as a real, reachable company).
 *   2. Relevant decision-maker — decision_maker_cache (269_create_decision_maker_cache.sql)
 *                             has a 'found' outcome with at least one real
 *                             candidate for this organization. "Relevant"
 *                             piggybacks on the existing decision-maker
 *                             waterfall's own title filtering
 *                             (apolloDecisionMakerProvider.ts's
 *                             DEFAULT_DECISION_MAKER_TITLES / resolved ICP
 *                             title list) rather than re-implementing title
 *                             matching here — a provider that found
 *                             candidates already found them against that
 *                             title list.
 *   3. Usable verified contact — a real, reachable way to contact one of
 *                             those people: either a discovered_contacts row
 *                             for this organization with
 *                             verification_status = 'verified' and a real
 *                             email or phone, OR a decision-maker candidate
 *                             from check 2 whose sourceConfidence is
 *                             'verified' and which carries an email or
 *                             phone. ('inferred'/'unconfirmed' candidates
 *                             and unverified/risky/invalid contacts do not
 *                             count — an unverified email is not a "usable
 *                             verified contact".)
 *
 * All three must pass for a row to qualify — this is an AND, not a score
 * threshold (lead_scores.total_score, scoreLead.ts, is a separate,
 * pre-existing 0-100 continuous rubric score and is NOT reused as a
 * substitute for this binary gate, per the spec's own instruction that
 * there is no existing "fit" enum to reuse).
 *
 * Idempotent: evaluateLeadQualification always UPSERTs into qualified_leads
 * keyed on organization_id (see 718_create_qualified_leads.sql's unique
 * index) — re-running it for the same organization (e.g. a retried weekly
 * scheduler tick) updates the existing row in place, it never creates a
 * duplicate qualified lead.
 */

import type pg from "pg";
import { isKnownListingHost } from "@devlaunch/agent-sdk";
import { getLocalPartAndDomain } from "./emailVerification.js";

export interface QualificationCheck {
  passed: boolean;
  reason: string;
}

export interface QualificationResult {
  organizationId: string;
  qualified: boolean;
  status: "qualified" | "disqualified";
  companyVerified: QualificationCheck;
  decisionMakerFound: QualificationCheck;
  contactUsable: QualificationCheck;
  evidence: Record<string, unknown>;
}

interface OrganizationRow {
  id: string;
  tenant_id: string;
  project_id: string;
  name: string;
  domain: string | null;
  source_confidence: "verified" | "inferred" | "unconfirmed";
  /** 741_create_organization_verification_evidence.sql's real, evidence-
   * backed lifecycle state — distinct from (and more trustworthy than)
   * source_confidence, which only reflects "a real connector listed this
   * ORGANIZATION" and is unconditionally 'verified' for every connector-
   * sourced row regardless of whether its domain was ever independently
   * confirmed. See checkCompanyVerified's doc comment below. */
  verification_state:
    | "discovered"
    | "pending_verification"
    | "verified"
    | "needs_review"
    | "rejected"
    | "verification_failed"
    | "reverification_required";
}

interface DecisionMakerCacheRow {
  status: "found" | "not_configured" | "no_result";
  provider: string | null;
  contacts: Array<{
    name: string;
    title: string | null;
    email: string | null;
    phone: string | null;
    sourceConfidence: "verified" | "inferred" | "unconfirmed";
    /** 746_add_role_classification_to_decision_maker_cache.sql /
     * decisionMakerIdentification.ts#classifyDecisionMakerCandidates —
     * optional only because rows cached before that migration shipped have
     * no classification attached yet. */
    roleClassification?: { category: string; reason: string };
  }>;
  /** 746_add_role_classification_to_decision_maker_cache.sql's cheap summary
   * column — the single best classification across `contacts`, when any
   * contact has one. */
  best_contact_classification: string | null;
  best_contact_classification_reason: string | null;
}

interface DiscoveredContactRow {
  id: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  verification_status: "verified" | "unverified" | "role_based" | "risky" | "invalid";
}

/**
 * Company-identity-resolution P0 fix (docs/PROSPECT_DISCOVERY_PRODUCTION_
 * READINESS.md §8a): a live promotion test found a real Yelp LISTING page
 * ("Intero Restaurant - Austin, TX") had its `domain` recorded as
 * `yelp.com` — Yelp is real discovery evidence the restaurant exists, never
 * the restaurant's own official website. The old version of this check
 * only verified "a real connector listed this ORGANIZATION" + "a domain
 * string is present", neither of which says anything about whether that
 * domain is actually the organization's own site rather than a directory/
 * review-aggregator/social-media host. Two independent layers now guard
 * against this, so a historical row created before either protection
 * existed (like Intero's) is still caught even though it predates both:
 *   1. `isKnownListingHost(org.domain)` — the same directory/social host
 *      list discovery connectors use (sourceClassification.ts) to decide
 *      whether a *source URL* can become an org's domain, reused here as a
 *      final check on the domain actually on record, regardless of how or
 *      when it got there.
 *   2. `org.verification_state === 'verified'` — the real, evidence-backed
 *      state companyVerification.ts (Crawl4AI-based crawl + evidence
 *      ledger, organization_verification_evidence) actually manages.
 *      source_confidence is NOT a substitute for this: it is hardcoded to
 *      'verified' for every connector-sourced row at discovery time
 *      (discoveryRun.ts persistDiscoveryResult), before any real identity
 *      check has run. Requiring verification_state too means "a reachable
 *      source page alone is not proof of company identity" (spec) —
 *      an organization only passes once real crawl evidence has actually
 *      confirmed it, not merely because it was discovered.
 */
function checkCompanyVerified(org: OrganizationRow): QualificationCheck {
  if (org.source_confidence !== "verified") {
    return {
      passed: false,
      reason: `Company source_confidence is "${org.source_confidence}", not "verified" — this organization was not confirmed by a real connector/provider.`,
    };
  }
  if (!org.domain) {
    return {
      passed: false,
      reason: "Company has no domain on record — a name-only listing cannot be independently verified as a real, reachable company.",
    };
  }
  if (isKnownListingHost(org.domain)) {
    return {
      passed: false,
      reason: `Domain "${org.domain}" is a known third-party directory/listing/review-aggregator or social-media host, not an organization's own official website — it is real evidence the organization exists, never proof of the organization's own identity.`,
    };
  }
  if (org.verification_state !== "verified") {
    return {
      passed: false,
      reason: `Company identity has not been independently confirmed yet (verification_state = "${org.verification_state}") — a domain being present and reachable is not, by itself, proof of company identity. Real crawl-based verification evidence is required.`,
    };
  }
  return { passed: true, reason: `Company "${org.name}" (${org.domain}) was confirmed by a real source, has a verifiable domain, and independent verification evidence supports its identity.` };
}

/** True when a candidate's email (if any) belongs to a known third-party
 * directory/listing/social-media host — i.e. the candidate is plausibly an
 * employee of the DIRECTORY/data source itself, not the target
 * organization. The live P0 bug this guards against: Hunter's domain-search
 * against a wrongly-recorded `yelp.com` organization domain returned a real
 * Yelp employee ("Ryan Nemetz, Partner Sales Manager", rnemetz@yelp.com) as
 * a "decision-maker" for a restaurant Yelp merely reviews. */
function isListingHostContact(c: { email: string | null }): boolean {
  if (!c.email) return false;
  const parts = getLocalPartAndDomain(c.email);
  return parts !== null && isKnownListingHost(parts.domain);
}

/**
 * Company-identity-resolution P0 fix, decision-maker leg (requirement 4):
 * "Do not allow influencer-tier classification alone to satisfy
 * decision-maker qualification unless the person also meets the actual
 * decision-authority requirement." The live Yelp case passed this check
 * before this fix purely because `cache.contacts.length > 0` — classified
 * `influencer` (score 30 vs "General Manager") but never actually gated on
 * that classification. Two independent tightenings now apply:
 *   1. A candidate whose email belongs to a known directory/social host is
 *      never eligible at all, regardless of title/classification — they
 *      are not associated with the resolved organization, they're
 *      associated with the directory.
 *   2. Among the remaining candidates, when ANY of them carries a
 *      decisionMakerIdentification.ts roleClassification (746_add_role_
 *      classification_to_decision_maker_cache.sql; every contact gets one
 *      going forward), at least one must be classified 'decision_maker' —
 *      'influencer'/'department_contact'/'unrelated_employee'/'unknown'
 *      alone no longer satisfies this requirement. A cache row with NO
 *      classified contacts at all (cached before that migration shipped)
 *      falls back to the original "any relevant candidate" behavior rather
 *      than being incorrectly penalized for legacy data shape.
 */
function checkDecisionMakerFound(cache: DecisionMakerCacheRow | null): QualificationCheck {
  if (!cache) {
    return { passed: false, reason: "No decision-maker lookup has run for this organization yet." };
  }
  if (cache.status === "not_configured") {
    return {
      passed: false,
      reason: "No decision-maker data provider is configured (or credentialed for this tenant) — nothing was actually consulted. (not_configured)",
    };
  }
  if (cache.status === "no_result" || cache.contacts.length === 0) {
    return { passed: false, reason: "A real decision-maker provider looked and found no relevant contacts at this organization." };
  }

  const associatedContacts = cache.contacts.filter((c) => !isListingHostContact(c));
  if (associatedContacts.length === 0) {
    return {
      passed: false,
      reason: "Every candidate contact found for this organization belongs to a known third-party directory/listing/social-media domain (e.g. an employee of the directory site itself), not the organization being evaluated.",
    };
  }

  const classifiedContacts = associatedContacts.filter((c) => c.roleClassification !== undefined);
  if (classifiedContacts.length > 0) {
    const decisionMakers = classifiedContacts.filter((c) => c.roleClassification?.category === "decision_maker");
    if (decisionMakers.length === 0) {
      return {
        passed: false,
        reason: `${classifiedContacts.length} organization-associated candidate(s) found, but none hold confirmed decision-making authority — best classification: ${cache.best_contact_classification ?? "influencer/department_contact/unrelated_employee"} (${cache.best_contact_classification_reason ?? "no reason recorded"}). An influencer-tier or weaker match alone does not satisfy this requirement.`,
      };
    }
    return {
      passed: true,
      reason: `${decisionMakers.length} decision-maker-classified candidate(s) found via ${cache.provider ?? "a configured provider"}. Best-classified contact: ${cache.best_contact_classification} (${cache.best_contact_classification_reason ?? "no reason recorded"}).`,
    };
  }

  // Legacy fallback: no contact in this cache row carries any
  // roleClassification at all (pre-746 cache row) — preserve the original
  // "any relevant, organization-associated candidate" behavior rather than
  // penalizing data cached before classification existed.
  return {
    passed: true,
    reason: `${associatedContacts.length} relevant decision-maker candidate(s) found via ${cache.provider ?? "a configured provider"}.`,
  };
}

/**
 * Contact-correspondence wiring (docs/PROSPECT_DISCOVERY_PRODUCTION_
 * READINESS.md's own §7 gap): contactCorrespondenceVerification.ts computes
 * and persists (via weeklyDiscoveryCron.ts, append-only) whether a contact's
 * verified email's DOMAIN actually matches the organization's own domain —
 * but until now nothing downstream ever read it back. A syntactically-valid,
 * SMTP-verified email at the WRONG domain (e.g. a personal gmail.com address
 * for someone who supposedly works at the target organization) passed
 * `verification_status = 'verified'` here with zero regard for domain
 * correspondence. This reads the latest contact_correspondence_evidence row
 * per contact (DISTINCT ON ... ORDER BY created_at DESC) and excludes any
 * contact whose latest check found `domain_correspondence = 'mismatch'` —
 * "unknown" (no evidence row yet, or domain correspondence couldn't be
 * computed) is NOT treated as a disqualifier, only a confirmed mismatch is.
 */
async function loadMismatchedContactIds(
  tenantDb: Pick<pg.PoolClient, "query">,
  tenantId: string,
  organizationId: string,
): Promise<Set<string>> {
  const result = await tenantDb.query<{ contact_id: string; domain_correspondence: string }>(
    `SELECT DISTINCT ON (contact_id) contact_id, domain_correspondence
     FROM contact_correspondence_evidence
     WHERE tenant_id = $1 AND organization_id = $2
     ORDER BY contact_id, created_at DESC`,
    [tenantId, organizationId],
  );
  return new Set(result.rows.filter((r) => r.domain_correspondence === "mismatch").map((r) => r.contact_id));
}

async function checkContactUsable(
  tenantDb: Pick<pg.PoolClient, "query">,
  tenantId: string,
  organizationId: string,
  cache: DecisionMakerCacheRow | null,
  discoveredContacts: DiscoveredContactRow[],
): Promise<QualificationCheck> {
  const mismatchedContactIds = await loadMismatchedContactIds(tenantDb, tenantId, organizationId);

  // Company-identity-resolution P0 fix: a "verified" contact whose email
  // belongs to a directory/social-media host is not a usable business
  // contact for the organization being qualified — same isListingHostContact
  // guard as checkDecisionMakerFound, applied here too since this check is
  // an independent path to "pass" (a discovered_contacts row never touches
  // decision_maker_cache at all).
  const verifiedDiscoveredContact = discoveredContacts.find(
    (c) =>
      c.verification_status === "verified" &&
      (c.email || c.phone) &&
      !isListingHostContact(c) &&
      !mismatchedContactIds.has(c.id),
  );
  if (verifiedDiscoveredContact) {
    return {
      passed: true,
      reason: `A verified contact (${verifiedDiscoveredContact.name ?? verifiedDiscoveredContact.email ?? verifiedDiscoveredContact.phone}) is on file with a verified email or phone.`,
    };
  }

  const verifiedCandidate = (cache?.contacts ?? []).find(
    (c) => c.sourceConfidence === "verified" && (c.email || c.phone) && !isListingHostContact(c),
  );
  if (verifiedCandidate) {
    return {
      passed: true,
      reason: `A provider-verified decision-maker candidate (${verifiedCandidate.name}) has a usable email or phone.`,
    };
  }

  const onlyMismatchedCandidateExists = discoveredContacts.some(
    (c) => c.verification_status === "verified" && (c.email || c.phone) && !isListingHostContact(c) && mismatchedContactIds.has(c.id),
  );
  if (onlyMismatchedCandidateExists) {
    return {
      passed: false,
      reason:
        "The only verified contact on file has an email whose domain does not match this organization's own domain " +
        "(contact-correspondence evidence found a mismatch) — a deliverable, syntactically-valid email is not " +
        "sufficient when it plausibly belongs to a different organization.",
    };
  }

  return {
    passed: false,
    reason: "No verified, reachable contact (verified email or phone) exists for this organization yet — only unverified or inferred contact data, if any.",
  };
}

/**
 * Evaluates one discovered_organizations row against the 3-requirement
 * definition and idempotently upserts the outcome into qualified_leads.
 * Must be called with a tenant-scoped client (req.tenantDb / withTenantContext)
 * so the RLS policy on qualified_leads itself enforces tenant isolation.
 */
export async function evaluateLeadQualification(
  tenantDb: Pick<pg.PoolClient, "query">,
  tenantId: string,
  projectId: string,
  organizationId: string,
  icpProfileId?: string | null,
): Promise<QualificationResult> {
  const orgResult = await tenantDb.query<OrganizationRow>(
    `SELECT id, tenant_id, project_id, name, domain, source_confidence, verification_state
     FROM discovered_organizations WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
    [organizationId, tenantId, projectId],
  );
  if (orgResult.rowCount === 0) {
    throw new Error(`discovered_organizations row ${organizationId} not found for this tenant/project`);
  }
  const org = orgResult.rows[0];

  const cacheResult = await tenantDb.query<DecisionMakerCacheRow>(
    `SELECT status, provider, contacts, best_contact_classification, best_contact_classification_reason
     FROM decision_maker_cache WHERE organization_id = $1 AND tenant_id = $2`,
    [organizationId, tenantId],
  );
  const cache = cacheResult.rows[0] ?? null;

  const contactsResult = await tenantDb.query<DiscoveredContactRow>(
    `SELECT id, name, email, phone, verification_status FROM discovered_contacts WHERE organization_id = $1 AND tenant_id = $2`,
    [organizationId, tenantId],
  );

  const companyVerified = checkCompanyVerified(org);
  const decisionMakerFound = checkDecisionMakerFound(cache);
  const contactUsable = await checkContactUsable(tenantDb, tenantId, organizationId, cache, contactsResult.rows);

  const qualified = companyVerified.passed && decisionMakerFound.passed && contactUsable.passed;
  const status: "qualified" | "disqualified" = qualified ? "qualified" : "disqualified";

  const evidence = {
    organizationName: org.name,
    domain: org.domain,
    decisionMakerProvider: cache?.provider ?? null,
    decisionMakerCandidateCount: cache?.contacts.length ?? 0,
    discoveredContactCount: contactsResult.rowCount ?? 0,
  };

  // Sprint 1.7 Workstream 4: "Do not downgrade a previously qualified lead
  // merely because a later run has incomplete evidence." A row already
  // 'qualified' or 'promoted' is never silently flipped back to
  // 'disqualified' by a later re-run whose checks simply found LESS (a
  // decision-maker provider rate-limited, a contact lookup timed out,
  // etc.) — the same "never downgrade on a worse later attempt" principle
  // discoveryRun.ts's decision-maker cache already applies. This run's own
  // (possibly worse) findings are still captured, under
  // evidence.lastReevaluationAttempt, rather than discarded — the audit
  // trail survives even when the row itself is protected. A row can still
  // be re-qualified normally (EXCLUDED.status = 'qualified' always wins);
  // only a flip to 'disqualified' is guarded.
  const preserveCondition = `(qualified_leads.status IN ('promoted', 'qualified') AND EXCLUDED.status = 'disqualified')`;

  const upsertResult = await tenantDb.query<{
    status: "pending" | "qualified" | "disqualified" | "promoted";
    company_verified: boolean;
    company_reason: string;
    decision_maker_found: boolean;
    decision_maker_reason: string;
    contact_usable: boolean;
    contact_reason: string;
    evidence: Record<string, unknown>;
  }>(
    `INSERT INTO qualified_leads
       (tenant_id, project_id, organization_id, icp_profile_id, status,
        company_verified, company_reason, decision_maker_found, decision_maker_reason,
        contact_usable, contact_reason, evidence, evaluated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, now())
     ON CONFLICT (organization_id) DO UPDATE SET
       icp_profile_id = EXCLUDED.icp_profile_id,
       status = CASE WHEN ${preserveCondition} THEN qualified_leads.status ELSE EXCLUDED.status END,
       company_verified = CASE WHEN ${preserveCondition} THEN qualified_leads.company_verified ELSE EXCLUDED.company_verified END,
       company_reason = CASE WHEN ${preserveCondition} THEN qualified_leads.company_reason ELSE EXCLUDED.company_reason END,
       decision_maker_found = CASE WHEN ${preserveCondition} THEN qualified_leads.decision_maker_found ELSE EXCLUDED.decision_maker_found END,
       decision_maker_reason = CASE WHEN ${preserveCondition} THEN qualified_leads.decision_maker_reason ELSE EXCLUDED.decision_maker_reason END,
       contact_usable = CASE WHEN ${preserveCondition} THEN qualified_leads.contact_usable ELSE EXCLUDED.contact_usable END,
       contact_reason = CASE WHEN ${preserveCondition} THEN qualified_leads.contact_reason ELSE EXCLUDED.contact_reason END,
       evidence = CASE
         WHEN ${preserveCondition}
           THEN qualified_leads.evidence || jsonb_build_object('lastReevaluationAttempt', EXCLUDED.evidence, 'lastReevaluationAt', now())
         ELSE EXCLUDED.evidence
       END,
       evaluated_at = now()
     RETURNING status, company_verified, company_reason, decision_maker_found, decision_maker_reason, contact_usable, contact_reason, evidence`,
    [
      tenantId,
      projectId,
      organizationId,
      icpProfileId ?? null,
      status,
      companyVerified.passed,
      companyVerified.reason,
      decisionMakerFound.passed,
      decisionMakerFound.reason,
      contactUsable.passed,
      contactUsable.reason,
      JSON.stringify(evidence),
    ],
  );

  // The function's return value always reflects what was actually
  // PERSISTED (which may be the protected prior state, not this run's raw
  // checks) — callers (e.g. the weekly discovery cron's qualifiedCount)
  // must never report a lead as disqualified when the real qualified_leads
  // row still honestly says 'qualified'/'promoted'.
  const persisted = upsertResult.rows[0];
  const persistedStatus = persisted?.status ?? status;

  return {
    organizationId,
    qualified: persistedStatus === "qualified" || persistedStatus === "promoted",
    status: persistedStatus === "promoted" ? "qualified" : (persistedStatus as "qualified" | "disqualified"),
    companyVerified: persisted
      ? { passed: persisted.company_verified, reason: persisted.company_reason }
      : companyVerified,
    decisionMakerFound: persisted
      ? { passed: persisted.decision_maker_found, reason: persisted.decision_maker_reason }
      : decisionMakerFound,
    contactUsable: persisted ? { passed: persisted.contact_usable, reason: persisted.contact_reason } : contactUsable,
    evidence: persisted?.evidence ?? evidence,
  };
}

/**
 * Enrollment/send-time gate — Core Hardening Sprint Priority 1.
 *
 * The 3-condition rule above was real and correctly implemented, but was
 * never actually consulted by the one place that matters: enrolling a lead
 * into an outreach sequence (routes/sequences.ts's POST .../enrollments).
 * That endpoint only ever used leadPromotion.ts's DIFFERENT, score-based
 * `evaluateQualification` (lead_scores.total_score >= threshold) — and only
 * to set send-cadence pacing, never as a gate. A discovered organization
 * could be promoted to a lead (routes/discovery.ts's promoteOrganizationToLead
 * — itself deliberately promotion-without-evaluation-required, unchanged
 * here) and then enrolled into live outreach having never passed company/
 * decision-maker/contact verification at all.
 *
 * This closes that gap without changing promotion or re-litigating the
 * 3-condition rule itself: every lead created from Stage 5 Discovery
 * carries `custom_fields.discoveredOrganizationId` (set by both
 * routes/discovery.ts's promoteOrganizationToLead and the older
 * workflow/stages/leadGeneration.ts agent path) — this function uses that
 * marker to decide whether a lead is "a qualified-prospect enrollment" the
 * gate applies to at all. A lead with no such marker (manual CRM entry,
 * public widget, survey, routes/deals.ts's internal quick-add) was never
 * part of the Stage 5 qualification population and is correctly exempt —
 * the funnel/overview routes already document this exact same population
 * split (qualified_leads is keyed by organization_id, not every lead has
 * one).
 *
 * Gated AND no qualified_leads row at all (promoted without ever being
 * evaluated) is treated as NOT qualified, not exempt — this is the actual
 * bypass this sprint is closing: promotion alone must never be read as
 * "therefore qualified".
 */
export interface LeadQualificationGateResult {
  /** true when this lead originated from Stage 5 Discovery and the gate applies to it at all. */
  gated: boolean;
  /** Always true when `gated` is false (nothing to enforce). */
  qualified: boolean;
  organizationId: string | null;
  status: "pending" | "qualified" | "disqualified" | "promoted" | null;
  /** Populated only when gated && !qualified — the specific failed condition(s), human-readable. */
  reasons: string[];
}

function extractDiscoveredOrganizationId(leadCustomFields: unknown): string | null {
  if (!leadCustomFields || typeof leadCustomFields !== "object") return null;
  const id = (leadCustomFields as Record<string, unknown>).discoveredOrganizationId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

export async function checkLeadQualificationGate(
  tenantDb: Pick<pg.PoolClient, "query">,
  tenantId: string,
  leadCustomFields: unknown,
): Promise<LeadQualificationGateResult> {
  const organizationId = extractDiscoveredOrganizationId(leadCustomFields);
  if (!organizationId) {
    return { gated: false, qualified: true, organizationId: null, status: null, reasons: [] };
  }

  const result = await tenantDb.query<{
    status: "pending" | "qualified" | "disqualified" | "promoted";
    company_verified: boolean;
    company_reason: string;
    decision_maker_found: boolean;
    decision_maker_reason: string;
    contact_usable: boolean;
    contact_reason: string;
  }>(
    `SELECT status, company_verified, company_reason, decision_maker_found, decision_maker_reason, contact_usable, contact_reason
     FROM qualified_leads WHERE organization_id = $1 AND tenant_id = $2`,
    [organizationId, tenantId],
  );

  if (result.rowCount === 0) {
    return {
      gated: true,
      qualified: false,
      organizationId,
      status: null,
      reasons: [
        "This prospect has never been evaluated against the required qualification checks (verified company, relevant decision-maker, usable verified contact).",
      ],
    };
  }

  const row = result.rows[0];
  const qualified = row.status === "qualified" || row.status === "promoted";
  const reasons: string[] = [];
  if (!qualified) {
    if (!row.company_verified) reasons.push(row.company_reason);
    if (!row.decision_maker_found) reasons.push(row.decision_maker_reason);
    if (!row.contact_usable) reasons.push(row.contact_reason);
  }

  return { gated: true, qualified, organizationId, status: row.status, reasons };
}
