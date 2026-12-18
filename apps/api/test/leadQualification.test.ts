import { describe, it, expect, vi, beforeEach } from "vitest";
import { evaluateLeadQualification, checkLeadQualificationGate } from "../src/lib/leadQualification.js";

/**
 * Direct unit tests of the qualification service against a mocked
 * tenant-scoped pg client — same style as discovery.test.ts's pure-function
 * tests (no HTTP layer, no real Postgres). Each test queues exactly the
 * sequence of SELECT/INSERT results evaluateLeadQualification issues:
 *   1. SELECT discovered_organizations
 *   2. SELECT decision_maker_cache
 *   3. SELECT discovered_contacts
 *   4. SELECT contact_correspondence_evidence (latest row per contact_id)
 *   5. INSERT ... ON CONFLICT (the idempotent upsert)
 */

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_ID = "22222222-2222-2222-2222-222222222222";
const ORG_ID = "33333333-3333-3333-3333-333333333333";

function buildTenantDb(responses: unknown[]) {
  const query = vi.fn();
  for (const r of responses) {
    query.mockResolvedValueOnce(r);
  }
  return { query };
}

const VERIFIED_ORG = {
  rowCount: 1,
  rows: [{ id: ORG_ID, tenant_id: TENANT_ID, project_id: PROJECT_ID, name: "Acme Co", domain: "acme.com", source_confidence: "verified", verification_state: "verified" }],
};

const UNVERIFIED_ORG = {
  rowCount: 1,
  rows: [{ id: ORG_ID, tenant_id: TENANT_ID, project_id: PROJECT_ID, name: "Acme Co", domain: "acme.com", source_confidence: "unconfirmed", verification_state: "pending_verification" }],
};

const NO_DOMAIN_ORG = {
  rowCount: 1,
  rows: [{ id: ORG_ID, tenant_id: TENANT_ID, project_id: PROJECT_ID, name: "Acme Co", domain: null, source_confidence: "verified", verification_state: "discovered" }],
};

// Company-identity-resolution P0 fix: a real discovery-sourced organization
// whose recorded `domain` is actually a known third-party directory/
// listing host (the live "Intero Restaurant" / yelp.com bug) — must never
// pass the company-verified check regardless of source_confidence/
// verification_state.
const LISTING_HOST_DOMAIN_ORG = {
  rowCount: 1,
  rows: [{ id: ORG_ID, tenant_id: TENANT_ID, project_id: PROJECT_ID, name: "Intero Restaurant", domain: "yelp.com", source_confidence: "verified", verification_state: "verified" }],
};

// A real, independently-discovered organization whose domain is genuinely
// its own, but which has not yet been crawled/confirmed by
// companyVerification.ts — verification_state is still 'pending_verification'.
const PENDING_VERIFICATION_ORG = {
  rowCount: 1,
  rows: [{ id: ORG_ID, tenant_id: TENANT_ID, project_id: PROJECT_ID, name: "Acme Co", domain: "acme.com", source_confidence: "verified", verification_state: "pending_verification" }],
};

const FOUND_DECISION_MAKER = {
  rowCount: 1,
  rows: [
    {
      status: "found",
      provider: "apollo",
      contacts: [{ name: "Jane Doe", title: "VP Sales", email: "jane@acme.com", phone: null, sourceConfidence: "verified" }],
    },
  ],
};

const NOT_CONFIGURED_DECISION_MAKER = {
  rowCount: 1,
  rows: [{ status: "not_configured", provider: null, contacts: [] }],
};

const NO_RESULT_DECISION_MAKER = {
  rowCount: 1,
  rows: [{ status: "no_result", provider: "apollo", contacts: [] }],
};

const NO_DECISION_MAKER_LOOKUP = { rowCount: 0, rows: [] };

const VERIFIED_CONTACT = {
  rowCount: 1,
  rows: [{ id: "c1", name: "Jane Doe", email: "jane@acme.com", phone: null, verification_status: "verified" }],
};

const UNVERIFIED_CONTACT = {
  rowCount: 1,
  rows: [{ id: "c1", name: "Jane Doe", email: "jane@acme.com", phone: null, verification_status: "unverified" }],
};

const NO_CONTACTS = { rowCount: 0, rows: [] };
const UPSERT_OK = { rowCount: 1, rows: [] };
// checkContactUsable now reads the latest contact_correspondence_evidence
// row per contact (item 4, docs/PROSPECT_DISCOVERY_PRODUCTION_READINESS.md
// §7) before deciding — every test below queues this 4th response (no
// evidence rows = nothing excluded) unless it's specifically testing the
// mismatch-exclusion behavior itself.
const NO_CORRESPONDENCE_EVIDENCE = { rowCount: 0, rows: [] };

