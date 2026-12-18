import { describe, it, expect, vi } from "vitest";
import type { PoolClient } from "pg";
import { gatherCampaignIntelligence } from "../src/lib/campaignIntelligence.js";

/**
 * Unit tests for gatherCampaignIntelligence — a fake pg client whose
 * query() resolves in the exact call order the function issues its 9
 * Promise.all queries (plus the conditional campaign_attribution query).
 * Since each query is built and invoked synchronously when the Promise.all
 * array literal is constructed (only the awaiting is concurrent), vi.fn()
 * with sequential mockResolvedValueOnce() calls reliably matches real
 * call order — same convention this codebase already uses for route-level
 * DB mocks (see test/campaigns.test.ts's queueResponses()).
 */

const TENANT_ID = "tenant-1";
const PROJECT_ID = "project-1";

function emptyRow(rows: unknown[] = []) {
  return { rows, rowCount: rows.length };
}

function queueClient(responses: unknown[]) {
  const q = vi.fn();
  for (const r of responses) q.mockResolvedValueOnce(r);
  return { client: { query: q } as unknown as PoolClient, q };
}

describe("gatherCampaignIntelligence — Phase 12 scenario 1: new project with no data at all", () => {
  it("reports every readiness flag false and never fabricates a value for a missing source", async () => {
    const { client } = queueClient([
      emptyRow(), // project_profiles
      emptyRow(), // growth_analyses
      emptyRow(), // icp_profiles
      emptyRow(), // competitors
      emptyRow(), // growth_analyses (own keywords)
      emptyRow([{ total_leads: "0", scored_leads: "0", avg_lead_score: null, high_scoring_lead_count: "0" }]),
      emptyRow([{ total: "0" }]), // discovered_organizations
      emptyRow(), // campaigns
      emptyRow([{ deals_won: "0", total_revenue: "0" }]),
      // no campaign_attribution query: campaignIds is empty
    ]);

    const result = await gatherCampaignIntelligence(client, TENANT_ID, PROJECT_ID);

    expect(result.readiness).toEqual({
      businessProfileAvailable: false,
      websiteAnalysisAvailable: false,
      icpAvailable: false,
      competitorInfoAvailable: false,
      prospectDataAvailable: false,
      historicalCampaignDataAvailable: false,
    });
    expect(result.profile).toBeNull();
    expect(result.websiteAnalysis).toBeNull();
    expect(result.icpProfiles).toEqual([]);
    expect(result.competitors.items).toEqual([]);
    expect(result.historicalCampaigns.totalRevenueWon).toBeNull();
    expect(result.historicalCampaigns.totalDealsWon).toBe(0);
  });
});

describe("gatherCampaignIntelligence — Phase 12 scenarios 2-4: complete data available", () => {
  it("reports readiness true for every source that has real rows, with real values carried through (never invented)", async () => {
    const { client } = queueClient([
      emptyRow([
        {
          company_name: "Acme Co",
          industry: "SaaS",
          website_url: "https://acme.example",
          value_proposition: "Automated bookkeeping",
          target_markets: ["US", "Canada"],
        },
      ]),
      emptyRow([
        {
          domain: "acme.example",
          products_services: ["Bookkeeping software"],
          value_propositions: ["Save 5 hours a week"],
          target_audience_signals: ["small business owners"],
          created_at: "2026-01-01T00:00:00.000Z",
        },
      ]),
      emptyRow([
        {
          id: "icp-1",
          name: "Solo bookkeepers",
          segment: "SMB",
          description: "Independent bookkeepers",
          pain_points: ["manual data entry"],
          channels: ["email"],
          is_primary: true,
        },
      ]),
      emptyRow([
        {
          id: "comp-1",
          name: "Competitor Co",
          domain: "competitor.example",
          analyzed: true,
          extracted_keywords: [{ keyword: "invoicing" }],
          recent_change_count: "2",
          pages: [{ extractedText: "Our pricing starts at $29/mo for the starter plan." }],
        },
      ]),
      emptyRow([{ extracted_keywords: [{ keyword: "bookkeeping" }] }]),
      emptyRow([{ total_leads: "40", scored_leads: "30", avg_lead_score: "62.5", high_scoring_lead_count: "5" }]),
      emptyRow([{ total: "10" }]),
      emptyRow([{ id: "camp-1", name: "Spring nurture", status: "approved" }]),
      emptyRow([{ deals_won: "3", total_revenue: "15000.00" }]),
      emptyRow([{ campaign_id: "camp-1", member_count: "20", reply_count: "4", bounced_count: "1" }]),
    ]);

    const result = await gatherCampaignIntelligence(client, TENANT_ID, PROJECT_ID);

    expect(result.readiness).toEqual({
      businessProfileAvailable: true,
      websiteAnalysisAvailable: true,
      icpAvailable: true,
      competitorInfoAvailable: true,
      prospectDataAvailable: true,
      historicalCampaignDataAvailable: true,
    });
    expect(result.profile?.companyName).toBe("Acme Co");
    expect(result.icpProfiles[0].name).toBe("Solo bookkeepers");
    expect(result.competitors.items[0].pricingSignals[0]).toContain("$29/mo");
    expect(result.prospects.avgLeadScore).toBe(63); // rounded, real average
    expect(result.historicalCampaigns.totalRevenueWon).toBe(15000);
    expect(result.historicalCampaigns.recent[0].replyCount).toBe(4);
  });
});

describe("gatherCampaignIntelligence — Phase 12 scenario 5: project without competitors", () => {
  it("reports competitorInfoAvailable: false and an empty competitor list, never a fabricated competitor", async () => {
    const { client } = queueClient([
      emptyRow([{ company_name: "Acme Co", industry: null, website_url: null, value_proposition: null, target_markets: [] }]),
      emptyRow(),
      emptyRow(),
      emptyRow(), // no competitors
      emptyRow(),
      emptyRow([{ total_leads: "2", scored_leads: "0", avg_lead_score: null, high_scoring_lead_count: "0" }]),
      emptyRow([{ total: "0" }]),
      emptyRow(),
      emptyRow([{ deals_won: "0", total_revenue: "0" }]),
    ]);

    const result = await gatherCampaignIntelligence(client, TENANT_ID, PROJECT_ID);

    expect(result.readiness.competitorInfoAvailable).toBe(false);
    expect(result.competitors).toEqual({ trackedCount: 0, analyzedCount: 0, items: [] });
    expect(result.keywordOpportunities.hasCompetitorData).toBe(false);
  });
});
