import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QualifiedLeadsPage } from "./QualifiedLeadsPage";
import type { DiscoveryAutomationOverview, IcpProfile, QualifiedLead } from "../api/types";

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

const overview: DiscoveryAutomationOverview = {
  companiesDiscovered: 10,
  companiesVerified: 6,
  companiesPendingVerification: 4,
  companiesNeedingReview: 0,
  decisionMakersIdentified: 5,
  contactsVerified: 3,
  qualifiedLeads: 1,
  disqualifiedLeads: 2,
  promotedLeads: 0,
  lastRun: null,
  providerHealth: { apollo: "not_configured", hunter: "not_configured", crawl4ai: "not_configured" },
};

const icpProfiles: IcpProfile[] = [
  {
    id: "icp-1",
    tenant_id: TENANT_ID,
    project_id: PROJECT_ID,
    name: "Mid-market SaaS",
    segment: null,
    description: null,
    pain_points: [],
    channels: [],
    firmographics: {},
    is_primary: false,
    status: "approved",
    approved_at: "2026-01-01T00:00:00.000Z",
    approved_by: null,
    archived_at: null,
    decision_maker_titles: [],
    buying_signals: [],
    exclusions: [],
    created_at: "2026-01-01T00:00:00.000Z",
  },
];

function makeLead(overrides: Partial<QualifiedLead>): QualifiedLead {
  return {
    id: "ql-1",
    tenant_id: TENANT_ID,
    project_id: PROJECT_ID,
    organization_id: "org-1",
    icp_profile_id: "icp-1",
    status: "qualified",
    company_verified: true,
    company_reason: 'Company "Acme Dental" (acmedental.example) was confirmed by a real source and has a verifiable domain.',
    decision_maker_found: true,
    decision_maker_reason: "1 relevant decision-maker candidate(s) found via apollo.",
    contact_usable: true,
    contact_reason: "A verified contact (jane@acmedental.example) is on file with a verified email or phone.",
    evidence: {},
    evaluated_at: "2026-01-02T00:00:00.000Z",
    promoted_lead_id: null,
    promoted_at: null,
    created_at: "2026-01-02T00:00:00.000Z",
    updated_at: "2026-01-02T00:00:00.000Z",
    organization_name: "Acme Dental",
    organization_domain: "acmedental.example",
    ...overrides,
  };
}

function mockLoad(leads: QualifiedLead[]) {
  apiGet.mockImplementation(async (path: string) => {
    if (path === `${BASE}/discovery-automation/overview`) return overview;
    if (path === `${BASE}/icp-profiles`) return { icpProfiles };
    if (path.startsWith(`${BASE}/qualified-leads/`) && path.endsWith("/detail")) {
      return {
        organization: {},
        qualification: null,
        icpScores: [],
        verifications: [],
        latestVerification: null,
        decisionMakers: null,
        contacts: [],
        stageHistory: [],
      };
    }
    if (path.startsWith(`${BASE}/qualified-leads`)) return { qualifiedLeads: leads };
    throw new Error(`Unexpected GET ${path}`);
  });
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={[BASE]}>
      <Routes>
        <Route path="/tenants/:tenantId/projects/:projectId" element={<QualifiedLeadsPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("QualifiedLeadsPage — the backend's own 3-requirement evidence, never a re-derived score", () => {
  it("renders the backend's real pass/fail reasons for each requirement, not a score", async () => {
    mockLoad([makeLead({})]);
    renderPage();
    await screen.findByText("Acme Dental");
    expect(screen.getByText(/confirmed by a real source and has a verifiable domain/i)).toBeInTheDocument();
    expect(screen.getByText(/relevant decision-maker candidate/i)).toBeInTheDocument();
    expect(screen.getByText(/verified contact.*is on file with a verified email or phone/i)).toBeInTheDocument();
    expect(screen.getByText("ICP: Mid-market SaaS")).toBeInTheDocument();
  });

  it("shows an honest empty state, never a fabricated row, when nothing is qualified yet", async () => {
    mockLoad([]);
    renderPage();
    await screen.findByText(/no qualified companies yet/i);
  });

  it("lets a fully qualified lead be promoted to the CRM via the existing promote-to-lead action", async () => {
    mockLoad([makeLead({})]);
    apiPost.mockResolvedValue({});
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Acme Dental");

    const promoteButton = screen.getByRole("button", { name: /promote to crm/i });
    expect(promoteButton).not.toBeDisabled();
    mockLoad([makeLead({})]);
    await user.click(promoteButton);

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(`${BASE}/discovered-organizations/org-1/promote-to-lead`),
    );
  });

  it("disables Promote to CRM for a disqualified prospect — only a fully qualified lead can be promoted", async () => {
    mockLoad([
      makeLead({
        status: "disqualified",
        contact_usable: false,
        contact_reason: "No verified, reachable contact (verified email or phone) exists for this organization yet.",
      }),
    ]);
    renderPage();
    const user = userEvent.setup();
    await screen.findByText("Acme Dental");
    await user.click(screen.getByRole("tab", { name: "Disqualified" }));
    await screen.findByText(/no verified, reachable contact/i);
    expect(screen.getByRole("button", { name: /promote to crm/i })).toBeDisabled();
  });
});
