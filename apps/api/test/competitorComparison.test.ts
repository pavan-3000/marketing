import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import request from "supertest";

// Same pg-pool-mocking pattern as competitors.test.ts: true unit/route tests,
// no real Postgres.
const queryMock = vi.fn();
const releaseMock = vi.fn();
const connectMock = vi.fn(async () => ({ query: queryMock, release: releaseMock }));

vi.mock("../src/db/pool.js", () => ({
  pool: { connect: connectMock },
}));

vi.mock("../src/lib/ssrfGuard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/ssrfGuard.js")>();
  return {
    ...actual,
    assertSafeUrl: vi.fn(async () => {}),
    safeFetch: vi.fn((url: string, init?: unknown) => (globalThis.fetch as typeof fetch)(url, init as RequestInit)),
  };
});

const { competitorsRouter } = await import("../src/routes/competitors.js");
const { errorHandler } = await import("../src/middleware/errorHandler.js");
const {
  buildComparison,
  buildOwnSiteComparison,
  buildCompetitorComparisonEntry,
} = await import("../src/lib/competitorComparison.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/tenants/:tenantId/projects/:projectId/competitors", competitorsRouter);
  app.use(errorHandler);
  return app;
}

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";
const COMPETITOR_1 = "66666666-6666-6666-6666-666666666666";
const COMPETITOR_2 = "77777777-7777-7777-7777-777777777777";
const USER_1 = "user-1";