/** Same as FOUND_DECISION_MAKER but the candidate is only 'inferred' (a
 * best-guess match, not provider-confirmed) — used to isolate the contact
 * check from the decision-maker-candidate fallback path in tests that mean
 * to test discovered_contacts verification specifically. */
const FOUND_DECISION_MAKER_INFERRED_CONTACT = {
  rowCount: 1,
  rows: [
    {
      status: "found",
      provider: "apollo",
      contacts: [{ name: "Jane Doe", title: "VP Sales", email: "jane@acme.com", phone: null, sourceConfidence: "inferred" }],
    },
  ],
};

describe("evaluateLeadQualification", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("qualifies when all 3 requirements genuinely pass: verified company + found decision-maker + verified contact", async () => {
    const tenantDb = buildTenantDb([VERIFIED_ORG, FOUND_DECISION_MAKER, VERIFIED_CONTACT, NO_CORRESPONDENCE_EVIDENCE, UPSERT_OK]);
    const result = await evaluateLeadQualification(tenantDb as never, TENANT_ID, PROJECT_ID, ORG_ID);

    expect(result.qualified).toBe(true);
    expect(result.status).toBe("qualified");
    expect(result.companyVerified.passed).toBe(true);
    expect(result.decisionMakerFound.passed).toBe(true);
    expect(result.contactUsable.passed).toBe(true);
  });

  it("disqualifies an unverified company (source_confidence != verified) even with everything else present", async () => {
    const tenantDb = buildTenantDb([UNVERIFIED_ORG, FOUND_DECISION_MAKER, VERIFIED_CONTACT, NO_CORRESPONDENCE_EVIDENCE, UPSERT_OK]);
    const result = await evaluateLeadQualification(tenantDb as never, TENANT_ID, PROJECT_ID, ORG_ID);

    expect(result.qualified).toBe(false);
    expect(result.status).toBe("disqualified");
    expect(result.companyVerified.passed).toBe(false);
    expect(result.companyVerified.reason).toMatch(/not "verified"/);
  });

  it("disqualifies a verified company with no domain — a name-only listing can't be independently verified", async () => {
    const tenantDb = buildTenantDb([NO_DOMAIN_ORG, FOUND_DECISION_MAKER, VERIFIED_CONTACT, NO_CORRESPONDENCE_EVIDENCE, UPSERT_OK]);
    const result = await evaluateLeadQualification(tenantDb as never, TENANT_ID, PROJECT_ID, ORG_ID);

    expect(result.companyVerified.passed).toBe(false);
    expect(result.qualified).toBe(false);
  });

  it("honestly reports 'not_configured' decision-maker provider as a failed check, never a fabricated pass", async () => {
    const tenantDb = buildTenantDb([VERIFIED_ORG, NOT_CONFIGURED_DECISION_MAKER, NO_CONTACTS, NO_CORRESPONDENCE_EVIDENCE, UPSERT_OK]);
    const result = await evaluateLeadQualification(tenantDb as never, TENANT_ID, PROJECT_ID, ORG_ID);

    expect(result.decisionMakerFound.passed).toBe(false);
    expect(result.decisionMakerFound.reason).toMatch(/not_configured/);
    expect(result.qualified).toBe(false);
  });

  it("fails the decision-maker check when a provider genuinely ran and found nobody ('no_result')", async () => {
    const tenantDb = buildTenantDb([VERIFIED_ORG, NO_RESULT_DECISION_MAKER, NO_CONTACTS, NO_CORRESPONDENCE_EVIDENCE, UPSERT_OK]);
    const result = await evaluateLeadQualification(tenantDb as never, TENANT_ID, PROJECT_ID, ORG_ID);

    expect(result.decisionMakerFound.passed).toBe(false);
    expect(result.qualified).toBe(false);
  });

  it("fails when no decision-maker lookup has ever run for this organization", async () => {
    const tenantDb = buildTenantDb([VERIFIED_ORG, NO_DECISION_MAKER_LOOKUP, NO_CONTACTS, NO_CORRESPONDENCE_EVIDENCE, UPSERT_OK]);
    const result = await evaluateLeadQualification(tenantDb as never, TENANT_ID, PROJECT_ID, ORG_ID);

    expect(result.decisionMakerFound.passed).toBe(false);
    expect(result.qualified).toBe(false);
  });

  it("fails the contact check when the only contact on file is unverified and the decision-maker candidate is only 'inferred' (not provider-verified)", async () => {
    const tenantDb = buildTenantDb([VERIFIED_ORG, FOUND_DECISION_MAKER_INFERRED_CONTACT, UNVERIFIED_CONTACT, NO_CORRESPONDENCE_EVIDENCE, UPSERT_OK]);
    const result = await evaluateLeadQualification(tenantDb as never, TENANT_ID, PROJECT_ID, ORG_ID);

    expect(result.contactUsable.passed).toBe(false);
    expect(result.qualified).toBe(false);
  });

  it("passes the contact check via a provider-verified decision-maker candidate when no discovered_contacts row exists", async () => {
    const tenantDb = buildTenantDb([VERIFIED_ORG, FOUND_DECISION_MAKER, NO_CONTACTS, NO_CORRESPONDENCE_EVIDENCE, UPSERT_OK]);
    const result = await evaluateLeadQualification(tenantDb as never, TENANT_ID, PROJECT_ID, ORG_ID);

    expect(result.contactUsable.passed).toBe(true);
    expect(result.qualified).toBe(true);
  });

  it("P0 (company identity): disqualifies a 'verified'+domain-present organization whose domain is a known directory/listing host (the live Yelp/Intero bug) — never trusts source_confidence/verification_state alone", async () => {
    const tenantDb = buildTenantDb([LISTING_HOST_DOMAIN_ORG, FOUND_DECISION_MAKER, VERIFIED_CONTACT, NO_CORRESPONDENCE_EVIDENCE, UPSERT_OK]);
    const result = await evaluateLeadQualification(tenantDb as never, TENANT_ID, PROJECT_ID, ORG_ID);

    expect(result.companyVerified.passed).toBe(false);
    expect(result.companyVerified.reason).toMatch(/directory\/listing\/review-aggregator or social-media host/);
    expect(result.qualified).toBe(false);
  });

  it("P0 (company identity): rejects Justdial/Google-Maps domains the same way as Yelp — not a Yelp-specific special case", async () => {
    const justdialOrg = {
      rowCount: 1,
      rows: [{ id: ORG_ID, tenant_id: TENANT_ID, project_id: PROJECT_ID, name: "Some Business", domain: "justdial.com", source_confidence: "verified", verification_state: "verified" }],
    };
    const tenantDb = buildTenantDb([justdialOrg, FOUND_DECISION_MAKER, VERIFIED_CONTACT, NO_CORRESPONDENCE_EVIDENCE, UPSERT_OK]);
    const result = await evaluateLeadQualification(tenantDb as never, TENANT_ID, PROJECT_ID, ORG_ID);
    expect(result.companyVerified.passed).toBe(false);
  });

  it("P0 (company identity): disqualifies a non-directory domain that has not yet been independently verified (verification_state != 'verified') — a reachable domain alone is not proof of identity", async () => {
    const tenantDb = buildTenantDb([PENDING_VERIFICATION_ORG, FOUND_DECISION_MAKER, VERIFIED_CONTACT, NO_CORRESPONDENCE_EVIDENCE, UPSERT_OK]);
    const result = await evaluateLeadQualification(tenantDb as never, TENANT_ID, PROJECT_ID, ORG_ID);

    expect(result.companyVerified.passed).toBe(false);
    expect(result.companyVerified.reason).toMatch(/has not been independently confirmed/);
    expect(result.qualified).toBe(false);
  });

  it("P0 (decision-maker association): disqualifies a candidate whose email belongs to a directory/social host even though a title matched — the live 'Yelp employee returned for a restaurant' bug", async () => {
    const yelpEmployeeCandidate = {
      rowCount: 1,
      rows: [
        {
          status: "found",
          provider: "hunter",
          contacts: [
            {
              name: "Ryan Nemetz",
              title: "Partner Sales Manager",
              email: "rnemetz@yelp.com",
              phone: null,
              sourceConfidence: "verified",
              roleClassification: { category: "influencer", reason: "partial overlap", score: 30 },
            },
          ],
          best_contact_classification: "influencer",
          best_contact_classification_reason: "partial overlap",
        },
      ],
    };
    const tenantDb = buildTenantDb([VERIFIED_ORG, yelpEmployeeCandidate, NO_CONTACTS, NO_CORRESPONDENCE_EVIDENCE, UPSERT_OK]);
    const result = await evaluateLeadQualification(tenantDb as never, TENANT_ID, PROJECT_ID, ORG_ID);

    expect(result.decisionMakerFound.passed).toBe(false);
    expect(result.decisionMakerFound.reason).toMatch(/directory\/listing\/social-media domain/);
    expect(result.qualified).toBe(false);
  });

  it("P0 (decision-authority tier): disqualifies when every organization-associated candidate is classified 'influencer' only — influencer tier alone never satisfies the gate", async () => {
    const influencerOnly = {
      rowCount: 1,
      rows: [
        {
          status: "found",
          provider: "hunter",
          contacts: [
            {
              name: "Jordan Smith",
              title: "Marketing Coordinator",
              email: "jordan@acme.com",
              phone: null,
              sourceConfidence: "verified",
              roleClassification: { category: "influencer", reason: "subordinate-level qualifier", score: 65 },
            },
          ],
          best_contact_classification: "influencer",
          best_contact_classification_reason: "subordinate-level qualifier",
        },
      ],
    };
    const tenantDb = buildTenantDb([VERIFIED_ORG, influencerOnly, NO_CONTACTS, NO_CORRESPONDENCE_EVIDENCE, UPSERT_OK]);
    const result = await evaluateLeadQualification(tenantDb as never, TENANT_ID, PROJECT_ID, ORG_ID);

    expect(result.decisionMakerFound.passed).toBe(false);
    expect(result.decisionMakerFound.reason).toMatch(/does not satisfy this requirement/);
  });

  it("P0 (decision-authority tier): qualifies when a contact is classified 'decision_maker' (e.g. Principal/Registrar/Dean roles preserved from the earlier title-list fix) and is associated with the organization, not a directory", async () => {
    const realDecisionMaker = {
      rowCount: 1,
      rows: [
        {
          status: "found",
          provider: "hunter",
          contacts: [
            {
              name: "Dr. Alex Rao",
              title: "Principal",
              email: "principal@acme.com",
              phone: null,
              sourceConfidence: "verified",
              roleClassification: { category: "decision_maker", reason: "exact match", score: 100 },
            },
          ],
          best_contact_classification: "decision_maker",
          best_contact_classification_reason: "exact match",
        },
      ],
    };
    const tenantDb = buildTenantDb([VERIFIED_ORG, realDecisionMaker, VERIFIED_CONTACT, NO_CORRESPONDENCE_EVIDENCE, UPSERT_OK]);
    const result = await evaluateLeadQualification(tenantDb as never, TENANT_ID, PROJECT_ID, ORG_ID);

    expect(result.decisionMakerFound.passed).toBe(true);
    expect(result.qualified).toBe(true);
  });

  it("P0 (legacy cache fallback): a decision-maker cache row with NO roleClassification on any contact at all (pre-746 data shape) keeps the original 'any relevant candidate' behavior rather than being penalized", async () => {
    const tenantDb = buildTenantDb([VERIFIED_ORG, FOUND_DECISION_MAKER, VERIFIED_CONTACT, NO_CORRESPONDENCE_EVIDENCE, UPSERT_OK]);
    const result = await evaluateLeadQualification(tenantDb as never, TENANT_ID, PROJECT_ID, ORG_ID);
    expect(result.decisionMakerFound.passed).toBe(true);
  });

  it("P0 (contact association): a 'verified' discovered_contacts row whose email belongs to a directory/social host is never a usable business contact", async () => {
    const listingHostContact = {
      rowCount: 1,
      rows: [{ id: "c1", name: "Someone", email: "staff@facebook.com", phone: null, verification_status: "verified" }],
    };
    const tenantDb = buildTenantDb([VERIFIED_ORG, NOT_CONFIGURED_DECISION_MAKER, listingHostContact, NO_CORRESPONDENCE_EVIDENCE, UPSERT_OK]);
    const result = await evaluateLeadQualification(tenantDb as never, TENANT_ID, PROJECT_ID, ORG_ID);
    expect(result.contactUsable.passed).toBe(false);
  });

  it("contact correspondence (§7 wiring): excludes a 'verified' contact whose latest correspondence evidence found a domain mismatch — a deliverable email at the wrong domain is not a usable business contact", async () => {
    const mismatchEvidence = { rowCount: 1, rows: [{ contact_id: "c1", domain_correspondence: "mismatch" }] };
    const tenantDb = buildTenantDb([VERIFIED_ORG, NOT_CONFIGURED_DECISION_MAKER, VERIFIED_CONTACT, mismatchEvidence, UPSERT_OK]);
    const result = await evaluateLeadQualification(tenantDb as never, TENANT_ID, PROJECT_ID, ORG_ID);

    expect(result.contactUsable.passed).toBe(false);
    expect(result.contactUsable.reason).toMatch(/domain does not match/);
    expect(result.qualified).toBe(false);
  });

  it("contact correspondence (§7 wiring): an 'unknown' (not yet computed) domain correspondence never disqualifies a verified contact — only a confirmed mismatch does", async () => {
    const unknownEvidence = { rowCount: 1, rows: [{ contact_id: "c1", domain_correspondence: "unknown" }] };
    const tenantDb = buildTenantDb([VERIFIED_ORG, FOUND_DECISION_MAKER, VERIFIED_CONTACT, unknownEvidence, UPSERT_OK]);
    const result = await evaluateLeadQualification(tenantDb as never, TENANT_ID, PROJECT_ID, ORG_ID);

    expect(result.contactUsable.passed).toBe(true);
    expect(result.qualified).toBe(true);
  });

  it("throws (never fabricates) when the organization doesn't belong to this tenant/project", async () => {
    const tenantDb = buildTenantDb([{ rowCount: 0, rows: [] }]);
    await expect(evaluateLeadQualification(tenantDb as never, TENANT_ID, PROJECT_ID, ORG_ID)).rejects.toThrow(/not found/);
  });

  it("is idempotent: the persistence call is an UPSERT keyed on organization_id, never a plain INSERT", async () => {
    const tenantDb = buildTenantDb([VERIFIED_ORG, FOUND_DECISION_MAKER, VERIFIED_CONTACT, NO_CORRESPONDENCE_EVIDENCE, UPSERT_OK]);
    await evaluateLeadQualification(tenantDb as never, TENANT_ID, PROJECT_ID, ORG_ID);

    const upsertCall = tenantDb.query.mock.calls.find((call) => String(call[0]).includes("INSERT INTO qualified_leads"));
    expect(upsertCall).toBeDefined();
    expect(String(upsertCall![0])).toMatch(/ON CONFLICT \(organization_id\) DO UPDATE/);
  });

  it("never downgrades a 'promoted' or 'qualified' row back to disqualified on re-evaluation (SQL guard present)", async () => {
    const tenantDb = buildTenantDb([UNVERIFIED_ORG, NO_DECISION_MAKER_LOOKUP, NO_CONTACTS, NO_CORRESPONDENCE_EVIDENCE, UPSERT_OK]);
    await evaluateLeadQualification(tenantDb as never, TENANT_ID, PROJECT_ID, ORG_ID);

    const upsertCall = tenantDb.query.mock.calls.find((call) => String(call[0]).includes("INSERT INTO qualified_leads"));
    expect(String(upsertCall![0])).toMatch(/qualified_leads\.status IN \('promoted', 'qualified'\) AND EXCLUDED\.status = 'disqualified'/);
  });

  it("Sprint 1.7: reports the PERSISTED outcome (not this run's raw checks) when the DB preserved a prior qualification", async () => {
    // Simulates: this org was qualified in an earlier run; this run's
    // decision-maker lookup came back empty (a transient provider gap), but
    // the ON CONFLICT guard in the real SQL would have preserved the row —
    // the mocked RETURNING row reflects that preserved state.
    const PRESERVED_UPSERT = {
      rowCount: 1,
      rows: [
        {
          status: "qualified",
          company_verified: true,
          company_reason: 'Company "Acme Co" (acme.com) was confirmed by a real source and has a verifiable domain.',
          decision_maker_found: true,
          decision_maker_reason: "1 relevant decision-maker candidate(s) found via apollo.",
          contact_usable: true,
          contact_reason: "A verified contact (Jane Doe) is on file with a verified email or phone.",
          evidence: { organizationName: "Acme Co", lastReevaluationAttempt: { decisionMakerCandidateCount: 0 } },
        },
      ],
    };
    const tenantDb = buildTenantDb([VERIFIED_ORG, NO_DECISION_MAKER_LOOKUP, NO_CONTACTS, NO_CORRESPONDENCE_EVIDENCE, PRESERVED_UPSERT]);
    const result = await evaluateLeadQualification(tenantDb as never, TENANT_ID, PROJECT_ID, ORG_ID);

    expect(result.qualified).toBe(true);
    expect(result.status).toBe("qualified");
    expect(result.decisionMakerFound.passed).toBe(true);
  });

  it("Sprint 1.7: the upsert RETURNs the fields needed to report the persisted outcome", async () => {
    const tenantDb = buildTenantDb([VERIFIED_ORG, FOUND_DECISION_MAKER, VERIFIED_CONTACT, NO_CORRESPONDENCE_EVIDENCE, UPSERT_OK]);
    await evaluateLeadQualification(tenantDb as never, TENANT_ID, PROJECT_ID, ORG_ID);

    const upsertCall = tenantDb.query.mock.calls.find((call) => String(call[0]).includes("INSERT INTO qualified_leads"));
    expect(String(upsertCall![0])).toMatch(/RETURNING status, company_verified, company_reason, decision_maker_found, decision_maker_reason, contact_usable, contact_reason, evidence/);
  });
});

