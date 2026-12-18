import { describe, it, expect, vi } from "vitest";
import {
  computeContactRelevanceScore,
  computeDataConfidenceScore,
  computeBuyingIntentScore,
  computeAndPersistExplainableScores,
} from "../src/lib/explainableScoring.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_ID = "33333333-3333-3333-3333-333333333333";
const ORG_ID = "66666666-6666-6666-6666-666666666666";

describe("computeContactRelevanceScore (Dimension 2)", () => {
  it("is not_evaluated when no candidate has a title", () => {
    const result = computeContactRelevanceScore([{ name: "Jane Doe", title: null }], null);
    expect(result.status).toBe("not_evaluated");
    expect(result.score).toBeNull();
  });

  it("scores a founder/owner/CEO title at the top tier via the built-in default", () => {
    const result = computeContactRelevanceScore([{ name: "Jane Doe", title: "Co-Founder & CEO" }], null);
    expect(result.status).toBe("evaluated");
    expect(result.score).toBe(100);
  });

  it("scores an exact ICP-configured title match higher than a generic manager tier", () => {
    const result = computeContactRelevanceScore(
      [{ name: "Jane Doe", title: "Head of Procurement" }],
      ["head of procurement"],
    );
    expect(result.score).toBe(90);
    expect(result.reasons[0].detail).toContain("configured ICP decision-maker title");
  });

  it("gives a low (never zero-evidence-penalized) score when titles exist but match nothing", () => {
    const result = computeContactRelevanceScore([{ name: "Jane Doe", title: "Barista" }], null);
    expect(result.status).toBe("evaluated");
    expect(result.score).toBe(20);
  });

  it("takes the single best candidate when multiple are present", () => {
    const result = computeContactRelevanceScore(
      [
        { name: "Jane Doe", title: "Manager" },
        { name: "John Smith", title: "Founder" },
      ],
      null,
    );
    expect(result.score).toBe(100);
    expect(result.reasons[0].detail).toContain("John Smith");
  });
});

describe("computeDataConfidenceScore (Dimension 3)", () => {
  it("scores the maximum (100) when every sub-signal is at its strongest", () => {
    const result = computeDataConfidenceScore({
      sourceConfidence: "verified",
      websiteStatus: "verified",
      hasVerifiedContact: true,
      hasAnyContact: true,
    });
    expect(result.status).toBe("evaluated");
    expect(result.score).toBe(100);
  });

  it("scores 0 when every sub-signal is at its weakest, but is still 'evaluated' (not 'not_evaluated')", () => {
    const result = computeDataConfidenceScore({
      sourceConfidence: "unconfirmed",
      websiteStatus: "unavailable",
      hasVerifiedContact: false,
      hasAnyContact: false,
    });
    expect(result.status).toBe("evaluated");
    expect(result.score).toBe(0);
  });

  it("the live Intero-Restaurant-shaped case (verified org, unavailable website, no contact) scores exactly the organization sub-score", () => {
    const result = computeDataConfidenceScore({
      sourceConfidence: "verified",
      websiteStatus: "unavailable",
      hasVerifiedContact: false,
      hasAnyContact: false,
    });
    expect(result.score).toBe(40); // 40/40 org + 0/30 website + 0/30 contact
  });
});

describe("computeBuyingIntentScore (Dimension 4)", () => {
  it("is not_evaluated (never a low/zero score) when no scan has ever run — missing evidence is never negative evidence", () => {
    const result = computeBuyingIntentScore([]);
    expect(result.status).toBe("not_evaluated");
    expect(result.score).toBeNull();
  });

  it("never fabricates — scores strictly from the strongest real signal found", () => {
    const result = computeBuyingIntentScore([
      { intent_classification: "weak", signal_category: "hiring_signal", source_url: "https://example.com/jobs", confidence_score: 40 },
      { intent_classification: "strong", signal_category: "rfp_procurement", source_url: "https://example.com/rfp", confidence_score: 85 },
    ]);
    expect(result.status).toBe("evaluated");
    expect(result.score).toBe(90);
    expect(result.reasons[0].detail).toContain("rfp_procurement");
  });
});

describe("computeAndPersistExplainableScores — integration (mocked tenantDb)", () => {
  function fakeTenantDb(responses: unknown[]) {
    const query = vi.fn();
    for (const r of responses) query.mockResolvedValueOnce(r);
    return { query };
  }

  it("never touches qualified_leads — this is purely additive/read-and-explain", async () => {
    const tenantDb = fakeTenantDb([
      { rowCount: 1, rows: [{ name: "Intero Restaurant", domain: null, source_confidence: "verified", website_status: "unavailable", raw_metadata: {} }] }, // org
      { rowCount: 0, rows: [] }, // no approved icp profile
      { rowCount: 0, rows: [] }, // decision_maker_cache
      { rowCount: 0, rows: [] }, // discovered_contacts
      { rowCount: 0, rows: [] }, // buying_intent_signals
      { rowCount: 1, rows: [{}] }, // upsert
    ]);

    const result = await computeAndPersistExplainableScores(tenantDb, TENANT_ID, PROJECT_ID, ORG_ID);

    expect(result.icpFit.status).toBe("not_evaluated");
    expect(result.contactRelevance.status).toBe("not_evaluated");
    expect(result.dataConfidence.status).toBe("evaluated");
    expect(result.dataConfidence.score).toBe(40); // verified org, unavailable website, no contact
    expect(result.buyingIntent.status).toBe("not_evaluated");

    const calledSql = tenantDb.query.mock.calls.map((c: unknown[]) => c[0] as string);
    expect(calledSql.some((sql) => sql.includes("qualified_leads"))).toBe(false);
    expect(calledSql.some((sql) => sql.includes("INSERT INTO lead_scoring_dimensions"))).toBe(true);
  });
});
