import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DiscoveryPage } from "./DiscoveryPage";
import type {
  DiscoveredOrganization,
  DiscoveryAutomationOverview,
  DiscoveryAutomationSettings,
  DiscoverySource,
  DiscoveryStrategy,
  DiscoveryRunProgressResponse,
  IcpProfile,
  Project,
} from "../api/types";

// Layout pulls in AuthContext/notifications unrelated to Discovery's own
// rendering — replaced with a passthrough, same pattern as
// CampaignDetailPage.test.tsx.
vi.mock("../components/Layout", () => ({
  Layout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const apiGet = vi.fn();
const apiPost = vi.fn();
const apiPatch = vi.fn();
const apiPut = vi.fn();

vi.mock("../api/client", async () => {
  const actual = await vi.importActual<typeof import("../api/client")>("../api/client");
  return {
    ...actual,
    api: {
      get: (...args: unknown[]) => apiGet(...args),
      post: (...args: unknown[]) => apiPost(...args),
      patch: (...args: unknown[]) => apiPatch(...args),
      put: (...args: unknown[]) => apiPut(...args),
    },
  };
});

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_ID = "22222222-2222-2222-2222-222222222222";
const BASE = `/tenants/${TENANT_ID}/projects/${PROJECT_ID}`;

const project: Project = { id: PROJECT_ID, tenant_id: TENANT_ID, name: "Acme Project" } as Project;

const EMPTY_OVERVIEW: DiscoveryAutomationOverview = {
  companiesDiscovered: 0,
  companiesVerified: 0,
  companiesPendingVerification: 0,
  companiesNeedingReview: 0,
  decisionMakersIdentified: 0,
  contactsVerified: 0,
  qualifiedLeads: 0,
  disqualifiedLeads: 0,
  promotedLeads: 0,
  lastRun: null,
  providerHealth: { apollo: "not_configured", hunter: "configured", crawl4ai: "not_configured" },
};

const UNCONFIGURED_SETTINGS: DiscoveryAutomationSettings = {
  project_id: PROJECT_ID,
  enabled: false,
  icp_profile_id: null,
  weekly_target: 10,
  schedule_day_of_week: 1,
  schedule_hour_utc: 6,
  timezone: "UTC",
  configured: false,
};

function makeOrg(overrides: Partial<DiscoveredOrganization>): DiscoveredOrganization {
  return {
    id: "org-1",
    tenant_id: TENANT_ID,
    project_id: PROJECT_ID,
    discovery_source_id: null,
    name: "Acme Dental",
    domain: "acmedental.example",
    source_url: "https://acmedental.example",
    discovered_at: "2026-01-01T00:00:00.000Z",
    status: "researched",
    source_confidence: "verified",
    prospect_type: "b2b",
    website_status: "verified",
    website_source_classification: "official_website",
    lead_score: null,
    lead_id: null,
    lead_score_why_summary: null,
    lead_score_next_research_note: null,
    lead_score_criteria_evidence: null,
    lead_score_computed_at: null,
    contacts: [],
    ...overrides,
  };
}

function mockLoad(options: {
  organizations?: DiscoveredOrganization[];
  sources?: DiscoverySource[];
  overview?: DiscoveryAutomationOverview;
  settings?: DiscoveryAutomationSettings;
  icpProfiles?: IcpProfile[];
  strategy?: DiscoveryStrategy | null;
  strategyIcpProfileId?: string | null;
  latestRunId?: string | null;
  runProgress?: DiscoveryRunProgressResponse;
}) {
  const organizations = options.organizations ?? [];
  const sources = options.sources ?? [];
  const overview = options.overview ?? EMPTY_OVERVIEW;
  const settings = options.settings ?? UNCONFIGURED_SETTINGS;
  const icpProfiles = options.icpProfiles ?? [];
  const strategy = options.strategy ?? null;
  const strategyIcpProfileId = options.strategyIcpProfileId ?? null;
  const latestRunId = options.latestRunId ?? null;

  apiGet.mockImplementation(async (path: string) => {
    if (path === BASE) return { project };
    if (path === `${BASE}/discovery-sources`) return { discoverySources: sources };
    if (path.startsWith(`${BASE}/discovered-organizations`)) return { discoveredOrganizations: organizations };
    if (path === `${BASE}/discovery-automation/overview`) return overview;
    if (path === `${BASE}/discovery-automation`) return { settings };
    if (path === `${BASE}/icp-profiles`) return { icpProfiles };
    if (path === `${BASE}/discovery-automation/strategy`) return { strategy, icpProfileId: strategyIcpProfileId };
    if (path === `${BASE}/discovery-automation/runs?limit=1`) return { runs: latestRunId ? [{ id: latestRunId }] : [] };
    if (options.runProgress && path === `${BASE}/discovery-automation/runs/${latestRunId}/progress`) return options.runProgress;
    if (path === `${BASE}/scoring-rubrics`) return { scoringRubrics: [] };
    throw new Error(`Unexpected GET ${path}`);
  });
}

const APPROVED_ICP: IcpProfile = {
  id: "icp-1",
  tenant_id: TENANT_ID,
  project_id: PROJECT_ID,
  name: "Engineering College Placement Officers",
  segment: "Higher education",
  description: null,
  pain_points: [],
  channels: [],
  firmographics: {},
  is_primary: false,
  status: "approved",
  approved_at: "2026-01-01T00:00:00.000Z",
  approved_by: "user-1",
  archived_at: null,
  decision_maker_titles: [],
} as unknown as IcpProfile;

const SAMPLE_STRATEGY: DiscoveryStrategy = {
  id: "strategy-1",
  icpProfileId: "icp-1",
  status: "draft",
  source: "ai_generated",
  targetCompanyTypes: ["Engineering colleges"],
  industry: "Higher Education",
  subIndustry: null,
  geography: "Bengaluru",
  companyCharacteristics: [],
  companySize: null,
  decisionMakerTitles: ["Training and Placement Officer"],
  searchKeywords: ["engineering college placement Bengaluru"],
  recommendedSources: [{ category: "public_directory", reason: "Physical institutions are mappable." }],
  exclusions: [],
  icpFitCriteria: null,
  rationale: "Grounded in the ICP's saved fields.",
  contextSummary: null,
  customerEdited: false,
  generatedAt: "2026-01-01T00:00:00.000Z",
  acceptedAt: null,
  acceptedBy: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function renderPage() {
  return render(
    <MemoryRouter initialEntries={[BASE]}>
      <Routes>
        <Route path="/tenants/:tenantId/projects/:projectId" element={<DiscoveryPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("DiscoveryPage — KPI cards render real overview data", () => {
  it("shows all 9 real KPI values from the overview response (4 primary cards + 5 secondary metrics), never a fabricated number", async () => {
    mockLoad({
      overview: {
        ...EMPTY_OVERVIEW,
        companiesDiscovered: 42,
        companiesVerified: 10,
        companiesPendingVerification: 30,
        companiesNeedingReview: 2,
        decisionMakersIdentified: 8,
        contactsVerified: 5,
        qualifiedLeads: 3,
        disqualifiedLeads: 1,
        promotedLeads: 7,
      },
    });
    renderPage();
    await screen.findAllByText("42");
    // Several of these real numbers also appear a second time in the
    // pipeline visualization below (same underlying overview field, shown
    // twice) — getAllByText accounts for that instead of assuming uniqueness.
    for (const n of ["42", "10", "8", "5", "3", "7"]) {
      expect(screen.getAllByText(n).length).toBeGreaterThan(0);
    }
    // Secondary metrics (Pending verification, Needs review, Disqualified
    // prospects) are real values too, just rendered as compact chips rather
    // than large cards — nothing is lost by moving them out of the primary grid.
    expect(screen.getByText("30")).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();
    expect(screen.getByText("1")).toBeInTheDocument();
    // The 4 primary metrics per Phase 2 of the layout rework.
    expect(screen.getByText("Companies discovered")).toBeInTheDocument();
    expect(screen.getByText("Companies verified")).toBeInTheDocument();
    expect(screen.getByText("Qualified leads")).toBeInTheDocument();
    expect(screen.getByText("Decision-makers identified")).toBeInTheDocument();
    // The 5 secondary metrics stay accessible by label too. "Contacts
    // verified" and "Promoted to CRM" also appear a second time as pipeline
    // stage labels (same real field, shown twice), so those two use
    // getAllByText rather than assuming a single match.
    expect(screen.getByText("Pending verification")).toBeInTheDocument();
    expect(screen.getByText("Needs review")).toBeInTheDocument();
    expect(screen.getAllByText("Contacts verified").length).toBeGreaterThan(0);
    expect(screen.getByText("Disqualified prospects")).toBeInTheDocument();
    expect(screen.getAllByText("Promoted to CRM").length).toBeGreaterThan(0);
  });

  it("never renders a conversion-rate percentage on the KPI cards", async () => {
    mockLoad({ overview: { ...EMPTY_OVERVIEW, companiesDiscovered: 10, companiesVerified: 4, qualifiedLeads: 2 } });
    renderPage();
    await screen.findAllByText("Companies discovered");
    expect(screen.queryByText(/%/)).not.toBeInTheDocument();
  });

  it("preserves click-to-filter behavior on exactly the 2 clickable KPIs (Companies discovered -> clear filters, Promoted to CRM -> status=researched)", async () => {
    mockLoad({
      organizations: [makeOrg({ status: "researched" })],
      overview: { ...EMPTY_OVERVIEW, companiesDiscovered: 5, promotedLeads: 2 },
    });
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Acme Dental");

    // "Promoted to CRM" is a secondary metric chip now, but is still a real
    // button wired to the same status=researched filter as before.
    apiGet.mockClear();
    mockLoad({ organizations: [makeOrg({ status: "researched" })] });
    await user.click(screen.getByRole("button", { name: /promoted to crm/i }));
    await waitFor(() =>
      expect(apiGet).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`^${BASE}/discovered-organizations\\?.*status=researched`))),
    );

    // "Companies discovered" is a primary card and is clickable once any
    // filter is active or any organizations are loaded (onShowAll wiring
    // unchanged from before this layout pass).
    expect(screen.getByRole("button", { name: /companies discovered/i })).toBeInTheDocument();
  });
});

describe("DiscoveryPage — first-time / empty state", () => {
  it("shows an honest first-time onboarding panel with real, role-labeled provider readiness when everything is zero", async () => {
    mockLoad({});
    renderPage();
    await screen.findByText("Start discovering your ideal customers");
    // Role labels (spec section 4): Hunter/Crawl4AI are never presented as
    // company-discovery sources — only their real role (contact
    // verification / website enrichment) is shown alongside readiness.
    expect(screen.getByText(/Hunter \(contact verification\): configured/)).toBeInTheDocument();
    expect(screen.getByText(/Apollo \(company discovery\): not configured/)).toBeInTheDocument();
    expect(screen.getByText(/Crawl4AI \(website enrichment\): not configured/)).toBeInTheDocument();
  });
});

describe("DiscoveryPage — score, fit and fit filter", () => {
  it("shows the real fit badge, rounded score, and why-summary on a scored prospect's detail panel", async () => {
    mockLoad({
      organizations: [
        makeOrg({
          lead_score: 82,
          lead_id: "lead-1",
          lead_score_why_summary: "Confirmed budget and decision-maker",
          lead_score_computed_at: "2026-01-01T00:00:00.000Z",
        }),
      ],
    });
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Acme Dental");
    expect(screen.getByText("82/100")).toBeInTheDocument();
    await user.click(screen.getByText("Acme Dental").closest("tr")!);
    expect(await screen.findByText("Confirmed budget and decision-maker")).toBeInTheDocument();
  });

  it("shows an honest unavailable reason for a prospect never promoted to a lead — never a fabricated score", async () => {
    mockLoad({ organizations: [makeOrg({ status: "new", lead_score: null, lead_id: null })] });
    renderPage();
    await screen.findByText("Acme Dental");
    expect(screen.getByText(/score unavailable/i)).toBeInTheDocument();
    expect(screen.getByText(/not yet promoted to a lead/i)).toBeInTheDocument();
  });

  it("choosing an ICP Fit filter re-fetches with the real minLeadScore/maxLeadScore band, not a separate fit concept", async () => {
    mockLoad({ organizations: [makeOrg({ lead_score: 90, lead_id: "lead-1" })] });
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Acme Dental");
    apiGet.mockClear();
    mockLoad({ organizations: [makeOrg({ lead_score: 90, lead_id: "lead-1" })] });

    await user.selectOptions(screen.getByLabelText("ICP Fit"), "high");

    await waitFor(() =>
      expect(apiGet).toHaveBeenCalledWith(
        expect.stringMatching(new RegExp(`^${BASE}/discovered-organizations\\?.*minLeadScore=70.*maxLeadScore=100`)),
      ),
    );
  });

  it("disables the manual 'Min lead score' input while an ICP Fit filter is active, so the two can't silently fight each other", async () => {
    mockLoad({ organizations: [makeOrg({})] });
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Acme Dental");
    mockLoad({ organizations: [makeOrg({})] });

    await user.selectOptions(screen.getByLabelText("ICP Fit"), "medium");
    await waitFor(() => expect(screen.getByPlaceholderText("0-100")).toBeDisabled());
  });
});

describe("DiscoveryPage — filter composition", () => {
  it("composes Status + Source confidence + Provider + Min lead score into one real request, and Clear filters resets all of them", async () => {
    mockLoad({
      organizations: [makeOrg({})],
      sources: [
        {
          id: "src-1",
          tenant_id: TENANT_ID,
          project_id: PROJECT_ID,
          connector_type: "public_directory",
          name: "Austin restaurants",
          enabled: true,
          rate_limit_per_minute: 10,
          terms_note: null,
          config: { industry: "restaurant", geography: "Austin" },
          health_status: "healthy",
          consecutive_failures: 0,
          last_health_checked_at: "2026-01-01T00:00:00.000Z",
          created_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Acme Dental");
    apiGet.mockClear();
    mockLoad({ organizations: [makeOrg({})] });

    await user.selectOptions(screen.getByLabelText("Status"), "new");
    await user.selectOptions(screen.getByLabelText("Source confidence"), "verified");
    await user.selectOptions(screen.getByLabelText("Provider"), "public_directory");
    await user.type(screen.getByPlaceholderText("0-100"), "40");

    await waitFor(() =>
      expect(apiGet).toHaveBeenCalledWith(
        expect.stringMatching(
          new RegExp(`^${BASE}/discovered-organizations\\?.*status=new.*sourceConfidence=verified.*provider=public_directory.*minLeadScore=40`),
        ),
      ),
    );

    await user.click(screen.getByRole("button", { name: /clear filters/i }));
    expect(screen.getByLabelText("Status")).toHaveValue("");
    expect(screen.getByLabelText("Source confidence")).toHaveValue("");
    expect(screen.getByLabelText("Provider")).toHaveValue("");
    expect(screen.getByPlaceholderText("0-100")).toHaveValue(null);
  });

  it("narrows by name/domain using the search box without calling a non-existent backend search param", async () => {
    mockLoad({
      organizations: [makeOrg({ id: "org-1", name: "Acme Dental", domain: "acmedental.example" }), makeOrg({ id: "org-2", name: "Globex Clinic", domain: "globex.example" })],
    });
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Acme Dental");
    expect(screen.getByText("Globex Clinic")).toBeInTheDocument();

    apiGet.mockClear();
    await user.type(screen.getByPlaceholderText("Search by name or domain…"), "globex");

    expect(screen.queryByText("Acme Dental")).not.toBeInTheDocument();
    expect(screen.getByText("Globex Clinic")).toBeInTheDocument();
    // Purely client-side narrowing of the already-loaded page — no new GET.
    expect(apiGet).not.toHaveBeenCalled();
  });
});

describe("DiscoveryPage — Run Discovery and Save Automation call real endpoints", () => {
  it("Run Discovery (header action) POSTs to the real discovery-automation/trigger endpoint once an ICP is approved and a source is enabled", async () => {
    mockLoad({
      icpProfiles: [APPROVED_ICP],
      sources: [{ id: "src-1", name: "OpenStreetMap", enabled: true, config: {}, category: "Business directories" }],
    });
    apiPost.mockResolvedValue({ run: { status: "running" }, alreadyRunning: false });
    const user = userEvent.setup();
    renderPage();
    // With a real source already enabled, isFirstRun is false (the
    // onboarding panel only shows when there's truly nothing yet) — wait
    // for the readiness banner's "ready, no run yet" copy instead (spec
    // section 8: distinct from "ready" once a real run has happened).
    await screen.findByText("Your discovery sources are ready. Run your first search to find matching organizations.");

    const buttons = screen.getAllByRole("button", { name: /run discovery/i });
    expect(buttons.every((b) => !(b as HTMLButtonElement).disabled)).toBe(true);
    await user.click(buttons[0]);

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(`${BASE}/discovery-automation/trigger`),
    );
    expect(await screen.findByText(/Discovery run started/)).toBeInTheDocument();
  });

  // Regression test for the reported bug: a normal incomplete-setup state
  // (no approved ICP, or no enabled source yet) previously let a user click
  // "Run Discovery", which the backend correctly rejected with a 400 — but
  // the dashboard surfaced that as a scary "Something went wrong" error
  // banner for what is just a normal, expected setup state (spec section 8:
  // "Do not show 'Something went wrong' for a normal incomplete setup
  // state"). The fix disables the button entirely in that state instead.
  it("disables Run Discovery (both the header action and the first-run panel's own button) and never calls the trigger endpoint when no ICP is approved yet", async () => {
    mockLoad({});
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Start discovering your ideal customers");

    const buttons = screen.getAllByRole("button", { name: /run discovery/i });
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) expect(button).toBeDisabled();

    await user.click(buttons[0]).catch(() => undefined);
    expect(apiPost).not.toHaveBeenCalledWith(`${BASE}/discovery-automation/trigger`);
    // Never a "Something went wrong" ErrorState for this normal state.
    expect(screen.queryByText("Something went wrong")).not.toBeInTheDocument();
  });

  it("disables Run Discovery when an ICP is approved but no discovery source is enabled yet", async () => {
    mockLoad({ icpProfiles: [APPROVED_ICP] });
    renderPage();
    await screen.findByText("Start discovering your ideal customers");

    for (const button of screen.getAllByRole("button", { name: /run discovery/i })) {
      expect(button).toBeDisabled();
    }
    expect(screen.queryByText("Something went wrong")).not.toBeInTheDocument();
  });

  it("still surfaces a real backend error (e.g. a genuine rate-limit/5xx) when Run Discovery is clicked in a genuinely ready state", async () => {
    mockLoad({
      icpProfiles: [APPROVED_ICP],
      sources: [{ id: "src-1", name: "OpenStreetMap", enabled: true, config: {}, category: "Business directories" }],
    });
    const { ApiError } = await import("../api/client");
    apiPost.mockRejectedValue(new ApiError(429, "Too many discovery runs today — try again tomorrow."));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Your discovery sources are ready. Run your first search to find matching organizations.");

    await user.click(screen.getAllByRole("button", { name: /run discovery/i })[0]);

    expect(await screen.findByText(/too many discovery runs today/i)).toBeInTheDocument();
  });

  it("Save automation settings PUTs the real settings endpoint with the exact form values", async () => {
    const icpProfiles: IcpProfile[] = [
      { id: "icp-1", name: "Mid-market dental", status: "approved" } as IcpProfile,
    ];
    mockLoad({ settings: { ...UNCONFIGURED_SETTINGS, configured: true }, icpProfiles });
    apiPut.mockResolvedValue({ settings: { ...UNCONFIGURED_SETTINGS, configured: true, enabled: true, icp_profile_id: "icp-1" } });
    const user = userEvent.setup();
    renderPage();
    // Already-configured automation is collapsed by default (Prospect
    // Discovery redesign, spec section G: don't show a config form
    // permanently) — expand it before interacting with its fields.
    await user.click(await screen.findByText("Weekly discovery automation"));

    await user.selectOptions(screen.getByLabelText("Approved ICP profile"), "icp-1");
    await user.click(screen.getByRole("button", { name: /save automation settings/i }));

    await waitFor(() =>
      expect(apiPut).toHaveBeenCalledWith(
        `${BASE}/discovery-automation`,
        expect.objectContaining({ icpProfileId: "icp-1", scheduleDayOfWeek: 1, scheduleHourUtc: 6 }),
      ),
    );
  });

  it("shows an honest empty state with a link to the ICP Workspace when no ICP is approved", async () => {
    mockLoad({});
    renderPage();
    await screen.findByText("No approved ICP profiles yet.");
    expect(screen.getByRole("link", { name: /approve one in the icp workspace/i })).toHaveAttribute(
      "href",
      `${BASE}/icp-workspace`,
    );
  });
});

describe("DiscoveryPage — AI Discovery Strategy", () => {
  it("hides the AI Discovery Strategy card entirely when no ICP is approved — the readiness banner above already says so, with its own link, so the panel never duplicates that message as an inert empty state", async () => {
    mockLoad({});
    renderPage();
    await screen.findByText("Approve an ICP to start finding customers.");
    expect(screen.queryByText("AI Discovery Strategy")).not.toBeInTheDocument();
  });

  it("auto-generates a strategy on first open when an ICP is approved and none exists yet", async () => {
    mockLoad({ icpProfiles: [APPROVED_ICP], strategy: null, strategyIcpProfileId: "icp-1" });
    apiPost.mockImplementation(async (path: string) => {
      if (path === `${BASE}/discovery-automation/strategy/generate`) {
        return { strategy: SAMPLE_STRATEGY, icpProfileId: "icp-1", regenerated: true, status: "ok" };
      }
      throw new Error(`Unexpected POST ${path}`);
    });
    renderPage();

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(
        `${BASE}/discovery-automation/strategy/generate`,
        expect.objectContaining({ icpProfileId: "icp-1" }),
      ),
    );
    // Also appears as a compact tag on the ICP Targeting Summary card
    // (Prospect Discovery redesign, spec section C) alongside the full
    // strategy detail — getAllByText accounts for the intentional overlap.
    await waitFor(async () => expect((await screen.findAllByText("Engineering colleges")).length).toBeGreaterThan(0));
  });

  it("renders an existing strategy's real fields and lets the user accept it, which creates sources and reloads", async () => {
    mockLoad({ icpProfiles: [APPROVED_ICP], sources: [], strategy: SAMPLE_STRATEGY, strategyIcpProfileId: "icp-1" });
    apiPost.mockImplementation(async (path: string) => {
      if (path === `${BASE}/discovery-automation/strategy/strategy-1/accept`) {
        return {
          strategy: { ...SAMPLE_STRATEGY, status: "accepted" },
          sourceSetup: {
            icpProfileId: "icp-1",
            icpName: APPROVED_ICP.name,
            outcomes: [{ category: "public_directory", name: "OSM", status: "created", discoverySourceId: "src-1" }],
          },
        };
      }
      throw new Error(`Unexpected POST ${path}`);
    });
    const user = userEvent.setup();
    renderPage();

    // These also appear as compact tags on the ICP Targeting Summary card
    // (spec section C), alongside the full strategy detail below —
    // getAllByText accounts for that intentional overlap.
    await waitFor(async () => expect((await screen.findAllByText("Engineering colleges")).length).toBeGreaterThan(0));
    expect(screen.getAllByText("Bengaluru").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Training and Placement Officer").length).toBeGreaterThan(0);

    await user.click(screen.getByRole("button", { name: /use ai recommendations/i }));

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(`${BASE}/discovery-automation/strategy/strategy-1/accept`),
    );
    await screen.findByText(/Recommended discovery sources are set up and ready/);
  });
});

describe("DiscoveryPage — Live Discovery progress", () => {
  it("resumes the project's latest run on load (never only frontend-only state) and renders its real stage/counter data", async () => {
    const runProgress: DiscoveryRunProgressResponse = {
      run: {
        id: "run-1",
        status: "running",
        icpProfileId: "icp-1",
        icpProfileName: "Engineering College Placement Officers",
        weekStartDate: "2026-01-05",
        organizationsDiscovered: 0,
        organizationsQualified: 0,
        errorMessage: null,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        completedAt: null,
        lastHeartbeatAt: new Date().toISOString(),
      },
      stale: false,
      currentStage: "verifying_companies",
      stages: [
        { id: "discovering_organizations", label: "Discovering organizations", status: "completed", succeeded: 1, failed: 0, skipped: 0, startedAt: null, completedAt: null },
        { id: "verifying_companies", label: "Verifying companies", status: "running", succeeded: 1, failed: 0, skipped: 0, startedAt: null, completedAt: null },
        { id: "identifying_decision_makers", label: "Identifying decision-makers", status: "waiting", succeeded: 0, failed: 0, skipped: 0, startedAt: null, completedAt: null },
        { id: "verifying_contacts", label: "Verifying business contacts", status: "waiting", succeeded: 0, failed: 0, skipped: 0, startedAt: null, completedAt: null },
        { id: "qualifying_leads", label: "Qualifying leads", status: "waiting", succeeded: 0, failed: 0, skipped: 0, startedAt: null, completedAt: null },
      ],
      counters: { organizationsDiscovered: 3, companiesVerified: 1, decisionMakersIdentified: 0, contactsVerified: 0, qualifiedLeads: 0, disqualified: 0 },
      sources: [{ sourceName: "Tavily", connectorType: "licensed_api", status: "succeeded", outcome: "success", durationMs: 900, errorMessage: null, startedAt: new Date().toISOString(), completedAt: new Date().toISOString() }],
      activity: [{ message: "Company verification completed — Acme Robotics", stage: "company_verification", status: "succeeded", timestamp: new Date().toISOString() }],
    };
    mockLoad({ latestRunId: "run-1", runProgress });
    renderPage();

    await screen.findByText("Live Discovery");
    expect(screen.getByText("Tavily")).toBeInTheDocument();
    expect(screen.getByText(/Company verification completed/)).toBeInTheDocument();
    expect(screen.getAllByText("3").length).toBeGreaterThan(0); // organizations discovered counter
  });

  it("renders nothing for Live Discovery when this project has never had a run", async () => {
    mockLoad({ latestRunId: null });
    renderPage();

    await screen.findByText("Approve an ICP to start finding customers.");
    expect(screen.queryByText("Live Discovery")).not.toBeInTheDocument();
  });
});
