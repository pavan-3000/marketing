import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnalyticsPage } from "./AnalyticsPage";
import { TooltipProvider } from "../ui";

// jsdom has no real pointer-capture/scroll implementation, which Radix
// Select's internal interaction handling calls directly — polyfill as
// no-ops so a real user.click() on the trigger/options works in tests
// (same gap every Radix Select consumer hits under jsdom, not a bug here).
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}
if (!Element.prototype.setPointerCapture) {
  Element.prototype.setPointerCapture = () => {};
}
if (!Element.prototype.releasePointerCapture) {
  Element.prototype.releasePointerCapture = () => {};
}
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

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
      <MemoryRouter initialEntries={[`${BASE}/analytics`]}>
        <Routes>
          <Route path="/tenants/:tenantId/projects/:projectId/analytics" element={<AnalyticsPage />} />
        </Routes>
      </MemoryRouter>
    </TooltipProvider>,
  );
}

const emptyOverview = {
  leads: { total: 0, byStatus: [], perDay: [] },
  campaigns: { byStatus: [] },
  agentExecutions: { byStatus: [] },
};

const emptySite = {
  periodDays: 30,
  uniqueVisitors: 0,
  sessions: 0,
  pageviews: 0,
  formSubmissions: 0,
  leadsCaptured: 0,
  conversionRate: null,
  topReferrers: [],
  visitorTrends: [],
};

const emptyGrowth = {
  leadQualification: { qualifiedCount: 0 },
  meetingsBooked: { totalInPeriod: 0 },
  salesConversion: { wonDeals: 0, lostDeals: 0, winRate: null },
  customerAcquisitionCost: { value: "not_available", reason: "No campaign spend recorded yet." },
  roi: { value: "not_available", reason: "No campaign spend recorded yet." },
};

const emptyFunnel = {
  funnel: {
    discovered: { leads: { count: 0 } },
    qualified: { count: 0 },
    contacted: { count: 0 },
    replied: { count: 0 },
    demo: { count: 0, note: "proxy" },
  },
};

function mockAllEndpoints(overrides: Partial<Record<string, unknown>> = {}) {
  apiGet.mockImplementation(async (path: string) => {
    if (path === BASE) return { project: { id: PROJECT_ID, tenant_id: TENANT_ID, name: "Acme Project" } };
    if (path === `${BASE}/analytics/overview`) return overrides.overview ?? emptyOverview;
    if (path.startsWith(`${BASE}/site-analytics`)) return { siteAnalytics: overrides.site ?? emptySite };
    if (path.startsWith(`${BASE}/growth-analytics`)) return { growthAnalytics: overrides.growth ?? emptyGrowth };
    if (path === `${BASE}/analytics/funnel`) return overrides.funnel ?? emptyFunnel;
    if (path.startsWith(`${BASE}/growth-advisor/recommendations`)) return { recommendations: overrides.recommendations ?? [] };
    throw new Error(`Unexpected GET ${path}`);
  });
}

beforeEach(() => {
  apiGet.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("AnalyticsPage — Analytics Center Overview", () => {
  it("renders real KPI values from site-analytics and growth-analytics, never a fabricated number", async () => {
    mockAllEndpoints({
      site: { ...emptySite, uniqueVisitors: 120, sessions: 340, leadsCaptured: 18 },
      growth: {
        ...emptyGrowth,
        leadQualification: { qualifiedCount: 7 },
        meetingsBooked: { totalInPeriod: 4 },
        salesConversion: { wonDeals: 2, lostDeals: 1, winRate: 0.667 },
      },
    });

    renderPage();

    expect(await screen.findByText("120")).toBeInTheDocument();
    expect(screen.getByText("340")).toBeInTheDocument();
    expect(screen.getByText("18")).toBeInTheDocument();
    expect(screen.getByText("7")).toBeInTheDocument();
    expect(screen.getByText("4")).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();
  });

  it("shows 'Not available' for revenue/CAC when no spend has been recorded, never a guessed number", async () => {
    mockAllEndpoints();

    renderPage();

    expect(await screen.findAllByText("Not available")).not.toHaveLength(0);
  });

  it("renders the real 5-stage funnel (leads/qualified/contacted/replied/demo), and never shows a fabricated 'won' stage", async () => {
    mockAllEndpoints({
      funnel: {
        funnel: {
          discovered: { leads: { count: 100 } },
          qualified: { count: 40 },
          contacted: { count: 20 },
          replied: { count: 10 },
          demo: { count: 3, note: "proxy" },
        },
      },
    });

    renderPage();

    expect(await screen.findByText("Conversion funnel")).toBeInTheDocument();
    expect(screen.getByText("Leads")).toBeInTheDocument();
    expect(screen.getByText("Demo booked (proxy)")).toBeInTheDocument();
    expect(screen.queryByText(/^Won$/)).not.toBeInTheDocument();
  });

  it("changing the date range refetches site-analytics and growth-analytics with the new sinceDays, not the funnel (which has no date range)", async () => {
    const user = userEvent.setup();
    mockAllEndpoints();

    renderPage();
    await screen.findByText("Analytics Center");

    apiGet.mockClear();
    await user.click(screen.getByRole("combobox"));
    await user.click(await screen.findByRole("option", { name: "Last 7 days" }));

    expect(apiGet).toHaveBeenCalledWith(expect.stringContaining("/site-analytics?sinceDays=7"));
    expect(apiGet).toHaveBeenCalledWith(expect.stringContaining("/growth-analytics?sinceDays=7"));
  });

  it("renders up to 3 real Growth Advisor recommendations, linking to Growth Advisor", async () => {
    mockAllEndpoints({
      recommendations: [
        { id: "r1", title: "Low reply rate", description: "Your reply rate is below target.", suggested_action: "Try a new subject line.", severity: "high" },
        { id: "r2", title: "No campaign spend recorded", description: "CAC can't be computed yet.", suggested_action: null, severity: "medium" },
      ],
    });

    renderPage();

    expect(await screen.findByText("Low reply rate")).toBeInTheDocument();
    expect(screen.getByText("No campaign spend recorded")).toBeInTheDocument();
    const links = screen.getAllByRole("link", { name: /Review in Growth Advisor/ });
    expect(links[0]).toHaveAttribute("href", `${BASE}/growth-advisor`);
  });

  it("shows an honest empty state when there are no open recommendations", async () => {
    mockAllEndpoints();

    renderPage();

    expect(await screen.findByText("No open recommendations")).toBeInTheDocument();
  });

  it("shows a retryable error state when the overview fails to load", async () => {
    apiGet.mockRejectedValue(new Error("network down"));

    renderPage();

    expect(await screen.findByText(/Could not load the Analytics Center overview/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Retry/ })).toBeInTheDocument();
  });
});
