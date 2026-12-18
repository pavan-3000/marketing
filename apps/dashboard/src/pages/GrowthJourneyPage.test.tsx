import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GrowthJourneyPage } from "./GrowthJourneyPage";
import { JOURNEY_STAGE_KEYS } from "./growth-journey/journeyLogic";
import type { JourneyResponse, JourneyStage, JourneyStageKey, Project, Tenant } from "../api/types";

vi.mock("../components/Layout", () => ({
  Layout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("../auth/AuthContext", () => ({
  useAuth: () => ({ user: { fullName: "Maya Patel", email: "maya@example.com" } }),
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

const tenant: Tenant = { id: TENANT_ID, name: "Acme Co" } as Tenant;
const project: Project = { id: PROJECT_ID, tenant_id: TENANT_ID, name: "Acme Project" } as Project;

function stage(key: JourneyStageKey, overrides: Partial<JourneyStage> = {}): JourneyStage {
  return {
    key,
    status: "not_started",
    evidence: "0 thing(s) recorded",
    dismissed: false,
    lastViewedAt: null,
    route: "whatever",
    ...overrides,
  };
}

/** 2 completed, 1 skipped, "icp" is the current (first incomplete/undismissed) stage, rest upcoming. */
function makeMixedJourney(): JourneyResponse {
  const stages = JOURNEY_STAGE_KEYS.map((key, i) => {
    if (i < 2) return stage(key, { status: "completed", evidence: `${i + 3} real thing(s) recorded` });
    if (i === 2) return stage(key, { dismissed: true });
    return stage(key);
  });
  return {
    stages,
    currentStage: "icp",
    overallProgressPct: Math.round((2 / 9) * 100),
    completedCount: 2,
    inProgressCount: 0,
    notStartedCount: 7,
  };
}

function mockLoad(journey: JourneyResponse) {
  apiGet.mockImplementation(async (path: string) => {
    if (path === BASE) return { project };
    if (path === `/tenants/${TENANT_ID}`) return { tenant };
    if (path === `${BASE}/journey`) return journey;
    if (path.startsWith(`${BASE}/growth-advisor/recommendations`)) return { recommendations: [] };
    throw new Error(`Unexpected GET ${path}`);
  });
  apiPost.mockResolvedValue({});
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={[BASE]}>
      <Routes>
        <Route path="/tenants/:tenantId/projects/:projectId" element={<GrowthJourneyPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("GrowthJourneyPage — guided mode", () => {
  it("renders all nine stage cards", async () => {
    mockLoad(makeMixedJourney());
    renderPage();
    await screen.findByTestId(`stage-card-${JOURNEY_STAGE_KEYS[0]}`);
    for (const key of JOURNEY_STAGE_KEYS) {
      expect(screen.getByTestId(`stage-card-${key}`)).toBeInTheDocument();
    }
  });

  it("shows the compact overall progress summary computed from real stage data, not a decorative count", async () => {
    mockLoad(makeMixedJourney());
    renderPage();
    const summary = await screen.findByTestId("stage-progress-summary");
    // 2 completed stages out of 9 — the dismissed/skipped stage must not be counted as completed.
    expect(summary).toHaveTextContent("2 of 9 stages completed");
  });

  it("marks completed stages with a check and green styling, distinct from skipped and upcoming", async () => {
    mockLoad(makeMixedJourney());
    renderPage();
    const completedCard = await screen.findByTestId(`stage-card-${JOURNEY_STAGE_KEYS[0]}`);
    expect(completedCard.className).toMatch(/success/);
    expect(within(completedCard).getByText("Done")).toBeInTheDocument();

    const skippedCard = screen.getByTestId(`stage-card-${JOURNEY_STAGE_KEYS[2]}`);
    expect(skippedCard.className).toMatch(/dashed/);
    expect(within(skippedCard).getByText("Skipped")).toBeInTheDocument();
    // Skipped is visually distinct from completed — no success styling.
    expect(skippedCard.className).not.toMatch(/success/);
  });

  it("marks a real in_progress stage with blue styling and an 'In progress' label, distinct from completed/current/upcoming", async () => {
    const journey = makeMixedJourney();
    // icp (currently "current") instead becomes a real in_progress stage —
    // real backend evidence, never a frontend guess.
    const icpIndex = journey.stages.findIndex((s) => s.key === "icp");
    journey.stages[icpIndex] = { ...journey.stages[icpIndex]!, status: "in_progress", evidence: "1 ICP profile(s) exist but none marked primary" };
    mockLoad(journey);
    renderPage();
    const inProgressCard = await screen.findByTestId("stage-card-icp");
    expect(inProgressCard.className).toMatch(/info/);
    expect(within(inProgressCard).getByText("In progress")).toBeInTheDocument();
    expect(inProgressCard.className).not.toMatch(/success/);
  });

  it("shows the overall progress summary's real completed/in-progress/not-started breakdown from the backend, not a recomputed guess", async () => {
    const journey = makeMixedJourney();
    const icpIndex = journey.stages.findIndex((s) => s.key === "icp");
    journey.stages[icpIndex] = { ...journey.stages[icpIndex]!, status: "in_progress" };
    journey.inProgressCount = 1;
    journey.notStartedCount = 6;
    mockLoad(journey);
    renderPage();
    const summary = await screen.findByTestId("stage-progress-summary");
    expect(summary).toHaveTextContent("2 of 9 stages completed");
    expect(screen.getByText("1 in progress")).toBeInTheDocument();
    expect(screen.getByText("6 not started")).toBeInTheDocument();
  });

  it("distinguishes the current stage (aria-current) from whichever stage is merely selected/opened", async () => {
    mockLoad(makeMixedJourney());
    renderPage();
    const currentCard = await screen.findByTestId(`stage-card-icp`); // currentStage is "icp"
    expect(currentCard).toHaveAttribute("aria-current", "step");

    const user = userEvent.setup();
    // Open a different (completed) stage for review — it becomes "selected" without becoming "current".
    const businessSetupCard = screen.getByTestId(`stage-card-${JOURNEY_STAGE_KEYS[0]}`);
    await user.click(businessSetupCard);

    expect(businessSetupCard).toHaveAttribute("aria-pressed", "true");
    expect(businessSetupCard).not.toHaveAttribute("aria-current", "step");
    // The real current stage keeps its aria-current — selecting another stage never overwrites it.
    expect(currentCard).toHaveAttribute("aria-current", "step");
    expect(currentCard).toHaveAttribute("aria-pressed", "false");
  });

  it("clicking a stage card opens its detail panel", async () => {
    mockLoad(makeMixedJourney());
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId(`stage-card-${JOURNEY_STAGE_KEYS[0]}`);
    await user.click(screen.getByTestId(`stage-card-${JOURNEY_STAGE_KEYS[5]}`));
    const detail = screen.getByTestId("stage-detail");
    expect(detail).toHaveAttribute("data-state", "upcoming");
  });

  it("shows completion evidence (not an empty checklist) for a completed stage", async () => {
    mockLoad(makeMixedJourney());
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId(`stage-card-${JOURNEY_STAGE_KEYS[0]}`);
    await user.click(screen.getByTestId(`stage-card-${JOURNEY_STAGE_KEYS[0]}`));
    const detail = screen.getByTestId("stage-detail");
    expect(detail).toHaveAttribute("data-state", "completed");
    expect(within(detail).getByText("Completion evidence")).toBeInTheDocument();
    expect(within(detail).getByText("3 real thing(s) recorded")).toBeInTheDocument();
    // "What this included" replaces the pending-looking "What you'll do" heading.
    expect(within(detail).getByText("What this included")).toBeInTheDocument();
  });

  it("clearly labels a skipped stage and lets the user revisit it, without claiming it is completed", async () => {
    mockLoad(makeMixedJourney());
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId(`stage-card-${JOURNEY_STAGE_KEYS[0]}`);
    await user.click(screen.getByTestId(`stage-card-${JOURNEY_STAGE_KEYS[2]}`));
    const detail = screen.getByTestId("stage-detail");
    expect(detail).toHaveAttribute("data-state", "skipped");
    expect(within(detail).getAllByText("Skipped").length).toBeGreaterThan(0);
    expect(within(detail).getByText(/skipped this stage for now/i)).toBeInTheDocument();
    expect(within(detail).getByRole("link", { name: /Revisit/i })).toBeInTheDocument();
  });

  it("shows the next useful action (not a fabricated percentage) for an incomplete/current stage", async () => {
    mockLoad(makeMixedJourney());
    renderPage();
    const detail = await screen.findByTestId("stage-detail");
    // currentStage is "icp" by default selection.
    expect(detail).toHaveAttribute("data-state", "current");
    expect(within(detail).getByText(/Marked done automatically when/)).toBeInTheDocument();
    expect(within(detail).getByRole("link", { name: "Define your ideal customer" })).toBeInTheDocument();
  });

  it("uses a literal 3x3-on-desktop, 2-column-tablet, 1-column-mobile responsive grid for the stage cards, never a horizontal scroller", async () => {
    mockLoad(makeMixedJourney());
    renderPage();
    const nav = await screen.findByRole("navigation", { name: "Growth Journey stages" });
    const grid = nav.querySelector("div.grid");
    expect(grid).toBeTruthy();
    expect(grid!.className).toMatch(/grid-cols-1/);
    expect(grid!.className).toMatch(/sm:grid-cols-2/);
    expect(grid!.className).toMatch(/lg:grid-cols-3/);
    expect(grid!.className).not.toMatch(/overflow-x-auto/);
  });

  it("gives every stage card a direct 'open this stage' action, in addition to selecting it for the detail panel", async () => {
    mockLoad(makeMixedJourney());
    renderPage();
    const openLink = await screen.findByTestId(`stage-card-open-${JOURNEY_STAGE_KEYS[0]}`);
    expect(openLink.tagName).toBe("A");
    expect(openLink).toHaveAttribute("href");
  });
});

describe("GrowthJourneyPage — condensed mode", () => {
  it("shows the completion confirmation once every stage is completed or dismissed", async () => {
    const stages = JOURNEY_STAGE_KEYS.map((key) => stage(key, { status: "completed" }));
    mockLoad({
      stages,
      currentStage: JOURNEY_STAGE_KEYS[8]!,
      overallProgressPct: 100,
      completedCount: 9,
      inProgressCount: 0,
      notStartedCount: 0,
    });
    renderPage();
    await screen.findByText("Your Growth Journey setup is complete");
    expect(screen.getByRole("link", { name: /Open Growth Overview/i })).toBeInTheDocument();
  });
});
