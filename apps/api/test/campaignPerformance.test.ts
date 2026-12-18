import { describe, it, expect, vi, beforeEach } from "vitest";

const queryMock = vi.fn();

function fakeTenantDb() {
  return { query: queryMock } as unknown as import("pg").PoolClient;
}

function queueResponses(responses: unknown[]) {
  for (const r of responses) {
    queryMock.mockResolvedValueOnce(r);
  }
}

const { computeCampaignPerformanceSummary, computeCampaignPerformanceTimeseries, computeCampaignPerformanceByCampaign } =
  await import("../src/lib/campaignPerformance.js");

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";

beforeEach(() => {
  queryMock.mockReset();
});

describe("computeCampaignPerformanceSummary", () => {
  it("computes a real, honest summary from the 4 parallel queries, in call order", async () => {
    queueResponses([
      { rows: [{ total: 5, active: 2 }] }, // campaign counts
      { rows: [{ count: 100 }] }, // visitors (landing_page_events page_view)
      { rows: [{ total: 20, qualified: 6 }] }, // campaign-linked leads
      { rows: [{ revenue: "4500.00" }] }, // revenue (customers view)
    ]);

    const summary = await computeCampaignPerformanceSummary(fakeTenantDb(), TENANT_A, PROJECT_1);

    expect(summary.totalCampaigns).toBe(5);
    expect(summary.activeCampaigns).toBe(2);
    expect(summary.totalVisitors).toBe(100);
    expect(summary.leadsGenerated).toBe(20);
    expect(summary.qualifiedLeads).toBe(6);
    expect(summary.revenueAttributed).toBe(4500);
    expect(summary.conversionRate).toEqual({ value: 0.2, numerator: 20, denominator: 100 });
    expect(summary.definitions.conversionRate).toMatch(/leadsGenerated \/ totalVisitors/);
  });

  it("reports conversionRate as not_available (never a fabricated 0%) when there are zero visitors", async () => {
    queueResponses([
      { rows: [{ total: 1, active: 0 }] },
      { rows: [{ count: 0 }] },
      { rows: [{ total: 0, qualified: 0 }] },
      { rows: [{ revenue: "0" }] },
    ]);

    const summary = await computeCampaignPerformanceSummary(fakeTenantDb(), TENANT_A, PROJECT_1);

    expect(summary.conversionRate).toMatchObject({ value: "not_available" });
    expect((summary.conversionRate as { reason: string }).reason).toMatch(/no landing-page visitor activity/i);
  });

  it("scopes activeCampaigns to the documented status set (approved/queued/running/published/sent)", async () => {
    queueResponses([
      { rows: [{ total: 0, active: 0 }] },
      { rows: [{ count: 0 }] },
      { rows: [{ total: 0, qualified: 0 }] },
      { rows: [{ revenue: "0" }] },
    ]);

    await computeCampaignPerformanceSummary(fakeTenantDb(), TENANT_A, PROJECT_1);

    const countCall = queryMock.mock.calls[0];
    expect(countCall[1]).toEqual([
      TENANT_A,
      PROJECT_1,
      ["approved", "queued", "running", "published", "sent"],
    ]);
  });
});

describe("computeCampaignPerformanceByCampaign", () => {
  it("computes per-campaign visitors/leads/conversionRate from two GROUP BY queries, never N queries for N campaigns", async () => {
    queueResponses([
      { rows: [{ campaign_id: "camp-1", count: 20 }, { campaign_id: "camp-2", count: 5 }] }, // visitors
      { rows: [{ campaign_id: "camp-1", count: 4 }] }, // leads
    ]);

    const result = await computeCampaignPerformanceByCampaign(fakeTenantDb(), TENANT_A, PROJECT_1);

    expect(result).toEqual(
      expect.arrayContaining([
        { campaignId: "camp-1", visitors: 20, leads: 4, conversionRate: { value: 0.2, numerator: 4, denominator: 20 } },
        {
          campaignId: "camp-2",
          visitors: 5,
          leads: 0,
          conversionRate: { value: 0, numerator: 0, denominator: 5 },
        },
      ]),
    );
    expect(queryMock).toHaveBeenCalledTimes(2);
  });

  it("reports not_available (never a fabricated rate) for a campaign with zero visitors", async () => {
    queueResponses([{ rows: [] }, { rows: [{ campaign_id: "camp-3", count: 2 }] }]);

    const result = await computeCampaignPerformanceByCampaign(fakeTenantDb(), TENANT_A, PROJECT_1);

    expect(result).toEqual([
      { campaignId: "camp-3", visitors: 0, leads: 2, conversionRate: { value: "not_available", reason: expect.any(String) } },
    ]);
  });
});

describe("computeCampaignPerformanceTimeseries", () => {
  it("passes the real from/to range through to the query, defaulting to the last 30 days when omitted", async () => {
    queueResponses([{ rows: [] }]);

    await computeCampaignPerformanceTimeseries(fakeTenantDb(), TENANT_A, PROJECT_1, {});

    const call = queryMock.mock.calls[0];
    const [tenantId, projectId, from, to] = call[1];
    expect(tenantId).toBe(TENANT_A);
    expect(projectId).toBe(PROJECT_1);
    const fromDate = new Date(from);
    const toDate = new Date(to);
    const diffDays = Math.round((toDate.getTime() - fromDate.getTime()) / (24 * 60 * 60 * 1000));
    expect(diffDays).toBe(29);
  });

  it("respects an explicit from/to range", async () => {
    queueResponses([
      {
        rows: [
          { day: "2026-01-01", visitors: 3, leads: 1, conversions: 0 },
          { day: "2026-01-02", visitors: 5, leads: 2, conversions: 1 },
        ],
      },
    ]);

    const result = await computeCampaignPerformanceTimeseries(fakeTenantDb(), TENANT_A, PROJECT_1, {
      from: "2026-01-01",
      to: "2026-01-02",
    });

    expect(result).toEqual([
      { date: "2026-01-01", visitors: 3, leads: 1, conversions: 0 },
      { date: "2026-01-02", visitors: 5, leads: 2, conversions: 1 },
    ]);
    const call = queryMock.mock.calls[0];
    expect(call[1]).toEqual([TENANT_A, PROJECT_1, "2026-01-01", "2026-01-02"]);
  });
});
