import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QualifiedLeadsSection } from "./QualifiedLeadsSection";
import type { PriorityQueueLead } from "../../api/types";
import type { Deal } from "../../api/types";

const apiGet = vi.fn();

vi.mock("../../api/client", async () => {
  const actual = await vi.importActual<typeof import("../../api/client")>("../../api/client");
  return {
    ...actual,
    api: {
      get: (...args: unknown[]) => apiGet(...args),
    },
  };
});

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_ID = "22222222-2222-2222-2222-222222222222";

function makeLead(overrides: Partial<PriorityQueueLead>): PriorityQueueLead {
  return {
    id: "lead-1",
    name: "Jane Prospect",
    email: "jane@example.com",
    company: "Acme Inc",
    status: "qualified",
    source: "outreach",
    createdAt: "2026-01-01T00:00:00.000Z",
    sourceConfidence: "verified",
    score: { totalScore: 82, whySummary: "Confirmed budget and timeline", nextResearchNote: null, computedAt: "2026-01-01T00:00:00.000Z" },
    ...overrides,
  };
}

function makeDeal(overrides: Partial<Deal>): Deal {
  return {
    id: "deal-1",
    tenant_id: TENANT_ID,
    project_id: PROJECT_ID,
    lead_id: "lead-1",
    stage: "qualified",
    stage_changed_at: "2026-01-01T00:00:00.000Z",
    value_amount: null,
    currency: "USD",
    expected_close_date: null,
    owner_user_id: null,
    name: null,
    description: null,
    product_service: null,
    company_id: null,
    contact_id: null,
    source_campaign_id: null,
    lost_reason: null,
    won_reason: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  } as Deal;
}

// Minimal stand-in for useSalesConversionData's return shape — only the
// fields QualifiedLeadsSection actually reads.
function makeData(deals: Deal[]) {
  return { deals } as unknown as import("./useSalesConversionData").SalesConversionData;
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("QualifiedLeadsSection — duplicate prevention for qualified-lead-to-deal creation", () => {
  it("lists a qualified lead with its real score/reason and a Create deal action when it has no open deal", async () => {
    apiGet.mockResolvedValue({ leads: [makeLead({})], page: 1, pageSize: 100, total: 1 });
    const onCreateDealForLead = vi.fn();
    render(
      <QualifiedLeadsSection tenantId={TENANT_ID} projectId={PROJECT_ID} data={makeData([])} onCreateDealForLead={onCreateDealForLead} />,
    );
    await screen.findByText("Jane Prospect");
    expect(screen.getByText(/Score 82\/100/)).toBeInTheDocument();
    expect(screen.getByText(/Confirmed budget and timeline/)).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Create deal" }));
    expect(onCreateDealForLead).toHaveBeenCalledWith("lead-1");
  });

  it("excludes a qualified lead that already has an open (non-terminal) deal, so it is never offered a second Create deal action for the same conversion", async () => {
    apiGet.mockResolvedValue({ leads: [makeLead({})], page: 1, pageSize: 100, total: 1 });
    render(
      <QualifiedLeadsSection
        tenantId={TENANT_ID}
        projectId={PROJECT_ID}
        data={makeData([makeDeal({ lead_id: "lead-1", stage: "proposal_sent" })])}
        onCreateDealForLead={vi.fn()}
      />,
    );
    await waitFor(() => expect(apiGet).toHaveBeenCalled());
    await screen.findByText("No unconverted qualified leads");
    expect(screen.queryByText("Jane Prospect")).not.toBeInTheDocument();
  });

  it("still lists a qualified lead whose only deal is terminal (won/lost) — a new conversion event is not blocked by closed history", async () => {
    apiGet.mockResolvedValue({ leads: [makeLead({})], page: 1, pageSize: 100, total: 1 });
    render(
      <QualifiedLeadsSection
        tenantId={TENANT_ID}
        projectId={PROJECT_ID}
        data={makeData([makeDeal({ lead_id: "lead-1", stage: "lost" })])}
        onCreateDealForLead={vi.fn()}
      />,
    );
    await screen.findByText("Jane Prospect");
  });
});
