import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { CampaignsPage } from "./CampaignsPage";
import type { Campaign, Project } from "../api/types";

vi.mock("../components/Layout", () => ({
  Layout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const apiGet = vi.fn();
const apiPost = vi.fn();

vi.mock("../api/client", async () => {
  const actual = await vi.importActual<typeof import("../api/client")>("../api/client");
  return {
    ...actual,
    api: { get: (...args: unknown[]) => apiGet(...args), post: (...args: unknown[]) => apiPost(...args) },
  };
});

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_ID = "22222222-2222-2222-2222-222222222222";
const CAMPAIGN_1 = "33333333-3333-3333-3333-333333333333";

const project: Project = { id: PROJECT_ID, tenant_id: TENANT_ID, name: "Acme Project" } as Project;

function makeCampaign(overrides: Partial<Campaign>): Campaign {
  return {
    id: CAMPAIGN_1,
    tenant_id: TENANT_ID,
    project_id: PROJECT_ID,
    name: "Q1 Email Nurture",
    channel: "email",
    objective: "Book demos",
    audience_description: "Mid-market SaaS buyers",
    status: "approved",
    scheduled_at: null,
    end_at: null,
    created_by: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-02T00:00:00.000Z",
    generation_source: "manual",
    campaign_type: null,
    target_icp_profile_id: null,
    target_audience_segment: null,
    external_landing_url: null,
    budget: null,
    spend: null,
    strategy: null,
    generation_meta: null,
    ...overrides,
  };
}

const PERFORMANCE = {
  summary: {
    totalCampaigns: 1,
    activeCampaigns: 1,
    totalVisitors: 50,
    leadsGenerated: 10,
    qualifiedLeads: 3,
    conversionRate: { value: 0.2, numerator: 10, denominator: 50 },
    revenueAttributed: 1200,
    definitions: {
      activeCampaigns: "active def",
      campaignLinkedLead: "linked def",
      conversionRate: "rate def",
      revenueAttributed: "revenue def",
    },
  },
  timeseries: [{ date: "2026-01-01", visitors: 50, leads: 10, conversions: 3 }],
  byCampaign: [{ campaignId: CAMPAIGN_1, visitors: 50, leads: 10, conversionRate: { value: 0.2, numerator: 10, denominator: 50 } }],
};

function mockLoad(campaigns: Campaign[], landingPages: Array<{ id: string; slug: string; campaign_id: string | null }> = []) {
  apiGet.mockImplementation(async (path: string) => {
    if (path === `/tenants/${TENANT_ID}/projects/${PROJECT_ID}`) return { project };
    if (path === `/tenants/${TENANT_ID}/projects/${PROJECT_ID}/campaigns`) return { campaigns };
    if (path === `/tenants/${TENANT_ID}/projects/${PROJECT_ID}/icp-profiles`) return { icpProfiles: [] };
    if (path === `/tenants/${TENANT_ID}/approvals`) return { approvals: [] };
    if (path === `/tenants/${TENANT_ID}/projects/${PROJECT_ID}/landing-pages`) return { landingPages };
    if (path.startsWith(`/tenants/${TENANT_ID}/projects/${PROJECT_ID}/campaigns/performance`)) return PERFORMANCE;
    throw new Error(`Unexpected GET ${path}`);
  });
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={[`/tenants/${TENANT_ID}/projects/${PROJECT_ID}/campaigns`]}>
      <Routes>
        <Route path="/tenants/:tenantId/projects/:projectId/campaigns" element={<CampaignsPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  apiGet.mockReset();
  apiPost.mockReset();
});

describe("CampaignsPage — redesigned overview", () => {
  it("renders real KPI values from GET .../campaigns/performance, never fabricated", async () => {
    mockLoad([makeCampaign({})]);
    renderPage();

    await waitFor(() => expect(screen.getByText("Q1 Email Nurture")).toBeInTheDocument());
    expect(screen.getByText("3")).toBeInTheDocument(); // qualified leads
    // "20%" appears in both the KPI card and the per-row conversion column.
    expect(screen.getAllByText("20%").length).toBeGreaterThan(0);
    expect(screen.getByText("$1,200")).toBeInTheDocument(); // revenue attributed
  });

  it("shows 'not connected' for a campaign with no linked landing page, and the real slug for one that has one", async () => {
    mockLoad(
      [makeCampaign({ id: CAMPAIGN_1 }), makeCampaign({ id: "campaign-2", name: "No Page Campaign" })],
      [{ id: "lp-1", slug: "q1-launch", campaign_id: CAMPAIGN_1 }],
    );
    renderPage();

    await waitFor(() => expect(screen.getByText("/q1-launch")).toBeInTheDocument());
    expect(screen.getAllByText("Not connected").length).toBeGreaterThan(0);
  });

  it("shows the real campaign status label, not a raw backend status string", async () => {
    mockLoad([makeCampaign({ status: "running" })]);
    renderPage();

    await waitFor(() => expect(screen.getByText("Active")).toBeInTheDocument());
  });

  it("shows an honest empty state (never fabricated rows) when there are no campaigns yet", async () => {
    mockLoad([]);
    renderPage();

    await waitFor(() => expect(screen.getByText("No campaigns yet")).toBeInTheDocument());
  });
});
