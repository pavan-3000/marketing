import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DealDetailPage } from "./DealDetailPage";
import type { Deal, DealOutreach, Lead, Project } from "../api/types";

// Layout, ActivityTimeline and NotesPanel each pull in their own unrelated
// API calls (notifications, lead activity, notes) — replaced with
// passthroughs so these tests exercise only DealDetailPage's own Outreach
// tab logic, same convention CampaignDetailPage.test.tsx already uses for
// Layout.
vi.mock("../components/Layout", () => ({
  Layout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("../components/ActivityTimeline", () => ({
  ActivityTimeline: () => <div data-testid="activity-timeline-stub" />,
}));
vi.mock("../components/NotesPanel", () => ({
  NotesPanel: () => <div data-testid="notes-panel-stub" />,
}));

const apiGet = vi.fn();

vi.mock("../api/client", async () => {
  const actual = await vi.importActual<typeof import("../api/client")>("../api/client");
  return {
    ...actual,
    api: { get: (...args: unknown[]) => apiGet(...args), patch: vi.fn(), post: vi.fn() },
  };
});

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_ID = "22222222-2222-2222-2222-222222222222";
const DEAL_ID = "33333333-3333-3333-3333-333333333333";
const LEAD_ID = "44444444-4444-4444-4444-444444444444";
const SEQUENCE_ID = "55555555-5555-5555-5555-555555555555";

const project: Project = { id: PROJECT_ID, tenant_id: TENANT_ID, name: "Acme Project" } as Project;

function makeDeal(overrides: Partial<Deal> = {}): Deal {
  return {
    id: DEAL_ID,
    tenant_id: TENANT_ID,
    project_id: PROJECT_ID,
    lead_id: LEAD_ID,
    stage: "qualified",
    name: "Acme — Platform deal",
    currency: "USD",
    description: null,
    product_service: null,
    company_id: null,
    contact_id: null,
    source_campaign_id: null,
    value_amount: "5000",
    expected_close_date: null,
    owner_user_id: null,
    created_by: null,
    lost_reason: null,
    won_reason: null,
    stage_changed_at: "2026-01-01T00:00:00.000Z",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const lead: Lead = { id: LEAD_ID, name: "Jane Prospect", email: "jane@example.com" } as Lead;

function emptyOutreach(): DealOutreach {
  return {
    available: true,
    leadId: LEAD_ID,
    summary: {
      sequenceCount: 0,
      activeSequenceCount: 0,
      messagesPreparedCount: 0,
      messagesApprovedCount: 0,
      repliesReceivedCount: 0,
      latestCommunicationAt: null,
    },
    sequences: [],
    timeline: [],
    replies: [],
  };
}

function baseRoutes(deal: Deal, outreach: DealOutreach) {
  apiGet.mockImplementation(async (path: string) => {
    if (path === `/tenants/${TENANT_ID}/projects/${PROJECT_ID}`) return { project };
    if (path === `/tenants/${TENANT_ID}/projects/${PROJECT_ID}/deals/${DEAL_ID}`) return { deal };
    if (path === `/tenants/${TENANT_ID}/projects/${PROJECT_ID}/deals/${DEAL_ID}/health`) {
      return { dealId: DEAL_ID, score: 70, why: ["Real signal"] };
    }
    if (path === `/tenants/${TENANT_ID}/projects/${PROJECT_ID}/meetings?dealId=${DEAL_ID}`) return { meetings: [] };
    if (path === `/tenants/${TENANT_ID}/memberships`) return { memberships: [] };
    if (path === `/tenants/${TENANT_ID}/projects/${PROJECT_ID}/leads/${LEAD_ID}`) return { lead };
    if (path === `/tenants/${TENANT_ID}/projects/${PROJECT_ID}/deals/${DEAL_ID}/ai-assistant/handoff-summary`) {
      throw new Error("not configured"); // caught and ignored by the page
    }
    if (path === `/tenants/${TENANT_ID}/projects/${PROJECT_ID}/deals/${DEAL_ID}/outreach`) return outreach;
    throw new Error(`Unexpected GET ${path}`);
  });
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={[`/tenants/${TENANT_ID}/projects/${PROJECT_ID}/deals/${DEAL_ID}`]}>
      <Routes>
        <Route path="/tenants/:tenantId/projects/:projectId/deals/:dealId" element={<DealDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("DealDetailPage — Outreach tab", () => {
  it("shows the exact empty-state copy when this deal's lead has no outreach history", async () => {
    baseRoutes(makeDeal(), emptyOutreach());
    renderPage();
    await screen.findByText(
      "No outreach activity is linked to this deal yet. Once an associated lead or contact participates in an outreach sequence, its communication history will appear here.",
    );
  });

  it("shows the real sequence this deal's lead is enrolled in, with status, progress and campaign attribution", async () => {
    const outreach: DealOutreach = {
      ...emptyOutreach(),
      summary: {
        sequenceCount: 1,
        activeSequenceCount: 1,
        messagesPreparedCount: 1,
        messagesApprovedCount: 1,
        repliesReceivedCount: 0,
        latestCommunicationAt: "2026-02-01T00:00:00.000Z",
      },
      sequences: [
        {
          enrollmentId: "enr-1",
          sequenceId: SEQUENCE_ID,
          sequenceName: "Q1 Outbound",
          sequenceStatus: "active",
          enrollmentStatus: "active",
          currentStepOrder: 1,
          totalSteps: 4,
          enrolledAt: "2026-01-05T00:00:00.000Z",
          stoppedAt: null,
          campaignId: "camp-1",
          campaignName: "Spring Launch",
          lastActivityAt: "2026-02-01T00:00:00.000Z",
        },
      ],
      timeline: [
        {
          type: "enrolled",
          timestamp: "2026-01-05T00:00:00.000Z",
          summary: 'Enrolled in sequence "Q1 Outbound"',
          detail: "Campaign: Spring Launch",
          channel: null,
          sourceId: "enr-1",
        },
      ],
    };
    baseRoutes(makeDeal(), outreach);
    renderPage();

    await screen.findByText("Q1 Outbound");
    expect(screen.getByText("Spring Launch")).toBeInTheDocument();
    expect(screen.getByText("1 / 4")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "View sequence" })).toHaveAttribute(
      "href",
      `/tenants/${TENANT_ID}/projects/${PROJECT_ID}/follow-ups/${SEQUENCE_ID}`,
    );

    // The empty-state copy must NOT show once real outreach data exists.
    expect(
      screen.queryByText(/No outreach activity is linked to this deal yet/),
    ).not.toBeInTheDocument();
  });

  it("never renders the word 'sent' or 'delivered' for a prepared/approved message — approval is not delivery", async () => {
    const outreach: DealOutreach = {
      ...emptyOutreach(),
      summary: {
        sequenceCount: 0,
        activeSequenceCount: 0,
        messagesPreparedCount: 1,
        messagesApprovedCount: 1,
        repliesReceivedCount: 0,
        latestCommunicationAt: "2026-02-01T00:00:00.000Z",
      },
      timeline: [
        {
          type: "message_prepared",
          timestamp: "2026-01-10T00:00:00.000Z",
          summary: "Message prepared (approved)",
          detail: "Channel(s): email",
          channel: "email",
          sourceId: "draft-1",
        },
        {
          type: "message_approved",
          timestamp: "2026-01-11T00:00:00.000Z",
          summary: "Message approved for sending (approval only — not a delivery confirmation)",
          detail: null,
          channel: "email",
          sourceId: "draft-1",
        },
      ],
    };
    baseRoutes(makeDeal(), outreach);
    renderPage();

    await screen.findByText("Message prepared (approved)");
    const panel = screen.getByText("Message prepared (approved)").closest("section") as HTMLElement;
    expect(panel.textContent?.toLowerCase()).not.toMatch(/\bsent\b/);
    expect(panel.textContent?.toLowerCase()).not.toMatch(/\bdelivered\b/);
  });

  it("shows the real reply classification in the reply history", async () => {
    const outreach: DealOutreach = {
      ...emptyOutreach(),
      summary: { ...emptyOutreach().summary!, repliesReceivedCount: 1 },
      replies: [
        {
          id: "reply-1",
          channel: "email",
          classification: "interested",
          classificationConfidence: "high",
          receivedAt: "2026-02-01T00:00:00.000Z",
          rawContent: "Sounds great, let's set up a call.",
          draftResponseId: null,
        },
      ],
    };
    baseRoutes(makeDeal(), outreach);
    renderPage();

    await screen.findByText("Sounds great, let's set up a call.");
    expect(screen.getByText("interested")).toBeInTheDocument();
  });

  it("falls back to the empty-state copy if the outreach relationship is reported unavailable", async () => {
    baseRoutes(makeDeal(), { ...emptyOutreach(), available: false, reason: "no_lead_linked", leadId: null, summary: null });
    renderPage();
    await waitFor(() =>
      expect(
        screen.getByText(/No outreach activity is linked to this deal yet/),
      ).toBeInTheDocument(),
    );
  });
});
