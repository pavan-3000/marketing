import { describe, it, expect, vi } from "vitest";
import type { PoolClient } from "pg";
import {
  computeIdentityCorrespondence,
  computeDomainCorrespondence,
  computeEmploymentConfidence,
  mapCombinedStatusToUnifiedValidity,
  mapPhoneResultToUnifiedValidity,
  getRoleRelevanceForContact,
  buildContactCorrespondenceEvidence,
  persistContactCorrespondenceEvidence,
  verifyContactCorrespondence,
} from "../src/lib/contactCorrespondenceVerification.js";
import type { ContactFreshness } from "../src/lib/contactFreshness.js";

const TENANT_1 = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "22222222-2222-2222-2222-222222222222";
const CONTACT_1 = "33333333-3333-3333-3333-333333333333";
const ORG_1 = "44444444-4444-4444-4444-444444444444";

function fakeTenantDb(queryImpl: (sql: string, params?: unknown[]) => Promise<{ rowCount: number; rows: unknown[] }>) {
  return { query: vi.fn(queryImpl) } as unknown as Pick<PoolClient, "query">;
}

describe("computeIdentityCorrespondence", () => {
  it("classifies an exact first.last pattern as plausible", () => {
    const r = computeIdentityCorrespondence("Jane Doe", "jane.doe@acme.com");
    expect(r.identityConfidence).toBe("plausible");
    expect(r.matchedPattern).toBe("jane.doe");
  });

  it("classifies a first-initial+last pattern as plausible", () => {
    const r = computeIdentityCorrespondence("Jane Doe", "jdoe@acme.com");
    expect(r.identityConfidence).toBe("plausible");
    expect(r.matchedPattern).toBe("jdoe");
  });

  it("classifies a completely unrelated local-part as implausible", () => {
    const r = computeIdentityCorrespondence("Jane Doe", "xyzzy123@acme.com");
    expect(r.identityConfidence).toBe("implausible");
  });

  it("classifies a role-based local-part attached to a named person as implausible", () => {
    const r = computeIdentityCorrespondence("Jane Doe", "sales@acme.com");
    expect(r.identityConfidence).toBe("implausible");
  });

  it("is unknown when there's no email", () => {
    expect(computeIdentityCorrespondence("Jane Doe", null).identityConfidence).toBe("unknown");
  });

  it("is unknown when the name can't be split into first+last", () => {
    expect(computeIdentityCorrespondence("Cher", "jane.doe@acme.com").identityConfidence).toBe("unknown");
    expect(computeIdentityCorrespondence(null, "jane.doe@acme.com").identityConfidence).toBe("unknown");
  });

  it("never fabricates certainty for a partial, non-pattern overlap", () => {
    // "janed" overlaps "jane" (first name) via substring but isn't a
    // recognized pattern itself (not first, not flast, not firstl, etc).
    const r = computeIdentityCorrespondence("Jane Doe", "janed99x@acme.com");
    expect(r.identityConfidence).toBe("unknown");
  });
});

describe("computeDomainCorrespondence", () => {
  it("matches when the email domain equals the organization's normalized domain", () => {
    expect(computeDomainCorrespondence("jane@acme.com", "https://www.acme.com/")).toBe("match");
  });

  it("flags a mismatch even when the email itself would verify as valid", () => {
    // This is the deliberately-mismatched-domain case the task calls out:
    // a syntactically/SMTP-valid email at the WRONG domain must never be
    // silently treated as correspondence-confirmed.
    expect(computeDomainCorrespondence("jane@notacme.com", "acme.com")).toBe("mismatch");
  });

  it("is unknown when either side is missing", () => {
    expect(computeDomainCorrespondence(null, "acme.com")).toBe("unknown");
    expect(computeDomainCorrespondence("jane@acme.com", null)).toBe("unknown");
  });
});

describe("computeEmploymentConfidence (anti-inflation rule)", () => {
  function freshness(overrides: Partial<ContactFreshness>): ContactFreshness {
    return {
      everVerified: true,
      lastVerifiedAt: "2026-11-20T00:00:00Z",
      daysSinceVerified: 1,
      provider: "hunter",
      status: "valid",
      isStale: false,
      staleThresholdDays: 30,
      ...overrides,
    };
  }

  it("is confirmed only for a current, genuinely positive ('valid') verification", () => {
    expect(computeEmploymentConfidence(freshness({ status: "valid", isStale: false }))).toBe("confirmed");
  });

  it("never counts accept_all as a positive employment signal", () => {
    expect(computeEmploymentConfidence(freshness({ status: "accept_all", isStale: false }))).toBe("unconfirmed");
  });

  it("never counts risky/role_based/unknown as positive", () => {
    expect(computeEmploymentConfidence(freshness({ status: "risky", isStale: false }))).toBe("unconfirmed");
    expect(computeEmploymentConfidence(freshness({ status: "role_based", isStale: false }))).toBe("unconfirmed");
    expect(computeEmploymentConfidence(freshness({ status: "unknown", isStale: false }))).toBe("unconfirmed");
  });

  it("downgrades a stale positive verification to unconfirmed, not confirmed", () => {
    expect(computeEmploymentConfidence(freshness({ status: "valid", isStale: true }))).toBe("unconfirmed");
  });

  it("is unknown when never verified", () => {
    expect(
      computeEmploymentConfidence({
        everVerified: false,
        lastVerifiedAt: null,
        daysSinceVerified: null,
        provider: null,
        status: null,
        isStale: true,
        staleThresholdDays: 30,
      }),
    ).toBe("unknown");
  });
});