describe("checkLeadQualificationGate — Core Hardening Sprint Priority 1", () => {
  it("is NOT gated for a lead with no discoveredOrganizationId marker (manual/public-widget/survey origin)", async () => {
    const tenantDb = buildTenantDb([]);
    const result = await checkLeadQualificationGate(tenantDb as never, TENANT_ID, { someOtherField: "x" });

    expect(result).toEqual({ gated: false, qualified: true, organizationId: null, status: null, reasons: [] });
    expect(tenantDb.query).not.toHaveBeenCalled();
  });

  it("is NOT gated when custom_fields is null/undefined entirely", async () => {
    const tenantDb = buildTenantDb([]);
    expect((await checkLeadQualificationGate(tenantDb as never, TENANT_ID, null)).gated).toBe(false);
    expect((await checkLeadQualificationGate(tenantDb as never, TENANT_ID, undefined)).gated).toBe(false);
  });

  it("is gated and NOT qualified when a discovery-sourced lead's organization has never been evaluated at all (no qualified_leads row) — promotion alone is never treated as qualification", async () => {
    const tenantDb = buildTenantDb([{ rowCount: 0, rows: [] }]);
    const result = await checkLeadQualificationGate(tenantDb as never, TENANT_ID, { discoveredOrganizationId: ORG_ID });

    expect(result.gated).toBe(true);
    expect(result.qualified).toBe(false);
    expect(result.organizationId).toBe(ORG_ID);
    expect(result.reasons[0]).toMatch(/never been evaluated/);
  });

  it("is gated and qualified when the organization's qualified_leads row is 'qualified'", async () => {
    const tenantDb = buildTenantDb([
      {
        rowCount: 1,
        rows: [
          {
            status: "qualified",
            company_verified: true,
            company_reason: "ok",
            decision_maker_found: true,
            decision_maker_reason: "ok",
            contact_usable: true,
            contact_reason: "ok",
          },
        ],
      },
    ]);
    const result = await checkLeadQualificationGate(tenantDb as never, TENANT_ID, { discoveredOrganizationId: ORG_ID });

    expect(result.gated).toBe(true);
    expect(result.qualified).toBe(true);
    expect(result.reasons).toEqual([]);
  });

  it("is gated and qualified when the organization's qualified_leads row is 'promoted'", async () => {
    const tenantDb = buildTenantDb([
      {
        rowCount: 1,
        rows: [
          {
            status: "promoted",
            company_verified: true,
            company_reason: "ok",
            decision_maker_found: true,
            decision_maker_reason: "ok",
            contact_usable: true,
            contact_reason: "ok",
          },
        ],
      },
    ]);
    const result = await checkLeadQualificationGate(tenantDb as never, TENANT_ID, { discoveredOrganizationId: ORG_ID });

    expect(result.qualified).toBe(true);
  });

  it("is gated and NOT qualified, with the real per-condition reasons, when the organization is 'disqualified'", async () => {
    const tenantDb = buildTenantDb([
      {
        rowCount: 1,
        rows: [
          {
            status: "disqualified",
            company_verified: true,
            company_reason: "Company verified.",
            decision_maker_found: false,
            decision_maker_reason: "No decision-maker provider found anyone relevant.",
            contact_usable: false,
            contact_reason: "No verified, reachable contact exists.",
          },
        ],
      },
    ]);
    const result = await checkLeadQualificationGate(tenantDb as never, TENANT_ID, { discoveredOrganizationId: ORG_ID });

    expect(result.gated).toBe(true);
    expect(result.qualified).toBe(false);
    expect(result.reasons).toEqual([
      "No decision-maker provider found anyone relevant.",
      "No verified, reachable contact exists.",
    ]);
  });
});
