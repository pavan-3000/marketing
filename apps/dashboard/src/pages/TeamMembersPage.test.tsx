import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TeamMembersPage } from "./TeamMembersPage";
import type { TeamMember, Tenant } from "../api/types";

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

let mockRole: string | undefined = "owner";
vi.mock("../auth/AuthContext", () => ({
  useAuth: () => ({
    memberships: mockRole ? [{ tenantId: TENANT_ID, tenantSlug: "t", tenantName: "T", role: mockRole, status: "active" }] : [],
  }),
}));

const TENANT_ID = "11111111-1111-1111-1111-111111111111";

const members: TeamMember[] = [
  { id: "m-1", user_id: "u-1", role: "owner", status: "active", created_at: "2026-01-01T00:00:00Z", email: "owner@co.com", full_name: "Owner Person" },
  { id: "m-2", user_id: "u-2", role: "viewer", status: "invited", created_at: "2026-01-02T00:00:00Z", email: "viewer@co.com", full_name: null },
];

const tenant: Tenant = { id: TENANT_ID, slug: "co", name: "Co Workspace" } as Tenant;

function renderPage() {
  return render(
    <MemoryRouter initialEntries={[`/tenants/${TENANT_ID}/team`]}>
      <Routes>
        <Route path="/tenants/:tenantId/team" element={<TeamMembersPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("TeamMembersPage — real roster via the existing memberships endpoints", () => {
  afterEach(() => {
    vi.clearAllMocks();
    mockRole = "owner";
  });

  it("renders the real roster from GET /tenants/:tenantId/memberships", async () => {
    apiGet.mockImplementation((path: string) => {
      if (path === `/tenants/${TENANT_ID}`) return Promise.resolve({ tenant });
      if (path === `/tenants/${TENANT_ID}/memberships`) return Promise.resolve({ memberships: members });
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });

    renderPage();

    await waitFor(() => expect(screen.getByText("Owner Person")).toBeInTheDocument());
    expect(screen.getByText("viewer@co.com")).toBeInTheDocument();
    expect(screen.getByText("invited")).toBeInTheDocument();
  });

  it("invites a real member via POST, then reloads the roster", async () => {
    apiGet.mockImplementation((path: string) => {
      if (path === `/tenants/${TENANT_ID}`) return Promise.resolve({ tenant });
      return Promise.resolve({ memberships: members });
    });
    apiPost.mockResolvedValue({ membership: { id: "m-3" } });

    renderPage();
    await waitFor(() => expect(screen.getByText("Owner Person")).toBeInTheDocument());

    await userEvent.type(screen.getByPlaceholderText("name@company.com"), "new@co.com");
    await userEvent.click(screen.getByRole("button", { name: "Invite" }));

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(`/tenants/${TENANT_ID}/memberships`, { email: "new@co.com", role: "viewer" }),
    );
  });

  it("changes a member's role via the real PATCH endpoint", async () => {
    apiGet.mockImplementation((path: string) => {
      if (path === `/tenants/${TENANT_ID}`) return Promise.resolve({ tenant });
      return Promise.resolve({ memberships: members });
    });
    apiPatch.mockResolvedValue({ membership: { id: "m-2", role: "admin" } });

    renderPage();
    await waitFor(() => expect(screen.getByText("viewer@co.com")).toBeInTheDocument());

    const selects = screen.getAllByRole("combobox");
    const roleSelect = selects[selects.length - 1]!; // last row's role select
    await userEvent.selectOptions(roleSelect, "admin");

    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith(`/tenants/${TENANT_ID}/memberships/m-2`, { role: "admin" }),
    );
  });

  it("removes a member via the real DELETE endpoint", async () => {
    apiGet.mockImplementation((path: string) => {
      if (path === `/tenants/${TENANT_ID}`) return Promise.resolve({ tenant });
      return Promise.resolve({ memberships: members });
    });
    apiDelete.mockResolvedValue(undefined);

    renderPage();
    await waitFor(() => expect(screen.getByText("viewer@co.com")).toBeInTheDocument());

    const removeButtons = screen.getAllByRole("button", { name: "Remove" });
    await userEvent.click(removeButtons[removeButtons.length - 1]!);

    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith(`/tenants/${TENANT_ID}/memberships/m-2`));
  });

  it("hides invite/role-change/remove controls for a viewer — the server enforces this too, but the UI shouldn't offer buttons a viewer can't use", async () => {
    mockRole = "viewer";
    apiGet.mockImplementation((path: string) => {
      if (path === `/tenants/${TENANT_ID}`) return Promise.resolve({ tenant });
      return Promise.resolve({ memberships: members });
    });

    renderPage();
    await waitFor(() => expect(screen.getByText("Owner Person")).toBeInTheDocument());

    expect(screen.queryByPlaceholderText("name@company.com")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
  });

  it("surfaces the real backend error on a failed invite (e.g. no registered user for that email)", async () => {
    apiGet.mockImplementation((path: string) => {
      if (path === `/tenants/${TENANT_ID}`) return Promise.resolve({ tenant });
      return Promise.resolve({ memberships: members });
    });
    const { ApiError } = await vi.importActual<typeof import("../api/client")>("../api/client");
    apiPost.mockRejectedValue(new ApiError(404, "No user with this email has registered yet"));

    renderPage();
    await waitFor(() => expect(screen.getByText("Owner Person")).toBeInTheDocument());

    await userEvent.type(screen.getByPlaceholderText("name@company.com"), "nobody@co.com");
    await userEvent.click(screen.getByRole("button", { name: "Invite" }));

    await waitFor(() => expect(screen.getByText("No user with this email has registered yet")).toBeInTheDocument());
  });
});