describe("mapCombinedStatusToUnifiedValidity", () => {
  it("maps valid -> verified, invalid -> invalid", () => {
    expect(mapCombinedStatusToUnifiedValidity("valid")).toBe("verified");
    expect(mapCombinedStatusToUnifiedValidity("invalid")).toBe("invalid");
  });

  it("maps risky/accept_all/role_based -> risky (none confirm a specific real mailbox)", () => {
    expect(mapCombinedStatusToUnifiedValidity("risky")).toBe("risky");
    expect(mapCombinedStatusToUnifiedValidity("accept_all")).toBe("risky");
    expect(mapCombinedStatusToUnifiedValidity("role_based")).toBe("risky");
  });

  it("maps unknown/not_verified/provider_error -> unknown", () => {
    expect(mapCombinedStatusToUnifiedValidity("unknown")).toBe("unknown");
    expect(mapCombinedStatusToUnifiedValidity("not_verified")).toBe("unknown");
    expect(mapCombinedStatusToUnifiedValidity("provider_error")).toBe("unknown");
    expect(mapCombinedStatusToUnifiedValidity(null)).toBe("unknown");
  });
});

describe("mapPhoneResultToUnifiedValidity", () => {
  it("maps a real carrier-confirmed (abstract_api) result to verified", () => {
    expect(
      mapPhoneResultToUnifiedValidity({ normalized: "+15551234567", isPlausibleE164: true, provider: "abstract_api" }),
    ).toBe("verified");
  });

  it("never maps a format-only pass to verified -- it folds to risky instead", () => {
    expect(
      mapPhoneResultToUnifiedValidity({ normalized: "+15551234567", isPlausibleE164: true, provider: "format_e164" }),
    ).toBe("risky");
  });

  it("maps an unparseable/implausible number to invalid", () => {
    expect(mapPhoneResultToUnifiedValidity({ normalized: null, isPlausibleE164: false })).toBe("invalid");
    expect(
      mapPhoneResultToUnifiedValidity({ normalized: "+1555", isPlausibleE164: false, provider: "format_e164" }),
    ).toBe("invalid");
  });

  it("is unknown when there's no phone result at all", () => {
    expect(mapPhoneResultToUnifiedValidity(null)).toBe("unknown");
  });
});

describe("getRoleRelevanceForContact", () => {
  it("reads a matching candidate's roleClassification.category by email", async () => {
    const tenantDb = fakeTenantDb(async () => ({
      rowCount: 1,
      rows: [
        {
          contacts: [
            { name: "Jane Doe", email: "jane.doe@acme.com", roleClassification: { category: "decision_maker", reason: "VP Sales matches ICP target role" } },
          ],
        },
      ],
    }));
    const r = await getRoleRelevanceForContact(tenantDb, {
      tenantId: TENANT_1,
      organizationId: ORG_1,
      contactEmail: "jane.doe@acme.com",
      contactName: "Jane Doe",
    });
    expect(r.status).toBe("decision_maker");
    expect(r.reason).toBe("VP Sales matches ICP target role");
  });

  it("is honestly unknown when no decision_maker_cache row exists yet", async () => {
    const tenantDb = fakeTenantDb(async () => ({ rowCount: 0, rows: [] }));
    const r = await getRoleRelevanceForContact(tenantDb, {
      tenantId: TENANT_1,
      organizationId: ORG_1,
      contactEmail: "jane.doe@acme.com",
      contactName: "Jane Doe",
    });
    expect(r.status).toBe("unknown");
  });

  it("is honestly unknown (never throws) when the cache row's shape is unexpected", async () => {
    const tenantDb = fakeTenantDb(async () => ({ rowCount: 1, rows: [{ contacts: "not-an-array" }] }));
    const r = await getRoleRelevanceForContact(tenantDb, {
      tenantId: TENANT_1,
      organizationId: ORG_1,
      contactEmail: "jane.doe@acme.com",
      contactName: "Jane Doe",
    });
    expect(r.status).toBe("unknown");
  });

  it("never throws even if the query itself fails (defensive read)", async () => {
    const tenantDb = fakeTenantDb(async () => {
      throw new Error("decision_maker_cache shape changed by a parallel agent");
    });
    const r = await getRoleRelevanceForContact(tenantDb, {
      tenantId: TENANT_1,
      organizationId: ORG_1,
      contactEmail: "jane.doe@acme.com",
      contactName: "Jane Doe",
    });
    expect(r.status).toBe("unknown");
  });
});

