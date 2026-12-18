import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

/**
 * Unit tests for GET .../growth-intelligence-report. Same fake-pg-pool
 * convention as growthAnalyzer.test.ts, but dispatched by matching a
 * substring of the issued SQL rather than queueing positional responses —
 * this route fans out into many runOptional() calls (each wrapped in its
 * own SAVEPOINT/RELEASE bookkeeping query pair), so a dispatcher is far
 * less brittle than counting exact query order. Any SQL this dispatcher
 * doesn't recognize (BEGIN/COMMIT/SAVEPOINT/RELEASE/set_config, and any
 * query this test doesn't care about) defaults to an honest empty result,
 * which is exactly the "zero data" scenario these tests want to exercise
 * for most queries anyway.
 */
const getLlmProviderMock = vi.fn();
vi.mock("../src/lib/llmProvider.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/llmProvider.js")>();
  return { ...actual, getLlmProvider: getLlmProviderMock };
});

type QueryResponder = (sql: string, params: unknown[]) => unknown;

function buildQueryMock(rules: Array<[string, QueryResponder | unknown]>) {
  return vi.fn(async (sql: string, params: unknown[] = []) => {
    for (const [pattern, response] of rules) {
      if (sql.includes(pattern)) {
        if (typeof response === "function") return (response as QueryResponder)(sql, params);
        return response;
      }
    }
    return { rowCount: 0, rows: [] };
  });
}

let queryMock: ReturnType<typeof buildQueryMock>;
const releaseMock = vi.fn();
const connectMock = vi.fn(async () => ({ query: queryMock, release: releaseMock }));

vi.mock("../src/db/pool.js", () => ({
  pool: { connect: connectMock },
}));

const { growthIntelligenceReportRouter } = await import("../src/routes/growthIntelligenceReport.js");
const { errorHandler } = await import("../src/middleware/errorHandler.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(
    "/api/v1/tenants/:tenantId/projects/:projectId/growth-intelligence-report",
    growthIntelligenceReportRouter,
  );
  app.use(errorHandler);
  return app;
}

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";
const USER_1 = "user-1";

const MEMBERSHIP_RULE: [string, unknown] = [
  "FROM memberships",
  { rowCount: 1, rows: [{ id: "m1", role: "owner", status: "active" }] },
];
const PROJECT_EXISTS_RULE: [string, unknown] = ["FROM projects WHERE id", { rowCount: 1, rows: [{}] }];

beforeEach(() => {
  releaseMock.mockReset();
  connectMock.mockClear();
  getLlmProviderMock.mockReset();
  getLlmProviderMock.mockReturnValue({ name: "not_configured", isConfigured: false, complete: vi.fn() });
});

