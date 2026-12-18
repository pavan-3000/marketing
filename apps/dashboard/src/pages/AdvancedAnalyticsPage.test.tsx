import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdvancedAnalyticsPage } from "./AdvancedAnalyticsPage";
import { TooltipProvider } from "../ui";

vi.mock("../components/Layout", () => ({
  Layout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const apiGet = vi.fn();
const apiPost = vi.fn();

vi.mock("../api/client", async () => {
  const actual = await vi.importActual<typeof import("../api/client")>("../api/client");
  return {
    ...actual,
    api: {
      get: (...args: unknown[]) => apiGet(...args),
      post: (...args: unknown[]) => apiPost(...args),
    },
  };
});

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_ID = "22222222-2222-2222-2222-222222222222";
const BASE = `/tenants/${TENANT_ID}/projects/${PROJECT_ID}`;

function renderPage() {
  render(
    <TooltipProvider>
      <MemoryRouter initialEntries={[`${BASE}/advanced-analytics`]}>
        <Routes>
          <Route path="/tenants/:tenantId/projects/:projectId/advanced-analytics" element={<AdvancedAnalyticsPage />} />
        </Routes>
      </MemoryRouter>
    </TooltipProvider>,
  );
}

function mockEndpoints(overrides: Partial<Record<string, unknown>> = {}) {
  apiGet.mockImplementation(async (path: string) => {
    if (path === BASE) return { project: { id: PROJECT_ID, tenant_id: TENANT_ID, name: "Acme Project" } };
    if (path.startsWith(`${BASE}/advanced-analytics/cohort-retention`)) {
      return { cohortTable: overrides.cohortTable ?? { cohortBy: "week", periodDays: 90, maxWeekOffset: 6, cohorts: [] } };
    }
    throw new Error(`Unexpected GET ${path}`);
  });
  apiPost.mockImplementation(async (path: string) => {
    if (path === `${BASE}/advanced-analytics/funnel`) {
      return { funnel: overrides.funnel ?? { periodDays: 30, totalSessionsInRange: 0, steps: [] } };
    }
    if (path === `${BASE}/advanced-analytics/segment`) {
      return { segment: overrides.segment ?? { totalVisitors: 0, matchedVisitors: 0, matchRate: 0, sampleVisitorIds: [] } };
    }
    throw new Error(`Unexpected POST ${path}`);
  });
}

beforeEach(() => {
  apiGet.mockReset();
  apiPost.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("AdvancedAnalyticsPage", () => {
  it("renders the real funnel steps with real session counts", async () => {
    mockEndpoints({
      funnel: {
        periodDays: 30,
        totalSessionsInRange: 500,
        steps: [
          { stepIndex: 0, eventName: "page_view", sessionCount: 500, conversionRateFromPrevious: null, conversionRateFromFirst: 1 },
          { stepIndex: 1, eventName: "cta_click", sessionCount: 120, conversionRateFromPrevious: 0.24, conversionRateFromFirst: 0.24 },
          { stepIndex: 2, eventName: "form_submitted", sessionCount: 30, conversionRateFromPrevious: 0.25, conversionRateFromFirst: 0.06 },
        ],
      },
    });

    renderPage();

    expect(await screen.findByText("1. page_view")).toBeInTheDocument();
    expect(screen.getByText("2. cta_click")).toBeInTheDocument();
    expect(screen.getByText("3. form_submitted")).toBeInTheDocument();
    expect(screen.getByText("500")).toBeInTheDocument();
    expect(screen.getByText("120")).toBeInTheDocument();
    expect(screen.getByText("500 sessions, last 30d")).toBeInTheDocument();
  });

  it("shows an honest empty state when there isn't enough cohort history yet", async () => {
    mockEndpoints();

    renderPage();

    expect(await screen.findByText("Not enough history yet")).toBeInTheDocument();
  });

  it("renders a real cohort retention table with heatmap cells", async () => {
    mockEndpoints({
      cohortTable: {
        cohortBy: "week",
        periodDays: 90,
        maxWeekOffset: 1,
        cohorts: [
          {
            cohortWeekStart: "2026-11-01T00:00:00.000Z",
            cohortSize: 40,
            weeks: [
              { weekOffset: 0, activeVisitors: 40, retentionRate: 1 },
              { weekOffset: 1, activeVisitors: 10, retentionRate: 0.25 },
            ],
          },
        ],
      },
    });

    renderPage();

    expect(await screen.findByText("40")).toBeInTheDocument();
    expect(screen.getByText("100%")).toBeInTheDocument();
    expect(screen.getByText("25%")).toBeInTheDocument();
  });

  it("renders real behavioral segment KPIs", async () => {
    mockEndpoints({
      segment: { totalVisitors: 200, matchedVisitors: 50, matchRate: 0.25, sampleVisitorIds: ["v1"] },
    });

    renderPage();

    expect(await screen.findByText("200")).toBeInTheDocument();
    expect(screen.getByText("50")).toBeInTheDocument();
    expect(screen.getByText("25%")).toBeInTheDocument();
  });
});