describe("buildContactCorrespondenceEvidence / persistContactCorrespondenceEvidence", () => {
  function tenantDbFixture() {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const tenantDb = fakeTenantDb(async (sql, params) => {
      calls.push({ sql, params });
      if (sql.includes("contact_provenance_events")) {
        return {
          rowCount: 1,
          rows: [{ provider: "hunter", verification_result: "valid", verified_at: new Date() }],
        };
      }
      if (sql.includes("decision_maker_cache")) {
        return {
          rowCount: 1,
          rows: [{ contacts: [{ name: "Jane Doe", email: "jane.doe@acme.com", roleClassification: { category: "decision_maker", reason: "VP Sales" } }] }],
        };
      }
      if (sql.includes("INSERT INTO contact_correspondence_evidence")) {
        return { rowCount: 1, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    });
    return { tenantDb, calls };
  }

  it("flags a deliberately mismatched-domain contact as a correspondence failure even though the email itself verifies as valid", async () => {
    const { tenantDb } = tenantDbFixture();
    const evidence = await buildContactCorrespondenceEvidence(tenantDb, {
      tenantId: TENANT_1,
      projectId: PROJECT_1,
      contactId: CONTACT_1,
      organizationId: ORG_1,
      contactName: "Jane Doe",
      contactEmail: "jane.doe@wrongdomain.com",
      organizationDomain: "acme.com",
      combinedEmailStatus: "valid",
      phoneVerification: null,
    });
    expect(evidence.emailValidity).toBe("verified"); // the email itself is fine...
    expect(evidence.domainCorrespondence).toBe("mismatch"); // ...but correspondence correctly fails
    expect(evidence.identityConfidence).toBe("plausible"); // name/local-part still matches
  });

  it("computes every dimension together for a fully-matching contact", async () => {
    const { tenantDb } = tenantDbFixture();
    const evidence = await buildContactCorrespondenceEvidence(tenantDb, {
      tenantId: TENANT_1,
      projectId: PROJECT_1,
      contactId: CONTACT_1,
      organizationId: ORG_1,
      contactName: "Jane Doe",
      contactEmail: "jane.doe@acme.com",
      organizationDomain: "acme.com",
      combinedEmailStatus: "valid",
      phoneVerification: { normalized: "+15551234567", isPlausibleE164: true, provider: "abstract_api" },
    });
    expect(evidence.identityConfidence).toBe("plausible");
    expect(evidence.domainCorrespondence).toBe("match");
    expect(evidence.employmentConfidence).toBe("confirmed");
    expect(evidence.roleRelevanceStatus).toBe("decision_maker");
    expect(evidence.emailValidity).toBe("verified");
    expect(evidence.phoneValidity).toBe("verified");
    expect(evidence.contactFreshnessDays).toBeGreaterThanOrEqual(0);
    expect(evidence.contactFreshnessDays).toBeLessThan(1);
  });

  it("persists an INSERT with the separate, queryable columns (never a single collapsed score)", async () => {
    const { tenantDb, calls } = tenantDbFixture();
    await verifyContactCorrespondence(tenantDb, {
      tenantId: TENANT_1,
      projectId: PROJECT_1,
      contactId: CONTACT_1,
      organizationId: ORG_1,
      contactName: "Jane Doe",
      contactEmail: "jane.doe@acme.com",
      organizationDomain: "acme.com",
      combinedEmailStatus: "valid",
      phoneVerification: null,
    });
    const insertCall = calls.find((c) => c.sql.includes("INSERT INTO contact_correspondence_evidence"));
    expect(insertCall).toBeDefined();
    const params = insertCall!.params as unknown[];
    expect(params.slice(0, 10)).toEqual([
      TENANT_1,
      PROJECT_1,
      CONTACT_1,
      ORG_1,
      "plausible",
      "match",
      "confirmed",
      "decision_maker",
      "verified",
      "unknown",
    ]);
    expect(params[10]).toBeGreaterThanOrEqual(0); // contact_freshness_days
    expect(typeof params[11]).toBe("string"); // evidence jsonb
  });
});
