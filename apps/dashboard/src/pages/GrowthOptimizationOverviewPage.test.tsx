import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GrowthOptimizationOverviewPage } from "./GrowthOptimizationOverviewPage";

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
    <MemoryRouter initialEntries={[`${BASE}/growth-optimization`]}>
      <Routes>
        <Route path="/tenants/:tenantId/projects/:projectId/growth-optimization" element={<GrowthOptimizationOverviewPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  apiGet.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("GrowthOptimizationOverviewPage", () => {
  it("renders real analytics numbers from GET .../growth-analytics, with no fabricated data", async () => {
    apiGet.mockImplementation(async (path: string) => {
      if (path === BASE) return { project: { id: PROJECT_ID, tenant_id: TENANT_ID, name: "Acme Project" } };
      if (path === `${BASE}/growth-analytics`) {
        return {
          growthAnalytics: {
            periodDays: 30,
            websiteTraffic: { totalLeads: 40, leadsWithReferrer: 25, note: "" },
            leadQualification: { totalLeads: 40, qualifiedCount: 12, qualifiedRate: 0.3, averageScore: 72 },
            meetingsBooked: { totalInPeriod: 5 },
            salesConversion: { totalDeals: 10, wonDeals: 3, lostDeals: 2, openDeals: 5, winRate: 0.6, leadToDealRate: 0.25 },
          },
        };
      }
      if (path === `${BASE}/growth-experiments`) {
        return { experiments: [{ id: "exp-1", status: "running" }, { id: "exp-2", status: "concluded" }] };
      }
      throw new Error(`Unexpected GET ${path}`);
    });

    renderPage();

    expect(await screen.findByText("25")).toBeInTheDocument();
    expect(screen.getByText("12")).toBeInTheDocument();
    expect(screen.getByText(/1 active, 1 completed/)).toBeInTheDocument();
  });

  it("links out to Growth Analytics, Growth Experiments, and Growth Advisor", async () => {
    apiGet.mockImplementation(async (path: string) => {
      if (path === BASE) return { project: { id: PROJECT_ID, tenant_id: TENANT_ID, name: "Acme Project" } };
      if (path === `${BASE}/growth-analytics`) {
        return {
          growthAnalytics: {
            periodDays: 30,
            websiteTraffic: { totalLeads: 0, leadsWithReferrer: 0, note: "" },
            leadQualification: { totalLeads: 0, qualifiedCount: 0, qualifiedRate: 0, averageScore: null },
            meetingsBooked: { totalInPeriod: 0 },
            salesConversion: { totalDeals: 0, wonDeals: 0, lostDeals: 0, openDeals: 0, winRate: null, leadToDealRate: null },
          },
        };
      }
      if (path === `${BASE}/growth-experiments`) return { experiments: [] };
      throw new Error(`Unexpected GET ${path}`);
    });

    renderPage();

    expect(await screen.findByRole("link", { name: /Open Growth Analytics/ })).toHaveAttribute(
      "href",
      `${BASE}/growth-analytics`,
    );
    expect(screen.getByRole("link", { name: /Open Growth Experiments/ })).toHaveAttribute(
      "href",
      `${BASE}/growth-experiments`,
    );
    expect(screen.getByRole("link", { name: /Open Growth Advisor/ })).toHaveAttribute("href", `${BASE}/growth-advisor`);
    expect(screen.getByText(/none created yet/)).toBeInTheDocument();
  });

  it("shows a load error instead of silently rendering stale/empty data", async () => {
    apiGet.mockRejectedValue(new Error("network down"));

    renderPage();

    expect(await screen.findByText(/Could not load the growth optimization overview/)).toBeInTheDocument();
  });
});
