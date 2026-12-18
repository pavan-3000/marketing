import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { CreateCampaignWizard } from "./CreateCampaignWizard";
import type { Campaign } from "../../api/types";

const apiGet = vi.fn();
const apiPost = vi.fn();
const apiPatch = vi.fn();

vi.mock("../../api/client", async () => {
  const actual = await vi.importActual<typeof import("../../api/client")>("../../api/client");
  return {
    ...actual,
    api: {
      get: (...args: unknown[]) => apiGet(...args),
      post: (...args: unknown[]) => apiPost(...args),
      patch: (...args: unknown[]) => apiPatch(...args),
    },
  };
});

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_ID = "22222222-2222-2222-2222-222222222222";
const CAMPAIGN_ID = "33333333-3333-3333-3333-333333333333";

function makeCampaign(overrides: Partial<Campaign> = {}): Campaign {
  return {
    id: CAMPAIGN_ID,
    tenant_id: TENANT_ID,
    project_id: PROJECT_ID,
    name: "Q1 Launch",
    channel: "email",
    objective: null,
    audience_description: null,
    status: "draft",
    scheduled_at: null,
    end_at: null,
    created_by: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    generation_source: "manual",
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

beforeEach(() => {
  apiGet.mockReset();
  apiPost.mockReset();
  apiPatch.mockReset();
});

function renderWizard(onDone = vi.fn()) {
  return render(
    <CreateCampaignWizard
      open
      onOpenChange={() => {}}
      tenantId={TENANT_ID}
      projectId={PROJECT_ID}
      icpOptions={[]}
      onDone={onDone}
    />,
  );
}

describe("CreateCampaignWizard", () => {
  it("step 1 'Next' creates a real draft campaign via POST /campaigns, then advances to step 2", async () => {
    apiPost.mockResolvedValueOnce({ campaign: makeCampaign({ name: "Q1 Launch" }) });
    const user = userEvent.setup();
    renderWizard();

    await user.type(screen.getByPlaceholderText("e.g. Q1 Cloud Consulting Push"), "Q1 Launch");
    await user.click(screen.getByRole("button", { name: "Next" }));

    await waitFor(() => expect(apiPost).toHaveBeenCalledWith(
      `/tenants/${TENANT_ID}/projects/${PROJECT_ID}/campaigns`,
      expect.objectContaining({ name: "Q1 Launch" }),
    ));
    await waitFor(() => expect(screen.getByText("Approved ICP")).toBeInTheDocument());
  });

  it("the landing page step's 'Create a landing page' option POSTs with this campaign's real id, never a placeholder", async () => {
    apiPost.mockResolvedValueOnce({ campaign: makeCampaign({ name: "Q1 Launch" }) });
    apiPatch.mockResolvedValueOnce({ campaign: makeCampaign({ name: "Q1 Launch" }) });
    apiPost.mockResolvedValueOnce({ landingPage: { id: "lp-1", slug: "q1-launch", campaign_id: CAMPAIGN_ID } });
    const user = userEvent.setup();
    renderWizard();

    await user.type(screen.getByPlaceholderText("e.g. Q1 Cloud Consulting Push"), "Q1 Launch");
    await user.click(screen.getByRole("button", { name: "Next" }));
    await waitFor(() => expect(screen.getByText("Approved ICP")).toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "Next" })); // audience step -> landing page step
    await waitFor(() => expect(screen.getByText("Create a landing page")).toBeInTheDocument());

    await user.click(screen.getByText("Create a landing page"));
    await user.type(screen.getByPlaceholderText("cloud-consulting"), "q1-launch");
    await user.type(screen.getByPlaceholderText("Cloud Consulting"), "Q1 Launch");
    await user.click(screen.getByRole("button", { name: "Next" }));

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(
        `/tenants/${TENANT_ID}/projects/${PROJECT_ID}/landing-pages`,
        expect.objectContaining({ slug: "q1-launch", title: "Q1 Launch", campaignId: CAMPAIGN_ID }),
      ),
    );
  });

  it("'Discard' on step 1, after a draft was already created, rejects the real draft via the existing reject endpoint", async () => {
    apiPost.mockResolvedValueOnce({ campaign: makeCampaign({ name: "Q1 Launch" }) });
    apiPost.mockResolvedValueOnce({});
    const onDone = vi.fn();
    const user = userEvent.setup();
    renderWizard(onDone);

    await user.type(screen.getByPlaceholderText("e.g. Q1 Cloud Consulting Push"), "Q1 Launch");
    await user.click(screen.getByRole("button", { name: "Next" }));
    await waitFor(() => expect(screen.getByText("Approved ICP")).toBeInTheDocument());

    await user.click(screen.getByRole("button", { name: "Back" }));
    await user.click(screen.getByRole("button", { name: "Discard" }));

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(`/tenants/${TENANT_ID}/projects/${PROJECT_ID}/campaigns/${CAMPAIGN_ID}/reject`, {}),
    );
    expect(onDone).toHaveBeenCalled();
  });
});
