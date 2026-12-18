import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { MyProfilePage } from "./MyProfilePage";
import type { Membership, User } from "../api/types";

vi.mock("../components/Layout", () => ({
  Layout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

let mockUser: User | null = { id: "u-1", email: "pat@co.com", fullName: "Pat Example", status: "active" };
let mockMemberships: Membership[] = [];
vi.mock("../auth/AuthContext", () => ({
  useAuth: () => ({ user: mockUser, memberships: mockMemberships }),
}));

const TENANT_ID = "11111111-1111-1111-1111-111111111111";

function renderPage() {
  return render(
    <MemoryRouter initialEntries={[`/tenants/${TENANT_ID}/my-profile`]}>
      <Routes>
        <Route path="/tenants/:tenantId/my-profile" element={<MyProfilePage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("MyProfilePage — real session data only, no editable fields the backend can't save", () => {
  it("shows the real signed-in user's name, email and initials — never hardcoded", () => {
    renderPage();
    expect(screen.getAllByText("Pat Example").length).toBeGreaterThan(0);
    expect(screen.getAllByText("pat@co.com").length).toBeGreaterThan(0);
    expect(screen.getByText("PE")).toBeInTheDocument(); // initials from "Pat Example"
  });

  it("falls back to the email's first letter when there's no full name", () => {
    mockUser = { id: "u-2", email: "nameless@co.com", fullName: null, status: "active" };
    renderPage();
    expect(screen.getByText("N")).toBeInTheDocument();
    expect(screen.getAllByText("No name on file").length).toBeGreaterThan(0);
  });

  it("does not render an editable name/email form — there's no account-update endpoint to back one", () => {
    renderPage();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /save/i })).not.toBeInTheDocument();
  });

  it("honestly marks preferences and security controls as unavailable instead of faking them", () => {
    renderPage();
    expect(screen.getAllByText("Coming soon").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Not available yet").length).toBeGreaterThan(0);
    // None of these unsupported rows render an interactive control.
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  });

  it("shows the real account status and, when known for this workspace, the real membership role", () => {
    renderPage();
    expect(screen.getByText("active")).toBeInTheDocument();
  });

  it("shows this workspace's real membership role when one matches the current tenant", () => {
    mockMemberships = [{ tenantId: TENANT_ID, tenantSlug: "acme", tenantName: "Acme", role: "owner", status: "active" }];
    renderPage();
    expect(screen.getByText("owner")).toBeInTheDocument();
  });
});
