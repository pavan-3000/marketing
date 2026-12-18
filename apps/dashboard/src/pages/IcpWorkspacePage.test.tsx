import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IcpWorkspacePage } from "./IcpWorkspacePage";
import type { DiscoveryAutomationSettings, IcpProfile, Project } from "../api/types";

vi.mock("../components/Layout", () => ({
  Layout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const apiGet = vi.fn();
const apiPost = vi.fn();
const apiPatch = vi.fn();

vi.mock("../api/client", async () => {
  const actual = await vi.importActual<typeof import("../api/client")>("../api/client");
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
const BASE = `/tenants/${TENANT_ID}/projects/${PROJECT_ID}`;

const project: Project = { id: PROJECT_ID, tenant_id: TENANT_ID, name: "Acme Project" } as Project;

function makeProfile(overrides: Partial<IcpProfile>): IcpProfile {
  return {
    id: "icp-1",
    tenant_id: TENANT_ID,
    project_id: PROJECT_ID,
    name: "Mid-market SaaS",
    segment: "SaaS",
    description: null,
    pain_points: ["Slow onboarding"],
    channels: [],
    firmographics: { industry: "SaaS", geography: "US" },
    is_primary: false,
    status: "draft",
    approved_at: null,
    approved_by: null,
    archived_at: null,
    decision_maker_titles: ["VP of Operations"],
    buying_signals: [],
    exclusions: [],
    created_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const automationSettings: DiscoveryAutomationSettings = {
  project_id: PROJECT_ID,
  enabled: false,
  icp_profile_id: null,
  weekly_target: 10,
  schedule_day_of_week: 1,
  schedule_hour_utc: 6,
  timezone: "UTC",
  configured: false,
};

function mockLoad(profiles: IcpProfile[], automation: DiscoveryAutomationSettings = automationSettings) {
  apiGet.mockImplementation(async (path: string) => {
    if (path === BASE) return { project };
    if (path === `${BASE}/icp-profiles`) return { icpProfiles: profiles };
    if (path === `${BASE}/discovery-automation`) return { settings: automation };
    throw new Error(`Unexpected GET ${path}`);
  });
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={[BASE]}>
      <Routes>
        <Route path="/tenants/:tenantId/projects/:projectId" element={<IcpWorkspacePage />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("IcpWorkspacePage — status lifecycle", () => {
  it("shows draft/approved/archived status badges for real profiles", async () => {
    mockLoad([
      makeProfile({ id: "icp-1", name: "Draft ICP", status: "draft" }),
      makeProfile({ id: "icp-2", name: "Approved ICP", status: "approved" }),
      makeProfile({ id: "icp-3", name: "Archived ICP", status: "archived" }),
    ]);
    renderPage();
    await screen.findByText("Draft ICP");
    expect(screen.getByText("draft")).toBeInTheDocument();
    expect(screen.getByText("approved")).toBeInTheDocument();
    expect(screen.getByText("archived")).toBeInTheDocument();
  });

  it("marks the approved ICP that weekly discovery automation is actually configured to use", async () => {
    mockLoad(
      [makeProfile({ id: "icp-2", name: "Approved ICP", status: "approved" })],
      { ...automationSettings, enabled: true, icp_profile_id: "icp-2", configured: true },
    );
    renderPage();
    await screen.findByText("Approved ICP");
    expect(screen.getByText("Active for weekly discovery")).toBeInTheDocument();
  });

  it("warns, at the moment of editing, that saving will return an approved profile to draft", async () => {
    mockLoad([makeProfile({ id: "icp-2", name: "Approved ICP", status: "approved" })]);
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Approved ICP");

    await user.click(screen.getByRole("button", { name: "Edit" }));

    expect(
      screen.getByText(/saving any change here will return it to/i),
    ).toBeInTheDocument();
  });

  it("shows an honest empty state with no fabricated ICP rows", async () => {
    mockLoad([]);
    renderPage();
    await screen.findByText("No ICP profiles yet");
  });
});

describe("IcpWorkspacePage — AI-Powered ICP Generator", () => {
  it("shows an honest not_configured message without adding any rows", async () => {
    mockLoad([]);
    apiPost.mockResolvedValue({ status: "not_configured", message: null, icpProfiles: [] });
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("No ICP profiles yet");

    await user.click(screen.getByRole("button", { name: "Generate with AI" }));

    expect(apiPost).toHaveBeenCalledWith(`${BASE}/icp-profiles/generate`, { quantity: 3 });
    await screen.findByText(/no ai provider is configured/i);
  });

  it("reloads the list and shows a success message after generating drafts", async () => {
    mockLoad([]);
    apiPost.mockResolvedValue({
      status: "ok",
      message: null,
      icpProfiles: [makeProfile({ id: "icp-ai-1", name: "AI Segment", generation_method: "ai_generated" })],
      actualQuantity: 1,
    });
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("No ICP profiles yet");

    mockLoad([makeProfile({ id: "icp-ai-1", name: "AI Segment", generation_method: "ai_generated", generation_rationale: "Matches your stated focus." })]);
    await user.click(screen.getByRole("button", { name: "Generate with AI" }));

    await screen.findByText("AI Segment");
    expect(screen.getByText("AI-generated")).toBeInTheDocument();
    expect(screen.getByText("Matches your stated focus.")).toBeInTheDocument();
  });

  it("shows a Regenerate button only for a draft AI-generated profile, and calls the regenerate endpoint", async () => {
    mockLoad([makeProfile({ id: "icp-ai-1", name: "AI Segment", generation_method: "ai_generated", status: "draft" })]);
    apiPost.mockResolvedValue({ status: "ok", message: null, icpProfile: makeProfile({ id: "icp-ai-1", name: "AI Segment Updated" }) });
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("AI Segment");

    const regenerateButton = screen.getByRole("button", { name: "Regenerate" });
    await user.click(regenerateButton);

    expect(apiPost).toHaveBeenCalledWith(`${BASE}/icp-profiles/icp-ai-1/regenerate`);
  });

  it("does not show a Regenerate button for a manually-created profile", async () => {
    mockLoad([makeProfile({ id: "icp-1", name: "Manual ICP", generation_method: "manual", status: "draft" })]);
    renderPage();
    await screen.findByText("Manual ICP");
    expect(screen.queryByRole("button", { name: "Regenerate" })).not.toBeInTheDocument();
  });

  it("does not show a Regenerate button for an approved AI-generated profile", async () => {
    mockLoad([makeProfile({ id: "icp-ai-1", name: "AI Segment", generation_method: "ai_generated", status: "approved" })]);
    renderPage();
    await screen.findByText("AI Segment");
    expect(screen.queryByRole("button", { name: "Regenerate" })).not.toBeInTheDocument();
  });
});