beforeEach(() => {
  queryMock.mockReset();
  releaseMock.mockReset();
  connectMock.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function mockMembership(role = "owner") {
  return [
    undefined, // BEGIN
    undefined, // set_config
    { rowCount: 1, rows: [{ id: "m1", role, status: "active" }] }, // membership
  ];
}

function queueResponses(responses: unknown[]) {
  for (const r of responses) {
    queryMock.mockResolvedValueOnce(r);
  }
}

// ---------------------------------------------------------------------------
// Pure logic: ../src/lib/competitorComparison.ts
// ---------------------------------------------------------------------------

describe("competitorComparison.buildOwnSiteComparison", () => {
  it("reports every own-site field as honestly not_available when no growth analysis exists", () => {
    const result = buildOwnSiteComparison(null);
    expect(result.domain).toBeNull();
    expect(result.productsServices.source).toBe("not_available");
    expect(result.valuePropositions.source).toBe("not_available");
    expect(result.pricingSignals.source).toBe("not_available");
    expect(result.pricingSignals.note).toBeDefined();
    expect(result.topKeywords.source).toBe("not_available");
    expect(result.recentChanges.source).toBe("not_available");
    expect(result.recentChanges.note).toMatch(/no equivalent repeat-crawl\/diff pipeline/);
  });

  it("surfaces real growth_analyses fields but still honestly reports pricing and changes as not_available", () => {
    const result = buildOwnSiteComparison({
      domain: "acme.com",
      extractedKeywords: [{ keyword: "invoicing", frequency: 10 }],
      productsServices: ["invoicing"],
      valuePropositions: ["We help small teams invoice faster."],
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    expect(result.domain).toBe("acme.com");
    expect(result.productsServices).toEqual({
      values: ["invoicing"],
      source: "growth_analyses",
      lastUpdatedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(result.valuePropositions.source).toBe("growth_analyses");
    expect(result.topKeywords.source).toBe("growth_analyses");
    // Hard platform limitation: no raw page text is retained for the
    // tenant's own site, so pricing can never be extracted for it today.
    expect(result.pricingSignals.source).toBe("not_available");
    expect(result.recentChanges.source).toBe("not_available");
  });
});

describe("competitorComparison.buildCompetitorComparisonEntry", () => {
  it("never crashes and reports not_available for a competitor with no snapshot yet", () => {
    const entry = buildCompetitorComparisonEntry({
      competitorId: COMPETITOR_1,
      name: "Acme",
      domain: "acme.example.com",
      crawledAt: null,
      pages: null,
      extractedKeywords: null,
      recentChanges: [],
    });
    expect(entry.productsServices.source).toBe("not_available");
    expect(entry.pricingSignals.source).toBe("not_available");
    expect(entry.topKeywords.source).toBe("not_available");
    expect(entry.valuePropositions.source).toBe("not_available");
    expect(entry.valuePropositions.note).toMatch(/no structured or extracted value-proposition field/);
  });

  it("derives real products/services (inferred from keywords) and pricing signals from a real snapshot", () => {
    const entry = buildCompetitorComparisonEntry({
      competitorId: COMPETITOR_1,
      name: "Acme",
      domain: "acme.example.com",
      crawledAt: "2026-02-01T00:00:00.000Z",
      extractedKeywords: [{ keyword: "invoicing", frequency: 9 }],
      pages: [
        {
          url: "https://acme.example.com/pricing",
          pageType: "pricing",
          extractedText: "Our Pro plan starts at $49/month per user.",
          contentHash: "h1",
        },
      ],
      recentChanges: [
        { id: "chg-1", changeType: "content_changed", pageUrl: "https://acme.example.com/pricing", diffSummary: "x", detectedAt: "2026-02-02T00:00:00.000Z" },
      ],
    });
    expect(entry.productsServices).toEqual({
      values: ["invoicing"],
      source: "competitor_snapshots",
      lastUpdatedAt: "2026-02-01T00:00:00.000Z",
      note: expect.stringContaining("Inferred from"),
    });
    expect(entry.pricingSignals.source).toBe("competitor_snapshots");
    expect(entry.pricingSignals.values[0].sentence).toContain("$49/month");
    expect(entry.valuePropositions.source).toBe("not_available");
    expect(entry.recentChanges.source).toBe("competitor_changes");
    expect(entry.recentChanges.values).toHaveLength(1);
  });
});

describe("competitorComparison.buildComparison", () => {
  it("handles zero competitors honestly (no crash, empty content gaps, a clear recommended action)", () => {
    const result = buildComparison(
      {
        domain: "acme.com",
        extractedKeywords: [{ keyword: "invoicing", frequency: 10 }],
        productsServices: ["invoicing"],
        valuePropositions: [],
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      [],
    );
    expect(result.competitors).toEqual([]);
    expect(result.contentGaps).toEqual([]);
    expect(result.recommendedActions).toEqual(
      expect.arrayContaining(["No competitors are selected for this comparison — add or select at least one tracked competitor."]),
    );
  });

  it("handles a tenant with no growth analysis yet honestly (no crash, recommends running one)", () => {
    const result = buildComparison(null, [
      {
        competitorId: COMPETITOR_1,
        name: "Acme",
        domain: "acme.example.com",
        crawledAt: "2026-02-01T00:00:00.000Z",
        extractedKeywords: [{ keyword: "invoicing", frequency: 9 }],
        pages: [],
        recentChanges: [],
      },
    ]);
    expect(result.ownSite.domain).toBeNull();
    expect(result.contentGaps).toEqual([]); // no own keywords to diff against — never fabricated
    expect(result.recommendedActions).toEqual(
      expect.arrayContaining(["Your website has not been analyzed yet — run a website analysis first for a real side-by-side comparison."]),
    );
  });

  it("computes real per-competitor content gaps via the reused growthAnalyzer.computeContentGaps, for multiple competitors", () => {
    const result = buildComparison(
      {
        domain: "acme.com",
        extractedKeywords: [{ keyword: "invoicing", frequency: 10 }],
        productsServices: ["invoicing"],
        valuePropositions: [],
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      [
        {
          competitorId: COMPETITOR_1,
          name: "Acme",
          domain: "acme.example.com",
          crawledAt: "2026-02-01T00:00:00.000Z",
          extractedKeywords: [
            { keyword: "invoicing", frequency: 5 },
            { keyword: "payroll", frequency: 8 },
          ],
          pages: [],
          recentChanges: [],
        },
        {
          competitorId: COMPETITOR_2,
          name: "Beta",
          domain: "beta.example.com",
          crawledAt: "2026-02-03T00:00:00.000Z",
          extractedKeywords: [{ keyword: "expense-tracking", frequency: 4 }],
          pages: [],
          recentChanges: [],
        },
      ],
    );
    expect(result.competitors).toHaveLength(2);
    expect(result.contentGaps).toEqual(
      expect.arrayContaining([
        { competitorName: "Acme", gapKeywords: ["payroll"] },
        { competitorName: "Beta", gapKeywords: ["expense-tracking"] },
      ]),
    );
    const gapAction = result.recommendedActions.find((a) => a.includes("payroll"));
    expect(gapAction).toBeDefined();
  });

  it("always includes the real, explained platform limitations (own pricing, own changes, competitor value props)", () => {
    const result = buildComparison(null, []);
    expect(result.limitations.length).toBeGreaterThanOrEqual(3);
    expect(result.limitations.some((l) => l.includes("value-proposition"))).toBe(true);
    expect(result.limitations.some((l) => l.includes("raw page text"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Route: GET /competitors/comparison
// ---------------------------------------------------------------------------

describe("GET /competitors/comparison", () => {
  it("defaults to every active tracked competitor and returns source/lastUpdatedAt on every field", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] }, // assertProjectInTenant
      {
        rowCount: 1,
        rows: [
          {
            domain: "acme.com",
            extracted_keywords: [{ keyword: "invoicing", frequency: 10 }],
            products_services: ["invoicing"],
            value_propositions: ["We help you invoice faster."],
            created_at: "2026-01-01T00:00:00.000Z",
          },
        ],
      }, // latest growth_analyses
      {
        rowCount: 1,
        rows: [
          {
            id: COMPETITOR_1,
            name: "Acme Competitor",
            domain: "acme-competitor.example.com",
            crawled_at: "2026-02-01T00:00:00.000Z",
            pages: [],
            extracted_keywords: [{ keyword: "payroll", frequency: 6 }],
          },
        ],
      }, // competitors + latest snapshot (is_active = true default)
      { rowCount: 0, rows: [] }, // competitor_changes for COMPETITOR_1
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/comparison`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.ownSite.domain).toBe("acme.com");
    expect(res.body.ownSite.productsServices.source).toBe("growth_analyses");
    expect(res.body.ownSite.productsServices.lastUpdatedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(res.body.ownSite.pricingSignals.source).toBe("not_available");
    expect(res.body.competitors).toHaveLength(1);
    expect(res.body.competitors[0].topKeywords.source).toBe("competitor_snapshots");
    expect(res.body.competitors[0].recentChanges.source).toBe("not_available");
    expect(res.body.contentGaps).toEqual([{ competitorName: "Acme Competitor", gapKeywords: ["payroll"] }]);
    expect(Array.isArray(res.body.recommendedActions)).toBe(true);
    expect(Array.isArray(res.body.limitations)).toBe(true);
  });

  it("filters to the requested competitorIds (comma-separated)", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] }, // assertProjectInTenant
      { rowCount: 0, rows: [] }, // no growth_analyses row
      {
        rowCount: 1,
        rows: [
          {
            id: COMPETITOR_2,
            name: "Beta",
            domain: "beta.example.com",
            crawled_at: null,
            pages: null,
            extracted_keywords: null,
          },
        ],
      }, // competitors filtered by id
      { rowCount: 0, rows: [] }, // competitor_changes for COMPETITOR_2
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/comparison`)
      .query({ competitorIds: COMPETITOR_2 })
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.ownSite.domain).toBeNull();
    expect(res.body.competitors).toHaveLength(1);
    expect(res.body.competitors[0].competitorId).toBe(COMPETITOR_2);
    // Competitor with no snapshot yet -> honest not_available, never a crash.
    expect(res.body.competitors[0].topKeywords.source).toBe("not_available");
    expect(res.body.competitors[0].productsServices.source).toBe("not_available");

    const calledQuery = queryMock.mock.calls.find(([sql]: [string]) => sql.includes("c.id = ANY($3::uuid[])"));
    expect(calledQuery).toBeDefined();
    expect(calledQuery![1]).toEqual([TENANT_A, PROJECT_1, [COMPETITOR_2]]);
  });

  it("returns an honest empty comparison (no crash) when there are zero tracked competitors and no growth analysis", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] }, // assertProjectInTenant
      { rowCount: 0, rows: [] }, // no growth_analyses row
      { rowCount: 0, rows: [] }, // no competitors
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/comparison`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.ownSite.domain).toBeNull();
    expect(res.body.competitors).toEqual([]);
    expect(res.body.contentGaps).toEqual([]);
    expect(res.body.recommendedActions.length).toBeGreaterThan(0);
  });

  it("rejects a malformed competitorIds value with a 400 rather than silently ignoring it", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), { rowCount: 1, rows: [] }]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/comparison`)
      .query({ competitorIds: "not-a-uuid" })
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(400);
  });
});
