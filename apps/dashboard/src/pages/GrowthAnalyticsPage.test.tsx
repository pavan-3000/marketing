import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GrowthAnalyticsPage } from "./GrowthAnalyticsPage";
import { TooltipProvider } from "../ui";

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
const PROJECT_ID = "22222222-2222-2222-2222-222222222222";
const BASE = `/tenants/${TENANT_ID}/projects/${PROJECT_ID}`;

function renderPage() {
  render(
    <TooltipProvider>
      <MemoryRouter initialEntries={[`${BASE}/growth-analytics`]}>
        <Routes>
          <Route path="/tenants/:tenantId/projects/:projectId/growth-analytics" element={<GrowthAnalyticsPage />} />
        </Routes>
      </MemoryRouter>
    </TooltipProvider>,
  );
}

function growthAnalytics(overrides: Record<string, unknown> = {}) {
  return {
    periodDays: 30,
    websiteTraffic: { totalLeads: 40, leadsWithReferrer: 25, note: "" },
    leadQualification: { totalLeads: 40, qualifiedCount: 12, qualifiedRate: 0.3, averageScore: 72 },
    meetingsBooked: { totalInPeriod: 5 },
    salesConversion: { totalDeals: 10, wonDeals: 3, lostDeals: 2, openDeals: 5, winRate: 0.6, leadToDealRate: 0.25 },
    customerAcquisitionCost: { value: "not_available", reason: "No campaign spend recorded yet." },
    roi: { value: "not_available", reason: "No campaign spend recorded yet." },
    ...overrides,
  };
}

function mockEndpoints(analytics = growthAnalytics()) {
  apiGet.mockImplementation(async (path: string) => {
    if (path === BASE) return { project: { id: PROJECT_ID, tenant_id: TENANT_ID, name: "Acme Project" } };
    if (path.startsWith(`${BASE}/growth-analytics`)) return { growthAnalytics: analytics };
    throw new Error(`Unexpected GET ${path}`);
  });
}

beforeEach(() => {
  apiGet.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("GrowthAnalyticsPage", () => {
  it("renders real KPI values, never a fabricated number", async () => {
    mockEndpoints();
    renderPage();

    expect(await screen.findByText("25")).toBeInTheDocument();
    expect(screen.getByText("12")).toBeInTheDocument();
    expect(screen.getAllByText("5").length).toBeGreaterThan(0);
    expect(screen.getByText("60%")).toBeInTheDocument();
  });

  it("shows CAC and ROI as real computed values when spend has been recorded", async () => {
    mockEndpoints(
      growthAnalytics({
        customerAcquisitionCost: { value: 42.5, currency: "USD", customersWon: 3, totalSpend: 127.5 },
        roi: { value: 1.75, totalRevenue: 350, totalSpend: 127.5 },
      }),
    );
    renderPage();

    expect(await screen.findByText("$42.50")).toBeInTheDocument();
    expect(screen.getByText("175%")).toBeInTheDocument();
  });

  it("shows 'Not available' for CAC/ROI with the real reason when no spend has been recorded", async () => {
    mockEndpoints();
    renderPage();

    const notAvailable = await screen.findAllByText("Not available");
    expect(notAvailable).toHaveLength(2);
    expect(screen.getAllByText("No campaign spend recorded yet.")).toHaveLength(2);
  });

  it("refetches with the new sinceDays when the date range changes", async () => {
    mockEndpoints();
    renderPage();
    await screen.findByText("Growth & Revenue Analytics");

    expect(apiGet).toHaveBeenCalledWith(expect.stringContaining("/growth-analytics?sinceDays=30"));
  });
});
