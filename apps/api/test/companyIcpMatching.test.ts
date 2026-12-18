import { describe, it, expect, vi } from "vitest";
import { scoreCompanyAgainstIcp, matchOrganizationToIcp } from "../src/lib/companyIcpMatching.js";

describe("scoreCompanyAgainstIcp", () => {
  it("scores 0 and records a rejection reason when an exclusion phrase matches", () => {
    const result = scoreCompanyAgainstIcp(
      { name: "Acme Staffing Agency", domain: "acme.com", raw_metadata: { shop: "staffing_agency" } },
      { exclusions: ["staffing agency"], firmographics: { industries: ["staffing agency"] } },
      null,
    );
    expect(result.score).toBe(0);
    expect(result.rejectionReasons).toHaveLength(1);
    expect(result.rejectionReasons[0]).toContain("staffing agency");
  });

  it("marks industry/geography/relevance as unknown (not unmatched) when there is no evidence to evaluate them", () => {
    const result = scoreCompanyAgainstIcp(
      { name: "Acme Co", domain: "acme.com", raw_metadata: {} },
      { firmographics: { industries: ["b2b saas"], geographies: ["india"] }, segment: "cloud infrastructure" },
      null,
    );
    expect(result.score).toBe(0);
    expect(result.matchedCriteria).toHaveLength(0);
    expect(result.unmatchedCriteria).toHaveLength(0);
    expect(result.unknownCriteria.map((c) => c.criterion).sort()).toEqual([
      "geography",
      "industry",
      "product_service_relevance",
    ]);
  });

  it("scores against only the evaluable criteria, never penalizing for unknowns", () => {
    const result = scoreCompanyAgainstIcp(
      { name: "Acme Cloud Platform", domain: "acme.com", raw_metadata: { office: "it", "addr:country": "India" } },
      { firmographics: { industries: ["it"], geographies: ["india"] } }, // no segment/pain_points/channels configured
      null,
    );
    // industry (40) + geography (30) both evaluable and matched; relevance
    // unknown because the ICP itself has no segment/pain_points/channels —
    // score must be 100 (40+30 earned out of 40+30 evaluable), not 70/100.
    expect(result.score).toBe(100);
    expect(result.matchedCriteria.map((c) => c.criterion).sort()).toEqual(["geography", "industry"]);
    expect(result.unknownCriteria.map((c) => c.criterion)).toEqual(["product_service_relevance"]);
  });

  it("uses crawled website evidence for product/service relevance", () => {
    const result = scoreCompanyAgainstIcp(
      { name: "Acme Co", domain: "acme.com", raw_metadata: {} },
      { segment: "cloud infrastructure automation" },
      { extracted_description: "We help teams automate their cloud infrastructure deployments.", extracted_evidence: {} },
    );
    expect(result.matchedCriteria.map((c) => c.criterion)).toEqual(["product_service_relevance"]);
    expect(result.score).toBe(100);
  });

  it("records an unmatched (not unknown) relevance criterion when evidence exists but doesn't mention the ICP's segment", () => {
    const result = scoreCompanyAgainstIcp(
      { name: "Acme Co", domain: "acme.com", raw_metadata: {} },
      { segment: "cloud infrastructure automation" },
      { extracted_description: "We sell artisanal bakery goods across the city.", extracted_evidence: {} },
    );
    expect(result.unmatchedCriteria.map((c) => c.criterion)).toEqual(["product_service_relevance"]);
    expect(result.score).toBe(0);
  });
});

describe("matchOrganizationToIcp", () => {
  const TENANT_ID = "11111111-1111-1111-1111-111111111111";
  const PROJECT_ID = "22222222-2222-2222-2222-222222222222";
  const ORG_ID = "33333333-3333-3333-3333-333333333333";
  const ICP_ID = "44444444-4444-4444-4444-444444444444";

  function buildTenantDb(responses: unknown[]) {
    const query = vi.fn();
    for (const r of responses) query.mockResolvedValueOnce(r);
    return { query };
  }

  it("loads org + icp + latest verification, scores, and upserts into company_icp_scores", async () => {
    const tenantDb = buildTenantDb([
      { rowCount: 1, rows: [{ name: "Acme Co", domain: "acme.com", raw_metadata: { office: "it" } }] },
      { rowCount: 1, rows: [{ segment: null, pain_points: [], channels: [], exclusions: [], firmographics: { industries: ["it"] } }] },
      { rowCount: 0, rows: [] },
      { rowCount: 1, rows: [{ id: "score-1", organization_id: ORG_ID, icp_profile_id: ICP_ID, score: 100 }] },
    ]);

    const result = await matchOrganizationToIcp(tenantDb, TENANT_ID, PROJECT_ID, ORG_ID, ICP_ID);
    expect(result.score).toBe(100);
    expect(tenantDb.query).toHaveBeenCalledTimes(4);
  });

  it("throws when the organization is not found", async () => {
    const tenantDb = buildTenantDb([{ rowCount: 0, rows: [] }]);
    await expect(matchOrganizationToIcp(tenantDb, TENANT_ID, PROJECT_ID, ORG_ID, ICP_ID)).rejects.toThrow(/not found/);
  });
});