describe("tenant isolation", () => {
  it("denies the request when the caller has no active membership in the requested tenant", async () => {
    queryMock = buildQueryMock([["FROM memberships", { rowCount: 0, rows: [] }]]);
    const app = buildApp();

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-intelligence-report`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(403);
  });
});

describe("GET /growth-intelligence-report", () => {
  it("returns honest empty/null sections for a project with zero growth-intelligence data — never a 500", async () => {
    queryMock = buildQueryMock([MEMBERSHIP_RULE, PROJECT_EXISTS_RULE]);
    const app = buildApp();

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-intelligence-report`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.crawlCoverage).toEqual({
      pagesDiscovered: 0,
      pagesCrawled: 0,
      pagesFailed: 0,
      sitemapFound: false,
      robotsFound: false,
      status: "not_analyzed",
      crawlError: null,
      lastRunAt: null,
    });
    expect(res.body.businessUnderstanding).toEqual([]);
    expect(res.body.productsServices).toEqual([]);
    expect(res.body.targetAudience).toEqual([]);
    expect(res.body.recommendedIcps).toEqual([]);
    expect(res.body.competitorIntelligence).toEqual([]);
    expect(res.body.keywordOpportunities).toEqual([]);
    expect(res.body.seoFindings).toEqual({ notAnalyzedYet: true });
    expect(res.body.conversionOpportunities).toEqual([]);
    expect(res.body.recommendedActions).toEqual([]);
    expect(res.body.executiveSummary.source).toBe("deterministic_fallback");
    expect(res.body.executiveSummary.text).toMatch(/No website growth analysis/);
  });

  it("degrades a single missing table gracefully (42P01) without 500ing the whole report", async () => {
    queryMock = buildQueryMock([
      MEMBERSHIP_RULE,
      PROJECT_EXISTS_RULE,
      [
        "FROM seo_audits",
        () => {
          throw Object.assign(new Error('relation "seo_audits" does not exist'), { code: "42P01" });
        },
      ],
    ]);
    const app = buildApp();

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-intelligence-report`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.seoFindings).toEqual({ notAnalyzedYet: true });
    // Every other section still comes back honestly empty, not missing.
    expect(res.body.competitorIntelligence).toEqual([]);
    expect(res.body.recommendedActions).toEqual([]);
  });

  it("tags real growth_analyses + competitor + recommendation rows into the report", async () => {
    const recommendedIcp = {
      industries: ["SaaS / Software"],
      geographies: ["United States"],
      segments: ["Startups"],
      rationale: "Industry signal from site copy: SaaS / Software.",
    };
    queryMock = buildQueryMock([
      MEMBERSHIP_RULE,
      PROJECT_EXISTS_RULE,
      [
        "SELECT id, domain, status, pages_discovered",
        {
          rowCount: 1,
          rows: [
            {
              id: "analysis-1",
              domain: "acme.example.com",
              status: "completed",
              pages_discovered: 5,
              pages_crawled: 4,
              crawl_error: null,
              sitemap_found: true,
              robots_found: true,
              extracted_keywords: [],
              products_services: ["pipeline"],
              value_propositions: ["We help growing teams ship faster."],
              target_audience_signals: ["marketing teams"],
              recommended_icp: recommendedIcp,
              content_gaps: [{ competitorName: "Acme Co", gapKeywords: ["onboarding"] }],
              conversion_opportunities: [
                { issueType: "broken_link", url: "https://acme.example.com/x", detail: "404", severity: "high" },
              ],
              growth_plan_summary: "summary",
              started_at: "2026-01-01T00:00:00.000Z",
              completed_at: "2026-01-01T00:05:00.000Z",
              created_at: "2026-01-01T00:00:00.000Z",
            },
          ],
        },
      ],
      ["SELECT count(*)::int AS count FROM growth_analyses", { rowCount: 1, rows: [{ count: 1 }] }],
      [
        "recommendation_type = 'icp'",
        {
          rowCount: 1,
          rows: [{ id: "rec-icp-1", detail: recommendedIcp, accepted: false, dismissed_at: null }],
        },
      ],
      ["FROM icp_profiles", { rowCount: 1, rows: [{ count: 1 }] }],
      [
        "FROM competitors c",
        {
          rowCount: 1,
          rows: [
            {
              id: "comp-1",
              name: "Acme Co",
              domain: "acmeco.com",
              crawled_at: "2026-01-01T00:00:00.000Z",
              extracted_keywords: [{ keyword: "onboarding", frequency: 2 }],
            },
          ],
        },
      ],
    ]);
    const app = buildApp();

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-intelligence-report`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.crawlCoverage).toMatchObject({ pagesDiscovered: 5, pagesCrawled: 4, pagesFailed: 1, status: "completed" });
    expect(res.body.businessUnderstanding.some((b: { value: string }) => b.value.includes("We help growing teams"))).toBe(true);
    expect(res.body.productsServices).toEqual([
      { field: "product_service_term", value: "pipeline", kind: "fact", sourceUrl: "acme.example.com" },
    ]);
    expect(res.body.keywordOpportunities).toEqual([
      {
        field: "keyword_gap",
        value: "onboarding",
        kind: "recommendation",
        evidence: "Appears in Acme Co's crawled content but not in acme.example.com's",
      },
    ]);
    expect(res.body.conversionOpportunities).toEqual([
      { field: "broken_link", value: "404", kind: "recommendation", sourceUrl: "https://acme.example.com/x", evidence: "severity: high" },
    ]);
    expect(res.body.recommendedIcps).toEqual([
      {
        recommendationId: "rec-icp-1",
        industries: ["SaaS / Software"],
        geographies: ["United States"],
        segments: ["Startups"],
        rationale: "Industry signal from site copy: SaaS / Software.",
        status: "pending",
      },
    ]);
    expect(res.body.competitorIntelligence).toEqual([
      { competitorId: "comp-1", name: "Acme Co", domain: "acmeco.com", lastCrawledAt: "2026-01-01T00:00:00.000Z", keywordsTracked: 1 },
    ]);
  });
});
