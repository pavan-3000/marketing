import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Unit tests for sequenceAutoConfig.ts — the deterministic "Generate from my
 * Growth Journey" auto-config layer. gatherSequenceAutoConfigContext is
 * tested against a mocked pg client (same queueResponses pattern as
 * leadQualification.test.ts); determineSequenceSettingsFromGrowthJourney is
 * a pure function, tested directly against constructed inputs.
 */

const queryMock = vi.fn();
function buildTenantDb() {
  return { query: queryMock } as unknown as import("pg").PoolClient;
}
function queueResponses(responses: unknown[]) {
  for (const r of responses) queryMock.mockResolvedValueOnce(r);
}

beforeEach(() => {
  queryMock.mockReset();
});

vi.mock("../src/lib/emailProvider.js", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/emailProvider.js")>("../src/lib/emailProvider.js");
  return { ...actual, getEmailProvider: vi.fn(() => new actual.NotConfiguredEmailProvider()) };
});

vi.mock("../src/lib/channelProviders.js", () => ({
  getWhatsAppProviderForTenant: vi.fn(async () => {
    const { NotConfiguredWhatsAppCloudApiProvider } = await import("../src/lib/whatsAppProvider.js");
    return new NotConfiguredWhatsAppCloudApiProvider();
  }),
}));

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";

const EMPTY_INTELLIGENCE = {
  readiness: {
    businessProfileAvailable: false,
    websiteAnalysisAvailable: false,
    icpAvailable: false,
    competitorInfoAvailable: false,
    prospectDataAvailable: false,
    historicalCampaignDataAvailable: false,
  },
  profile: null,
  websiteAnalysis: null,
  icpProfiles: [],
  competitors: { trackedCount: 0, analyzedCount: 0, items: [] },
  keywordOpportunities: { hasOwnSiteData: false, hasCompetitorData: false, topTerms: [] },
  prospects: { totalLeads: 0, scoredLeads: 0, avgLeadScore: null, highScoringLeadCount: 0, discoveredOrganizationCount: 0 },
  historicalCampaigns: { totalCampaigns: 0, byStatus: {}, recent: [], totalRevenueWon: null, totalDealsWon: 0 },
} as const;

describe("gatherSequenceAutoConfigContext", () => {
  it("resolves the approved ICP in preference to a merely-primary one (tenant/project scoped)", async () => {
    const { gatherSequenceAutoConfigContext } = await import("../src/lib/sequenceAutoConfig.js");
    queueResponses([
      { rowCount: 1, rows: [{ id: "icp-1", name: "Mid-market SaaS", segment: "saas", decision_maker_titles: ["VP Sales"], exclusions: ["competitors"] }] }, // icp (ORDER BY approved DESC)
      { rowCount: 1, rows: [{ goals: { primary_goal: "grow pipeline" } }] }, // project_profiles.goals
      { rowCount: 1, rows: [{ qualified: "3", eligible: "2" }] }, // qualified_leads counts
      { rowCount: 0, rows: [] }, // site_pageviews — none
    ]);

    const ctx = await gatherSequenceAutoConfigContext(buildTenantDb(), TENANT_A, PROJECT_1);

    expect(ctx.approvedIcp).toEqual({ id: "icp-1", name: "Mid-market SaaS", segment: "saas", decisionMakerTitles: ["VP Sales"], exclusions: ["competitors"] });
    expect(ctx.businessGoal).toBe("grow pipeline");
    expect(ctx.qualifiedProspectCount).toBe(3);
    expect(ctx.eligibleContactableProspectCount).toBe(2);
    expect(ctx.visitorAnalyticsAvailable).toBe(false);
    // Neither email nor whatsapp mocked as configured in this environment.
    expect(ctx.channels.email).toBe(false);
    expect(ctx.channels.whatsapp).toBe(false);
    expect(ctx.channels.linkedinTask).toBe(true);
    expect(ctx.channels.callTask).toBe(true);

    const icpQuery = queryMock.mock.calls[0][0] as string;
    expect(icpQuery).toContain("tenant_id = $1 AND project_id = $2");
  });

  it("is honest about missing context: no ICP, no goals, no qualified prospects, no visitor data", async () => {
    const { gatherSequenceAutoConfigContext } = await import("../src/lib/sequenceAutoConfig.js");
    queueResponses([
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 1, rows: [{ qualified: "0", eligible: "0" }] },
      { rowCount: 0, rows: [] },
    ]);

    const ctx = await gatherSequenceAutoConfigContext(buildTenantDb(), TENANT_A, PROJECT_1);
    expect(ctx.approvedIcp).toBeNull();
    expect(ctx.businessGoal).toBeNull();
    expect(ctx.qualifiedProspectCount).toBe(0);
  });
});

