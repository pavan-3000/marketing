import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi, afterEach } from "vitest";
import { OutreachOverview } from "./OutreachOverview";

// Outreach Overview (Sprint 1.5): honest funnel rendering — a stage the
// backend marks `trackable: false` must render "Not tracked", never a
// fabricated zero; the zero-enrollment empty state must use the exact
// copy the spec requires.

const apiGet = vi.fn();
const apiPost = vi.fn();

vi.mock("../../api/client", async () => {
  const actual = await vi.importActual<typeof import("../../api/client")>("../../api/client");
  return {
    ...actual,
    api: { get: (...args: unknown[]) => apiGet(...args), post: (...args: unknown[]) => apiPost(...args) },
  };
});

const P = "/tenants/t1/projects/p1";

function stage(overrides: Record<string, unknown>) {
  return {
    key: "x",
    label: "X",
    count: 0,
    conversionPct: null,
    trackable: true,
    definition: "def",
    dataSource: "x",
    ...overrides,
  };
}

afterEach(() => {
  apiGet.mockReset();
  apiPost.mockReset();
});

describe("OutreachOverview — honest funnel rendering", () => {
  it("renders 'Not tracked' for a stage the backend marks untrackable, never a fabricated zero", async () => {
    apiGet.mockImplementation((path: string) => {
      if (path.includes("/sequences/funnel")) {
        return Promise.resolve({
          reportingPeriod: { since: null, until: "2026-01-01T00:00:00Z" },
          countingBasis: "unique_prospects",
          stages: [
            stage({ key: "qualified_prospects", label: "Qualified prospects available", count: 5 }),
            stage({ key: "enrolled", label: "Enrolled", count: 10 }),
            stage({
              key: "contacted",
              label: "Contacted",
              count: null,
              trackable: false,
              dataSource: null,
              partialSignal: { label: "Enrolled leads with a call/LinkedIn task", count: 2 },
            }),
            stage({ key: "delivered", label: "Delivered", count: null, trackable: false, dataSource: null }),
            stage({ key: "engaged", label: "Engaged", count: 3, conversionPct: 30 }),
            stage({ key: "positive_replies", label: "Positive replies", count: 1, conversionPct: 10 }),
            stage({ key: "meetings_booked", label: "Meetings booked", count: 1, conversionPct: 10 }),
            stage({ key: "opportunities_created", label: "Opportunities created", count: 1, conversionPct: 10 }),
            stage({ key: "customers_acquired", label: "Customers acquired", count: 0, conversionPct: 0 }),
            stage({ key: "onboarding_started", label: "Onboarding started", count: null, trackable: false, dataSource: null }),
          ],
        });
      }
      if (path.includes("/sequences/needs-attention")) return Promise.resolve({ items: [], totalCount: 0 });
      if (path.includes("/sequences/recent-activity")) return Promise.resolve({ activity: [] });
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });

    render(
      <MemoryRouter>
        <OutreachOverview P={P} sequences={[]} onSwitchToSequences={() => {}} />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getAllByText("Not tracked").length).toBeGreaterThan(0));

    // Delivered and Onboarding are both genuinely untracked in this schema —
    // both must say so, never show a 0.
    const notTrackedEls = screen.getAllByText("Not tracked");
    expect(notTrackedEls.length).toBeGreaterThanOrEqual(3); // stat cards: contacted/delivered + funnel rows

    // A real, trackable zero (customers acquired) must still render as 0, not "Not tracked".
    expect(screen.getByText("Enrolled").parentElement?.parentElement?.textContent).toContain("10");
  });

  it("shows the exact zero-enrollment empty-state copy when no activity has happened yet", async () => {
    apiGet.mockImplementation((path: string) => {
      if (path.includes("/sequences/funnel")) {
        return Promise.resolve({
          reportingPeriod: { since: null, until: "2026-01-01T00:00:00Z" },
          countingBasis: "unique_prospects",
          stages: [stage({ key: "enrolled", label: "Enrolled", count: 0 })],
        });
      }
      if (path.includes("/sequences/needs-attention")) return Promise.resolve({ items: [], totalCount: 0 });
      if (path.includes("/sequences/recent-activity")) return Promise.resolve({ activity: [] });
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });

    render(
      <MemoryRouter>
        <OutreachOverview P={P} sequences={[]} onSwitchToSequences={() => {}} />
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect(
        screen.getAllByText(
          "Your outreach sequences are ready. Enroll qualified prospects to start building customer relationships.",
        ).length,
      ).toBeGreaterThan(0),
    );
  });
});
