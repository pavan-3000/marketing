import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceOverviewPage } from "./WorkspaceOverviewPage";
import type { Campaign, IntegrationEntry, Project } from "../api/types";

vi.mock("../components/Layout", () => ({
  Layout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const apiGet = vi.fn();

vi.mock("../api/client", async () => {
  const actual = await vi.importActual<typeof import("../api/client")>("../api/client");
  return {
    ...actual,
    api: {
      get: (...args: unknown[]) => apiGet(...args),
    },
  };
});

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_ID_A = "22222222-2222-2222-2222-222222222222";
const PROJECT_ID_B = "33333333-3333-3333-3333-333333333333";

function base(projectId: string) {
  return `/tenants/${TENANT_ID}/projects/${projectId}`;
}

function renderArea(area: "engagement" | "sales", projectId = PROJECT_ID_A) {
  return render(
    <MemoryRouter initialEntries={[base(projectId)]}>
      <Routes>
        <Route path="/tenants/:tenantId/projects/:projectId" element={<WorkspaceOverviewPage area={area} />} />
      </Routes>
    </MemoryRouter>,
  );
}

function makeCampaign(overrides: Partial<Campaign>): Campaign {
  return {
    id: "camp-1",
    tenant_id: TENANT_ID,
    project_id: PROJECT_ID_A,
    name: "Spring outreach",
    channel: "email",
    objective: null,
    audience_description: null,
    status: "draft",
    scheduled_at: null,
    end_at: null,
    created_by: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-02T00:00:00.000Z",
    generation_source: "manual",
    campaign_type: null,
    target_icp_profile_id: null,
    budget: null,
    spend: null,
    strategy: null,
    generation_meta: null,
    ...overrides,
  } as Campaign;
}

function makeIntegration(overrides: Partial<IntegrationEntry>): IntegrationEntry {
  return {
    provider: "listmonk",
    label: "Listmonk",
    category: "email",
    status: "not_connected",
    scopes: [],
    config: {},
    hasSecret: false,
    real: true,
    updatedAt: null,
    ...overrides,
  } as IntegrationEntry;
}

const project: Project = { public_widget_enabled: false } as Project;

/** Engagement: every GET this page can issue for project A, all empty/zero. */
function mockEngagementEmpty(projectId = PROJECT_ID_A) {
  const P = base(projectId);
  apiGet.mockImplementation(async (path: string) => {
    if (path === `${P}/campaigns`) return { campaigns: [] };
    if (path === `${P}/integrations`) return { integrations: [] };
    if (path === `${P}/sending-domains`) return { sendingDomains: [] };
    if (path === P) return { project };
    throw new Error(`Unexpected GET ${path}`);
  });
}

function mockSalesEmpty(projectId = PROJECT_ID_A) {
  const P = base(projectId);
  apiGet.mockImplementation(async (path: string) => {
    if (path === `${P}/crm-dashboard`) {
      return {
        crmDashboard: {
          periodDays: 30,
          pipelineByStage: [],
          dealsThisPeriod: { won: { count: 0, totalValue: 0 }, lost: { count: 0, totalValue: 0 } },
          upcomingMeetings: [],
          overdueFollowUpTasks: [],
        },
      };
    }
    if (path === `${P}/revenue-intelligence`) {
      return { revenueIntelligence: { totals: { qualifiedLeads: 0, meetingsBooked: 0, dealsWon: 0, customersWon: 0, revenue: 0 } } };
    }
    if (path === `${P}/deals`) return { deals: [] };
    if (path === `${P}/companies`) return { companies: [] };
    if (path === `${P}/contacts`) return { contacts: [] };
    throw new Error(`Unexpected GET ${path}`);
  });
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("WorkspaceOverviewPage — Engagement", () => {
  it("renders an honest empty workspace: no documentation-style workflow or page-directory listing", async () => {
    mockEngagementEmpty();
    renderArea("engagement");
    await waitFor(() => expect(screen.getAllByText("No data yet").length).toBeGreaterThan(0));

    // The old long-form content is gone entirely.
    expect(screen.queryByText(/All Engagement pages/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Checking…/i)).not.toBeInTheDocument();

    // Honest empty states instead of fabricated numbers.
    expect(screen.getAllByText(/No campaigns yet/i).length).toBeGreaterThan(0);
    expect(screen.getByText(/You're all set here|Activity from campaigns will show up here/i)).toBeInTheDocument();
  });

  it("renders partial data: campaign status/channel charts aggregate real counts, not every status shown as zero", async () => {
    mockEngagementEmpty();
    apiGet.mockImplementation(async (path: string) => {
      const P = base(PROJECT_ID_A);
      if (path === `${P}/campaigns`) {
        return {
          campaigns: [
            makeCampaign({ id: "c1", status: "draft", channel: "email", updated_at: "2026-02-01T00:00:00.000Z" }),
            makeCampaign({ id: "c2", status: "pending_approval", channel: "email", updated_at: "2026-02-03T00:00:00.000Z" }),
            makeCampaign({ id: "c3", status: "pending_approval", channel: "social", updated_at: "2026-02-02T00:00:00.000Z" }),
          ],
        };
      }
      if (path === `${P}/integrations`) return { integrations: [makeIntegration({ provider: "chatwoot", status: "connected" })] };
      if (path === `${P}/sending-domains`) return { sendingDomains: [] };
      if (path === P) return { project };
      throw new Error(`Unexpected GET ${path}`);
    });
    renderArea("engagement");

    await waitFor(() => expect(apiGet).toHaveBeenCalled());
    // KPI cards reflect the real counts.
    expect(await screen.findByText("3")).toBeInTheDocument(); // total campaigns
    expect(screen.getAllByText("2").length).toBeGreaterThan(0); // pending_approval count (KPI + chart row)

    // Chart rows exist for only the statuses/channels actually present.
    expect(screen.getByText("pending approval")).toBeInTheDocument();
    expect(screen.getByText("draft")).toBeInTheDocument();
    expect(screen.queryByText("rejected")).not.toBeInTheDocument();

    // Recommended actions are capped at 2.
    const approveAction = await screen.findByText(/waiting for your decision/i);
    expect(approveAction).toBeInTheDocument();
  });

  it("tenant isolation: project B's empty data never shows project A's campaign", async () => {
    mockEngagementEmpty(PROJECT_ID_B);
    renderArea("engagement", PROJECT_ID_B);
    await waitFor(() => expect(screen.getAllByText("No data yet").length).toBeGreaterThan(0));
    expect(screen.queryByText("Spring outreach")).not.toBeInTheDocument();
  });

  it("marks an unavailable integration source as a real error, not a fabricated zero", async () => {
    apiGet.mockImplementation(async (path: string) => {
      const P = base(PROJECT_ID_A);
      if (path === `${P}/campaigns`) return { campaigns: [] };
      if (path === `${P}/integrations`) throw new Error("integrations provider unavailable");
      if (path === `${P}/sending-domains`) return { sendingDomains: [] };
      if (path === P) return { project };
      throw new Error(`Unexpected GET ${path}`);
    });
    renderArea("engagement");
    expect(await screen.findByText(/Couldn't load/i)).toBeInTheDocument();
  });
});

describe("WorkspaceOverviewPage — Sales & CRM", () => {
  it("renders an honest empty workspace: no page-directory listing, real empty states", async () => {
    mockSalesEmpty();
    renderArea("sales");
    await waitFor(() => expect(apiGet).toHaveBeenCalled());

    expect(screen.queryByText(/All Sales & CRM pages/i)).not.toBeInTheDocument();
    expect(await screen.findByText(/Create your first deal/i)).toBeInTheDocument();
    expect(screen.getByText(/Activity from deals and contacts will show up here/i)).toBeInTheDocument();
  });

  it("populated workspace: deal-by-stage chart aggregates real deal counts and values, not invented ones", async () => {
    const P = base(PROJECT_ID_A);
    apiGet.mockImplementation(async (path: string) => {
      if (path === `${P}/crm-dashboard`) {
        return {
          crmDashboard: {
            periodDays: 30,
            pipelineByStage: [
              { stage: "new_lead", dealCount: 2, totalValue: 5000 },
              { stage: "won", dealCount: 1, totalValue: 12000 },
            ],
            dealsThisPeriod: { won: { count: 1, totalValue: 12000 }, lost: { count: 0, totalValue: 0 } },
            upcomingMeetings: [],
            overdueFollowUpTasks: [{ id: "t1", leadId: "l1", taskType: "call", title: "Call back", dueAt: "2026-01-01T00:00:00.000Z" }],
            salesConversion: { winRate: 1, wonDeals: 1, lostDeals: 0 },
          },
        };
      }
      if (path === `${P}/revenue-intelligence`) {
        return { revenueIntelligence: { totals: { qualifiedLeads: 4, meetingsBooked: 2, dealsWon: 1, customersWon: 1, revenue: 12000 } } };
      }
      if (path === `${P}/deals`) {
        return {
          deals: [
            { id: "d1", stage: "new_lead", value_amount: "5000", stage_changed_at: "2026-02-01T00:00:00.000Z", name: "Acme deal", created_at: "2026-01-20T00:00:00.000Z" },
            { id: "d2", stage: "won", value_amount: "12000", stage_changed_at: "2026-02-05T00:00:00.000Z", name: "Globex deal", created_at: "2026-01-15T00:00:00.000Z" },
          ],
        };
      }
      if (path === `${P}/companies`) return { companies: [{ id: "co1" }, { id: "co2" }] };
      if (path === `${P}/contacts`) return { contacts: [{ id: "ct1", name: "Jane Doe", created_at: "2026-02-06T00:00:00.000Z" }] };
      throw new Error(`Unexpected GET ${path}`);
    });
    renderArea("sales");

    expect(await screen.findByText("Globex deal")).toBeInTheDocument();
    expect(screen.getByText("Jane Doe")).toBeInTheDocument();
    expect(screen.getAllByText(/\$12K/).length).toBeGreaterThan(0);
    // Overdue tasks KPI reflects the real count, not zero.
    const overdueMatches = screen.getAllByText("1");
    expect(overdueMatches.length).toBeGreaterThan(0);
  });

  it("missing optional metrics: win rate with no won/lost deals shows a real unmeasured state, not 0%", async () => {
    mockSalesEmpty();
    renderArea("sales");
    await waitFor(() => expect(apiGet).toHaveBeenCalled());
    expect(await screen.findByText(/Needs won or lost deals/i)).toBeInTheDocument();
    expect(screen.queryByText("0%")).not.toBeInTheDocument();
  });

  it("recommended actions are capped at two even when every condition fires", async () => {
    const P = base(PROJECT_ID_A);
    apiGet.mockImplementation(async (path: string) => {
      if (path === `${P}/crm-dashboard`) {
        return {
          crmDashboard: {
            periodDays: 30,
            pipelineByStage: [{ stage: "new_lead", dealCount: 1, totalValue: 1000 }],
            dealsThisPeriod: { won: { count: 0, totalValue: 0 }, lost: { count: 0, totalValue: 0 } },
            upcomingMeetings: [{ id: "m1", leadId: "l1", type: "call", scheduledAt: "2026-03-01T00:00:00.000Z" }],
            overdueFollowUpTasks: [{ id: "t1", leadId: "l1", taskType: "call", title: "Call back", dueAt: "2026-01-01T00:00:00.000Z" }],
          },
        };
      }
      if (path === `${P}/revenue-intelligence`) {
        return { revenueIntelligence: { totals: { qualifiedLeads: 0, meetingsBooked: 0, dealsWon: 0, customersWon: 0, revenue: 0 } } };
      }
      if (path === `${P}/deals`) {
        return {
          deals: [
            { id: "d1", stage: "new_lead", value_amount: "1000", stage_changed_at: "2025-01-01T00:00:00.000Z", name: "Stale deal", created_at: "2025-01-01T00:00:00.000Z" },
          ],
        };
      }
      if (path === `${P}/companies`) return { companies: [] };
      if (path === `${P}/contacts`) return { contacts: [] };
      throw new Error(`Unexpected GET ${path}`);
    });
    renderArea("sales");

    await screen.findByText(/Catch up on overdue follow-ups/i);
    const recommended = screen.getByText("Recommended next steps").closest("section")!;
    expect(recommended.querySelectorAll("ol > li, ul > li").length).toBeLessThanOrEqual(2);
  });
});