describe("determineSequenceSettingsFromGrowthJourney", () => {
  it("builds the objective and target ICP from a real approved ICP + business goal, with no missing-context warning for those", async () => {
    const { determineSequenceSettingsFromGrowthJourney } = await import("../src/lib/sequenceAutoConfig.js");
    const intelligence = {
      ...EMPTY_INTELLIGENCE,
      readiness: { ...EMPTY_INTELLIGENCE.readiness, businessProfileAvailable: true },
      profile: { companyName: "Acme Co", industry: "saas", websiteUrl: "https://acme.com", valueProposition: "Cut onboarding time in half", targetMarkets: [] },
    };
    const autoContext = {
      approvedIcp: { id: "icp-1", name: "Mid-market SaaS", segment: "saas", decisionMakerTitles: ["VP Sales"], exclusions: [] },
      businessGoal: "Grow qualified pipeline",
      qualifiedProspectCount: 5,
      eligibleContactableProspectCount: 3,
      visitorAnalyticsAvailable: false,
      channels: { email: true, whatsapp: false, linkedinTask: true, callTask: true },
    };

    const result = determineSequenceSettingsFromGrowthJourney(intelligence as never, autoContext);

    expect(result.input.objective).toContain("Grow qualified pipeline");
    expect(result.input.objective).toContain("Mid-market SaaS");
    expect(result.input.targetIcpProfileId).toBe("icp-1");
    expect(result.targetIcpName).toBe("Mid-market SaaS");
    expect(result.input.mainOfferOrCta).toBe("Cut onboarding time in half");
    expect(result.input.preferredChannels).toEqual(["email", "linkedin", "call"]);
    expect(result.contextSources).toContain("Stage 1: Business Setup");
    expect(result.contextSources).toContain("Stage 4: Approved ICP");
    expect(result.contextSources).toContain("Stage 5: Prospect Discovery");
    expect(result.warnings.some((w) => w.includes("No approved ICP"))).toBe(false);
  });

  it("falls back to a conservative, generic objective and surfaces honest warnings when there is no approved ICP and no business profile", async () => {
    const { determineSequenceSettingsFromGrowthJourney } = await import("../src/lib/sequenceAutoConfig.js");
    const autoContext = {
      approvedIcp: null,
      businessGoal: null,
      qualifiedProspectCount: 0,
      eligibleContactableProspectCount: 0,
      visitorAnalyticsAvailable: false,
      channels: { email: false, whatsapp: false, linkedinTask: true, callTask: true },
    };

    const result = determineSequenceSettingsFromGrowthJourney(EMPTY_INTELLIGENCE as never, autoContext);

    expect(result.input.targetIcpProfileId).toBeUndefined();
    expect(result.input.tone).toBe("professional"); // conservative default
    expect(result.input.mainOfferOrCta).toBeUndefined(); // never fabricated
    expect(result.warnings.some((w) => w.includes("No business goal or approved ICP"))).toBe(true);
    expect(result.warnings.some((w) => w.includes("No qualified prospects"))).toBe(true);
    expect(result.warnings.some((w) => w.includes("No business profile"))).toBe(true);
  });

  it("never claims email/WhatsApp are available when they are not configured — falls back to task-only channels with a shorter step count/longer duration", async () => {
    const { determineSequenceSettingsFromGrowthJourney } = await import("../src/lib/sequenceAutoConfig.js");
    const autoContext = {
      approvedIcp: { id: "icp-1", name: "Local Clinics", segment: null, decisionMakerTitles: [], exclusions: [] },
      businessGoal: "Book consultations",
      qualifiedProspectCount: 2,
      eligibleContactableProspectCount: 1,
      visitorAnalyticsAvailable: false,
      channels: { email: false, whatsapp: false, linkedinTask: true, callTask: true },
    };

    const result = determineSequenceSettingsFromGrowthJourney(EMPTY_INTELLIGENCE as never, autoContext);

    expect(result.input.preferredChannels).toEqual(["linkedin", "call"]);
    expect(result.input.preferredChannels).not.toContain("email");
    expect(result.input.preferredChannels).not.toContain("whatsapp");
    expect(result.input.stepCount).toBe(3);
    expect(result.input.durationDays).toBe(21);
    expect(result.warnings.some((w) => w.includes("No email or WhatsApp sending integration"))).toBe(true);
  });

  it("includes WhatsApp only when it is genuinely configured", async () => {
    const { determineSequenceSettingsFromGrowthJourney } = await import("../src/lib/sequenceAutoConfig.js");
    const autoContext = {
      approvedIcp: null,
      businessGoal: "Grow revenue",
      qualifiedProspectCount: 1,
      eligibleContactableProspectCount: 1,
      visitorAnalyticsAvailable: false,
      channels: { email: true, whatsapp: true, linkedinTask: true, callTask: true },
    };
    const result = determineSequenceSettingsFromGrowthJourney(EMPTY_INTELLIGENCE as never, autoContext);
    expect(result.input.preferredChannels).toEqual(["email", "whatsapp", "linkedin", "call"]);
    expect(result.input.stepCount).toBe(4);
    expect(result.input.durationDays).toBe(14);
  });
});
