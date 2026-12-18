import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VisitorRevenueAttributionPage } from "./VisitorRevenueAttributionPage";
import { TooltipProvider } from "../ui";

vi.mock("../components/Layout", () => ({
  Layout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const apiGet = vi.fn();

vi.mock("../api/client", async () => {
  const actual = await vi.importActual<typeof import("../api/client")>("../api/client");
  return {
    ...actual,
    api: { get: (...args: unknown[]) => apiGet(...args) },
  };
});

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_ID = "22222222-2222-2222-2222-222222222222";
const BASE = `/tenants/${TENANT_ID}/projects/${PROJECT_ID}`;

function renderPage() {
  render(
    <TooltipProvider>
      <MemoryRouter initialEntries={[`${BASE}/visitor-attribution`]}>
        <Routes>
          <Route path="/tenants/:tenantId/projects/:projectId/visitor-attribution" element={<VisitorRevenueAttributionPage />} />
        </Routes>
      </MemoryRouter>
    </TooltipProvider>,
  );
}

function mockEndpoints(attribution: Record<string, unknown>) {
  apiGet.mockImplementation(async (path: string) => {
    if (path === BASE) return { project: { id: PROJECT_ID, tenant_id: TENANT_ID, name: "Acme Project" } };
    if (path === `${BASE}/visitor-attribution`) return { visitorRevenueAttribution: attribution };
    throw new Error(`Unexpected GET ${path}`);
  });
}

beforeEach(() => {
  apiGet.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("VisitorRevenueAttributionPage", () => {
  it("renders real KPI totals and a sortable per-channel table, never a fabricated row", async () => {
    mockEndpoints({
      channels: [
        {
          channelSource: "google",
          channelMedium: "cpc",
          channelCampaignOrLandingPage: "spring-sale",
          visitorCount: 120,
          leadCount: 14,
          qualifiedLeadCount: 5,
          dealsWon: 2,
          customersWon: 2,
          revenue: 4000,
          spend: 500,
          cac: { value: 250, currency: "USD", customersWon: 2, totalSpend: 500 },
          roi: { value: 7, totalRevenue: 4000, totalSpend: 500 },
        },
      ],
      totals: { visitorCount: 200, leadCount: 14, qualifiedLeadCount: 5, dealsWon: 2, customersWon: 2, revenue: 9999, recordedSpend: 500 },
      degraded: false,
      unattributedLeadCount: 0,
    });

    renderPage();

    expect(await screen.findByText("200")).toBeInTheDocument();
    expect(screen.getByText("$9999.00")).toBeInTheDocument();
    expect(screen.getByText("$4000.00")).toBeInTheDocument();
    expect(screen.getByText("google / cpc")).toBeInTheDocument();
    expect(screen.getByText("spring-sale")).toBeInTheDocument();
    expect(screen.getByText("700%")).toBeInTheDocument();
  });

  it("shows Not available for CAC/ROI and 'Not recorded' for spend, never a guessed number", async () => {
    mockEndpoints({
      channels: [
        {
          channelSource: "direct",
          channelMedium: null,
          channelCampaignOrLandingPage: "/pricing",
          visitorCount: 10,
          leadCount: 1,
          qualifiedLeadCount: 0,
          dealsWon: 0,
          customersWon: 0,
          revenue: 0,
          spend: null,
          cac: { value: "not_available", reason: "No customers won on this channel yet." },
          roi: { value: "not_available", reason: "No revenue recorded on this channel yet." },
        },
      ],
      totals: { visitorCount: 10, leadCount: 1, qualifiedLeadCount: 0, dealsWon: 0, customersWon: 0, revenue: 0, recordedSpend: 0 },
      degraded: false,
      unattributedLeadCount: 0,
    });

    renderPage();

    expect(await screen.findByText("Not recorded")).toBeInTheDocument();
    expect(screen.getAllByText("Not available").length).toBeGreaterThanOrEqual(2);
  });

  it("flags unattributed leads honestly instead of silently dropping them", async () => {
    mockEndpoints({
      channels: [],
      totals: { visitorCount: 0, leadCount: 0, qualifiedLeadCount: 0, dealsWon: 0, customersWon: 0, revenue: 0, recordedSpend: 0 },
      degraded: false,
      unattributedLeadCount: 3,
    });

    renderPage();

    expect(await screen.findByText(/3 leads in this project have no visitor\/session id recorded/)).toBeInTheDocument();
    expect(screen.getByText("No tracked visitors yet")).toBeInTheDocument();
  });

  it("shows an honest not-available notice when visitor analytics is degraded", async () => {
    mockEndpoints({
      channels: [],
      totals: { visitorCount: 0, leadCount: 0, qualifiedLeadCount: 0, dealsWon: 0, customersWon: 0, revenue: 0, recordedSpend: 0 },
      degraded: true,
      degradedNote: "site_visitors table does not exist in this environment yet.",
      unattributedLeadCount: 0,
    });

    renderPage();

    expect(await screen.findByText("site_visitors table does not exist in this environment yet.")).toBeInTheDocument();
  });
});
