import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RubricDrawer } from "./RubricDrawer";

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
const RUBRICS_PATH = `/tenants/${TENANT_ID}/projects/${PROJECT_ID}/scoring-rubrics`;

afterEach(() => {
  vi.clearAllMocks();
});

describe("RubricDrawer", () => {
  it("opening the drawer loads rubrics from the real scoring-rubrics endpoint", async () => {
    apiGet.mockResolvedValueOnce({
      scoringRubrics: [
        {
          id: "r1",
          tenant_id: TENANT_ID,
          project_id: PROJECT_ID,
          name: "Default ICP fit",
          criteria: [{ key: "budget_confirmed", label: "Budget confirmed", weight: 40 }],
          is_active: true,
          created_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-01T00:00:00.000Z",
        },
      ],
    });

    const user = userEvent.setup();
    render(<RubricDrawer tenantId={TENANT_ID} projectId={PROJECT_ID} />);

    await user.click(screen.getByRole("button", { name: "Scoring rubric" }));

    await waitFor(() => expect(apiGet).toHaveBeenCalledWith(RUBRICS_PATH));
    expect(await screen.findByText("Default ICP fit")).toBeInTheDocument();
    expect(screen.getByText("active")).toBeInTheDocument();
  });

  it("shows an honest empty state (not a fabricated rubric) when the project has none yet", async () => {
    apiGet.mockResolvedValueOnce({ scoringRubrics: [] });
    const user = userEvent.setup();
    render(<RubricDrawer tenantId={TENANT_ID} projectId={PROJECT_ID} />);
    await user.click(screen.getByRole("button", { name: "Scoring rubric" }));
    expect(await screen.findByText(/no scoring rubric yet/i)).toBeInTheDocument();
  });

  it("creating a rubric posts to the real endpoint, reloads, and notifies the caller", async () => {
    apiGet.mockResolvedValueOnce({ scoringRubrics: [] });
    apiPost.mockResolvedValueOnce({ scoringRubric: { id: "r2" } });
    apiGet.mockResolvedValueOnce({
      scoringRubrics: [
        {
          id: "r2",
          tenant_id: TENANT_ID,
          project_id: PROJECT_ID,
          name: "New rubric",
          criteria: [{ key: "budget_confirmed", label: "Budget confirmed", weight: 40 }],
          is_active: false,
          created_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    const onRubricsChanged = vi.fn();

    const user = userEvent.setup();
    render(<RubricDrawer tenantId={TENANT_ID} projectId={PROJECT_ID} onRubricsChanged={onRubricsChanged} />);

    await user.click(screen.getByRole("button", { name: "Scoring rubric" }));
    await screen.findByText(/no scoring rubric yet/i);

    await user.click(screen.getByRole("button", { name: "New rubric" }));
    await user.type(screen.getByPlaceholderText("e.g. Default ICP fit"), "New rubric");
    await user.type(screen.getByPlaceholderText("budget_confirmed"), "budget_confirmed");
    await user.type(screen.getByPlaceholderText("Budget confirmed"), "Budget confirmed");
    await user.type(screen.getByPlaceholderText("40"), "40");
    await user.click(screen.getByRole("button", { name: "Create rubric" }));

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(RUBRICS_PATH, {
        name: "New rubric",
        criteria: [{ key: "budget_confirmed", label: "Budget confirmed", weight: 40 }],
      }),
    );
    await waitFor(() => expect(onRubricsChanged).toHaveBeenCalled());
  });

  it("rejects a criterion with a non-positive weight before calling the API", async () => {
    apiGet.mockResolvedValueOnce({ scoringRubrics: [] });
    const user = userEvent.setup();
    render(<RubricDrawer tenantId={TENANT_ID} projectId={PROJECT_ID} />);

    await user.click(screen.getByRole("button", { name: "Scoring rubric" }));
    await screen.findByText(/no scoring rubric yet/i);
    await user.click(screen.getByRole("button", { name: "New rubric" }));
    await user.type(screen.getByPlaceholderText("e.g. Default ICP fit"), "Bad rubric");
    await user.type(screen.getByPlaceholderText("budget_confirmed"), "budget_confirmed");
    await user.type(screen.getByPlaceholderText("Budget confirmed"), "Budget confirmed");
    // weight left blank -> 0, which is not > 0. The weight input is a native
    // `required`/`min=1` number field, so a real browser (and jsdom) blocks
    // the submit event entirely on an empty value before our own onSubmit
    // handler ever runs — dispatch `submit` directly on the form to exercise
    // RubricDrawer's own "every criterion needs ... a positive weight" check,
    // the same guard a bypassed/incomplete native validation would fall back to.
    fireEvent.submit(screen.getByRole("button", { name: "Create rubric" }).closest("form")!);

    expect(await screen.findByText(/positive weight/i)).toBeInTheDocument();
    expect(apiPost).not.toHaveBeenCalled();
  });
});
