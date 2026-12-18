import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CampaignDetailPage } from "./CampaignDetailPage";
import type { Approval, Campaign, CampaignMember, Lead, Project } from "../api/types";

// Layout pulls in AuthContext + its own notification/project API calls that
// are unrelated to this page's approve/reject behavior — replaced with a
// passthrough so these tests exercise only CampaignDetailPage's own logic.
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
const CAMPAIGN_ID = "33333333-3333-3333-3333-333333333333";
const APPROVAL_ID = "44444444-4444-4444-4444-444444444444";

const project: Project = { id: PROJECT_ID, tenant_id: TENANT_ID, name: "Acme Project" } as Project;

function makeCampaign(overrides: Partial<Campaign>): Campaign {
  return {
    id: CAMPAIGN_ID,
    tenant_id: TENANT_ID,
    project_id: PROJECT_ID,
    name: "Q1 Email Nurture",
    channel: "email",
    objective: "Book demos",
    audience_description: "Mid-market SaaS buyers",
    status: "pending_approval",
    scheduled_at: null,
    end_at: null,
    created_by: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    generation_source: "ai",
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

function mockLoad(campaign: Campaign, approvals: Approval[], members: CampaignMember[] = [], leads: Lead[] = []) {
  apiGet.mockImplementation(async (path: string) => {
    if (path === `/tenants/${TENANT_ID}/projects/${PROJECT_ID}`) return { project };
    if (path === `/tenants/${TENANT_ID}/projects/${PROJECT_ID}/campaigns/${CAMPAIGN_ID}`) {
      return { campaign, members, approvals };
    }
    if (path === `/tenants/${TENANT_ID}/projects/${PROJECT_ID}/leads`) return { leads };
    if (path === `/tenants/${TENANT_ID}/projects/${PROJECT_ID}/campaign-attribution/${CAMPAIGN_ID}`) {
      return {
        campaignAttribution: {
          member_count: 0,
          active_member_count: 0,
          sequence_enrollment_count: 0,
          sequence_active_count: 0,
          sequence_completed_count: 0,
          conversion_count: 0,
          unsubscribed_count: 0,
          bounced_count: 0,
          stopped_for_reply_count: 0,
          reply_count: 0,
          interested_reply_count: 0,
          post_count: 0,
          post_queued_count: 0,
          post_published_count: 0,
          post_failed_count: 0,
          landing_page_count: 0,
        },
      };
    }
    throw new Error(`Unexpected GET ${path}`);
  });
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={[`/tenants/${TENANT_ID}/projects/${PROJECT_ID}/campaigns/${CAMPAIGN_ID}`]}>
      <Routes>
        <Route
          path="/tenants/:tenantId/projects/:projectId/campaigns/:campaignId"
          element={<CampaignDetailPage />}
        />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("CampaignDetailPage — inline approve/reject", () => {
  it("shows Approve/Reject only while pending_approval, and no re-approve button once approved", async () => {
    mockLoad(makeCampaign({ status: "pending_approval" }), [
      { id: APPROVAL_ID, status: "pending", requested_by: null, reviewed_by: null, reason: null, decision_notes: null, requested_at: "2026-01-01T00:00:00.000Z", reviewed_at: null },
    ]);
    renderPage();
    await screen.findByRole("heading", { name: /q1 email nurture/i });
    expect(screen.getByRole("button", { name: "Approve" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reject" })).toBeInTheDocument();
  });

  it("approved campaign shows no Approve/Reject buttons and an honest approved callout", async () => {
    mockLoad(makeCampaign({ status: "approved" }), [
      { id: APPROVAL_ID, status: "approved", requested_by: null, reviewed_by: "u1", reason: null, decision_notes: null, requested_at: "2026-01-01T00:00:00.000Z", reviewed_at: "2026-01-02T00:00:00.000Z" },
    ]);
    renderPage();
    await screen.findByRole("heading", { name: /q1 email nurture/i });
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reject" })).not.toBeInTheDocument();
    expect(screen.getByText(/only means a human signed off/i)).toBeInTheDocument();
  });

  it("shows real execution-evidence counts from the campaign-attribution endpoint, never fabricated", async () => {
    const campaign = makeCampaign({ status: "approved" });
    apiGet.mockImplementation(async (path: string) => {
      if (path === `/tenants/${TENANT_ID}/projects/${PROJECT_ID}`) return { project };
      if (path === `/tenants/${TENANT_ID}/projects/${PROJECT_ID}/campaigns/${CAMPAIGN_ID}`) {
        return { campaign, members: [], approvals: [] };
      }
      if (path === `/tenants/${TENANT_ID}/projects/${PROJECT_ID}/leads`) return { leads: [] };
      if (path === `/tenants/${TENANT_ID}/projects/${PROJECT_ID}/campaign-attribution/${CAMPAIGN_ID}`) {
        return {
          campaignAttribution: {
            member_count: 12,
            active_member_count: 8,
            sequence_enrollment_count: 10,
            sequence_active_count: 6,
            sequence_completed_count: 4,
            conversion_count: 2,
            unsubscribed_count: 0,
            bounced_count: 0,
            stopped_for_reply_count: 1,
            reply_count: 3,
            interested_reply_count: 1,
            post_count: 5,
            post_queued_count: 1,
            post_published_count: 3,
            post_failed_count: 1,
            landing_page_count: 2,
          },
        };
      }
      throw new Error(`Unexpected GET ${path}`);
    });

    renderPage();
    await screen.findByRole("heading", { name: /q1 email nurture/i });
    await screen.findByText(/5 total — 1 queued\/scheduled, 3 confirmed published, 1 failed/);
    expect(screen.getByText(/10 total — 6 active, 4 completed/)).toBeInTheDocument();
  });

  it("rejected campaign shows the persisted reason from the real approval row", async () => {
    mockLoad(makeCampaign({ status: "rejected" }), [
      {
        id: APPROVAL_ID,
        status: "rejected",
        requested_by: null,
        reviewed_by: "u1",
        reason: null,
        decision_notes: "Audience overlaps with an active campaign",
        requested_at: "2026-01-01T00:00:00.000Z",
        reviewed_at: "2026-01-02T00:00:00.000Z",
      },
    ]);
    renderPage();
    await screen.findByRole("heading", { name: /q1 email nurture/i });
    expect(screen.getByText(/Audience overlaps with an active campaign/)).toBeInTheDocument();
  });

  it("clicking Approve opens a confirmation dialog; Cancel closes it without calling the API", async () => {
    const user = userEvent.setup();
    mockLoad(makeCampaign({ status: "pending_approval" }), [
      { id: APPROVAL_ID, status: "pending", requested_by: null, reviewed_by: null, reason: null, decision_notes: null, requested_at: "2026-01-01T00:00:00.000Z", reviewed_at: null },
    ]);
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Approve" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(/No email, social post, or ad spend is sent/i);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(apiPost).not.toHaveBeenCalled();
  });

  it("confirming Approve calls the real decision endpoint, stays on the same page, and reflects the fresh status", async () => {
    const user = userEvent.setup();
    const pendingCampaign = makeCampaign({ status: "pending_approval" });
    mockLoad(pendingCampaign, [
      { id: APPROVAL_ID, status: "pending", requested_by: null, reviewed_by: null, reason: null, decision_notes: null, requested_at: "2026-01-01T00:00:00.000Z", reviewed_at: null },
    ]);
    apiPost.mockImplementation(async () => {
      // After a real 2xx, the next load() call must see the campaign as approved.
      mockLoad(makeCampaign({ status: "approved" }), [
        { id: APPROVAL_ID, status: "approved", requested_by: null, reviewed_by: "u1", reason: null, decision_notes: null, requested_at: "2026-01-01T00:00:00.000Z", reviewed_at: "2026-01-02T00:00:00.000Z" },
      ]);
      return { approval: { id: APPROVAL_ID, status: "approved" } };
    });

    renderPage();
    await user.click(await screen.findByRole("button", { name: "Approve" }));
    await user.click(screen.getByRole("button", { name: "Approve" }));

    await waitFor(() => expect(apiPost).toHaveBeenCalledWith(
      `/tenants/${TENANT_ID}/approvals/${APPROVAL_ID}/decision`,
      { decision: "approved", notes: undefined },
    ));
    // Still on the detail route for this same campaign (no navigation away).
    expect(screen.getByRole("heading", { name: /q1 email nurture/i })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(/only means a human signed off/i)).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
  });

  it("disables Confirm while the request is in flight and prevents a second submit", async () => {
    const user = userEvent.setup();
    mockLoad(makeCampaign({ status: "pending_approval" }), [
      { id: APPROVAL_ID, status: "pending", requested_by: null, reviewed_by: null, reason: null, decision_notes: null, requested_at: "2026-01-01T00:00:00.000Z", reviewed_at: null },
    ]);
    let resolvePost!: (v: unknown) => void;
    apiPost.mockImplementation(() => new Promise((resolve) => { resolvePost = resolve; }));

    renderPage();
    await user.click(await screen.findByRole("button", { name: "Approve" }));
    const confirmButton = screen.getByRole("button", { name: "Approve" });
    await user.click(confirmButton);

    await waitFor(() => expect(confirmButton).toBeDisabled());
    await user.click(confirmButton); // second click while in flight — must not fire a second request
    expect(apiPost).toHaveBeenCalledTimes(1);

    resolvePost({ approval: { id: APPROVAL_ID, status: "approved" } });
  });

  it("on a failed decision, shows the real error inline and leaves the campaign's status unchanged", async () => {
    const user = userEvent.setup();
    mockLoad(makeCampaign({ status: "pending_approval" }), [
      { id: APPROVAL_ID, status: "pending", requested_by: null, reviewed_by: null, reason: null, decision_notes: null, requested_at: "2026-01-01T00:00:00.000Z", reviewed_at: null },
    ]);
    const { ApiError } = await vi.importActual<typeof import("../api/client")>("../api/client");
    apiPost.mockRejectedValueOnce(new ApiError(409, "Only a pending approval can be decided"));

    renderPage();
    await user.click(await screen.findByRole("button", { name: "Approve" }));
    await user.click(screen.getByRole("button", { name: "Approve" }));

    expect(await screen.findByText("Only a pending approval can be decided")).toBeInTheDocument();
    // Dialog stays open (not an optimistic close) and the real status is untouched.
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    expect(screen.getAllByText(/pending approval/i).length).toBeGreaterThan(0);
  });

  it("reject dialog sends the optional reason as decision_notes via the existing endpoint", async () => {
    const user = userEvent.setup();
    mockLoad(makeCampaign({ status: "pending_approval" }), [
      { id: APPROVAL_ID, status: "pending", requested_by: null, reviewed_by: null, reason: null, decision_notes: null, requested_at: "2026-01-01T00:00:00.000Z", reviewed_at: null },
    ]);
    apiPost.mockResolvedValueOnce({ approval: { id: APPROVAL_ID, status: "rejected" } });

    renderPage();
    await user.click(await screen.findByRole("button", { name: "Reject" }));
    await screen.findByRole("alertdialog");
    await user.type(screen.getByPlaceholderText(/why is this campaign being rejected/i), "Budget too low");
    await user.click(screen.getByRole("button", { name: "Reject" }));

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(`/tenants/${TENANT_ID}/approvals/${APPROVAL_ID}/decision`, {
        decision: "rejected",
        notes: "Budget too low",
      }),
    );
  });
});
