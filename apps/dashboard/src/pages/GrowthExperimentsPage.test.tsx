import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GrowthExperimentsPage } from "./GrowthExperimentsPage";

vi.mock("../components/Layout", () => ({
  Layout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const apiGet = vi.fn();
const apiPost = vi.fn();
const apiPatch = vi.fn();
const apiDelete = vi.fn();

vi.mock("../api/client", async () => {
  const actual = await vi.importActual<typeof import("../api/client")>("../api/client");
  return {
    ...actual,
    api: {
      get: (...args: unknown[]) => apiGet(...args),
      post: (...args: unknown[]) => apiPost(...args),
      patch: (...args: unknown[]) => apiPatch(...args),
      delete: (...args: unknown[]) => apiDelete(...args),
    },
  };
});

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_ID = "22222222-2222-2222-2222-222222222222";
const BASE = `/tenants/${TENANT_ID}/projects/${PROJECT_ID}`;

function renderPage() {
  render(
    <MemoryRouter initialEntries={[`${BASE}/growth-experiments`]}>
      <Routes>
        <Route path="/tenants/:tenantId/projects/:projectId/growth-experiments" element={<GrowthExperimentsPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

function draftExperiment(overrides: Record<string, unknown> = {}) {
  return {
    id: "exp-1",
    tenant_id: TENANT_ID,
    project_id: PROJECT_ID,
    name: "Hero headline test",
    hypothesis: null,
    target_entity_type: "landing_page",
    target_entity_id: "page-1",
    status: "draft",
    variants: [
      { key: "control", label: "Control", weight: 50 },
      { key: "challenger", label: "Challenger", weight: 50, headline: "New headline" },
    ],
    primary_metric_event: "landing_page_conversion",
    min_sample_size: 100,
    planned_duration_days: 14,
    started_at: null,
    concluded_at: null,
    winning_variant_key: null,
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

beforeEach(() => {
  apiGet.mockReset();
  apiPost.mockReset();
  apiPatch.mockReset();
  apiDelete.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("GrowthExperimentsPage -- empty state", () => {
  it("offers a real Create Experiment button instead of an API-only instruction", async () => {
    apiGet.mockImplementation(async (path: string) => {
      if (path === BASE) return { project: { id: PROJECT_ID, tenant_id: TENANT_ID, name: "Acme" } };
      if (path === `${BASE}/growth-experiments`) return { experiments: [] };
      throw new Error(`Unexpected GET ${path}`);
    });

    renderPage();

    expect(await screen.findByText("No growth experiments yet")).toBeInTheDocument();
    expect(screen.queryByText(/POST \.\.\.\/growth-experiments/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Create Experiment/ })).toBeInTheDocument();
  });
});

describe("GrowthExperimentsPage -- experiment lists split by status", () => {
  it("groups experiments into draft, active, and completed sections", async () => {
    apiGet.mockImplementation(async (path: string) => {
      if (path === BASE) return { project: { id: PROJECT_ID, tenant_id: TENANT_ID, name: "Acme" } };
      if (path === `${BASE}/growth-experiments`) {
        return {
          experiments: [
            draftExperiment({ id: "exp-draft", name: "Draft experiment", status: "draft" }),
            draftExperiment({ id: "exp-active", name: "Active experiment", status: "running" }),
            draftExperiment({
              id: "exp-done",
              name: "Concluded experiment",
              status: "concluded",
              winning_variant_key: "challenger",
            }),
          ],
        };
      }
      throw new Error(`Unexpected GET ${path}`);
    });

    renderPage();

    const draftSection = (await screen.findByText("Draft experiments")).closest("div")!;
    expect(within(draftSection).getByText("Draft experiment")).toBeInTheDocument();

    const activeSection = screen.getByText("Active experiments").closest("div")!;
    expect(within(activeSection).getByText("Active experiment")).toBeInTheDocument();

    const completedSection = screen.getByText("Completed experiments (historical results)").closest("div")!;
    expect(within(completedSection).getByText("Concluded experiment")).toBeInTheDocument();
  });
});

describe("GrowthExperimentsPage -- experiment lifecycle actions", () => {
  it("starts a draft experiment via PATCH status=running", async () => {
    const user = userEvent.setup();
    apiGet.mockImplementation(async (path: string) => {
      if (path === BASE) return { project: { id: PROJECT_ID, tenant_id: TENANT_ID, name: "Acme" } };
      if (path === `${BASE}/growth-experiments`) return { experiments: [draftExperiment()] };
      throw new Error(`Unexpected GET ${path}`);
    });
    apiPatch.mockResolvedValue({});

    renderPage();

    const startButton = await screen.findByRole("button", { name: "Start experiment" });
    await user.click(startButton);

    expect(apiPatch).toHaveBeenCalledWith(`${BASE}/growth-experiments/exp-1`, { status: "running" });
  });

  it("stops a running experiment via PATCH status=abandoned", async () => {
    const user = userEvent.setup();
    apiGet.mockImplementation(async (path: string) => {
      if (path === BASE) return { project: { id: PROJECT_ID, tenant_id: TENANT_ID, name: "Acme" } };
      if (path === `${BASE}/growth-experiments`) return { experiments: [draftExperiment({ status: "running" })] };
      throw new Error(`Unexpected GET ${path}`);
    });
    apiPatch.mockResolvedValue({});

    renderPage();

    const stopButton = await screen.findByRole("button", { name: "Stop experiment" });
    await user.click(stopButton);

    expect(apiPatch).toHaveBeenCalledWith(`${BASE}/growth-experiments/exp-1`, { status: "abandoned" });
  });

  it("shows significance + sample-size progress, and only offers 'Submit winner to Approvals' once significant", async () => {
    const user = userEvent.setup();
    apiGet.mockImplementation(async (path: string) => {
      if (path === BASE) return { project: { id: PROJECT_ID, tenant_id: TENANT_ID, name: "Acme" } };
      if (path === `${BASE}/growth-experiments`) return { experiments: [draftExperiment({ status: "running" })] };
      if (path === `${BASE}/growth-experiments/exp-1/evaluate`) {
        return {
          evaluation: {
            experimentId: "exp-1",
            sampleSize: 1000,
            minSampleSize: 200,
            variantStats: [
              { variantKey: "control", label: "Control", exposures: 500, conversions: 50, conversionRate: 0.1 },
              { variantKey: "challenger", label: "Challenger", exposures: 500, conversions: 150, conversionRate: 0.3 },
            ],
            controlVariantKey: "control",
            bestVariantKey: "challenger",
            zScore: 7.5,
            pValue: 0.0001,
            isSignificant: true,
          },
        };
      }
      throw new Error(`Unexpected GET ${path}`);
    });

    renderPage();

    expect(screen.queryByRole("button", { name: /Submit winner to Approvals/ })).not.toBeInTheDocument();

    const evaluateButton = await screen.findByRole("button", { name: /Monitor results \/ Evaluate significance/ });
    await user.click(evaluateButton);

    expect(await screen.findByText(/Statistically significant/)).toBeInTheDocument();
    expect(screen.getByText(/1,000 \/ 200/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Submit winner to Approvals/ })).toBeInTheDocument();
    // Relative/absolute diff for the challenger vs control (0.3 - 0.1 = +0.2, i.e. +20.00%).
    expect(screen.getByText("+20.00%")).toBeInTheDocument();
  });
});

describe("GrowthExperimentsPage -- Create Experiment workflow", () => {
  it("walks through type -> entity -> variants -> metric/sample-size -> review -> create", async () => {
    const user = userEvent.setup();
    apiGet.mockImplementation(async (path: string) => {
      if (path === BASE) return { project: { id: PROJECT_ID, tenant_id: TENANT_ID, name: "Acme" } };
      if (path === `${BASE}/growth-experiments`) return { experiments: [] };
      if (path === `${BASE}/landing-pages`) {
        return { landingPages: [{ id: "page-1", title: "Homepage", slug: "homepage" }] };
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    apiPost.mockResolvedValue({ experiment: draftExperiment({ id: "new-exp", name: "My new test" }) });

    renderPage();

    await user.click(await screen.findByRole("button", { name: /Create Experiment/ }));
    expect(screen.getByText("Create Experiment -- step 1 of 5")).toBeInTheDocument();

    // Step 1: default type is "Landing page A/B testing" -- advance.
    await user.click(screen.getByRole("button", { name: "Next" }));

    // Step 2: pick the landing page.
    const pageSelect = await screen.findByRole("combobox");
    await user.selectOptions(pageSelect, "page-1");
    await user.click(screen.getByRole("button", { name: "Next" }));

    // Step 3: name + variants.
    const nameInput = screen.getByLabelText("Experiment name");
    await user.type(nameInput, "My new test");
    await user.click(screen.getByRole("button", { name: "Next" }));

    // Step 4: metric/sample size/duration -- defaults are valid.
    await user.click(screen.getByRole("button", { name: "Next" }));

    // Step 5: review + create.
    expect(screen.getByText("My new test")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Create experiment \(draft\)/ }));

    expect(apiPost).toHaveBeenCalledWith(
      `${BASE}/growth-experiments`,
      expect.objectContaining({
        name: "My new test",
        targetEntityType: "landing_page",
        targetEntityId: "page-1",
        primaryMetricEvent: "landing_page_conversion",
        minSampleSize: 100,
        plannedDurationDays: 14,
      }),
    );
  });

  it("needs no entity picker for a form-conversion experiment -- it targets the project's own widget", async () => {
    const user = userEvent.setup();
    apiGet.mockImplementation(async (path: string) => {
      if (path === BASE) return { project: { id: PROJECT_ID, tenant_id: TENANT_ID, name: "Acme" } };
      if (path === `${BASE}/growth-experiments`) return { experiments: [] };
      throw new Error(`Unexpected GET ${path}`);
    });

    renderPage();

    await user.click(await screen.findByRole("button", { name: /Create Experiment/ }));
    await user.click(screen.getByRole("radio", { name: /Form conversion testing/ }));
    await user.click(screen.getByRole("button", { name: "Next" }));

    expect(screen.getByText(/targets your project's single website lead-capture widget\/form/)).toBeInTheDocument();
    // "Next" is enabled immediately (no picker required).
    expect(screen.getByRole("button", { name: "Next" })).not.toBeDisabled();
  });
});
