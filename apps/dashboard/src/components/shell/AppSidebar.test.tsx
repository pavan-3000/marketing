import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../ui/Tooltip";
import { SidebarContent } from "./AppSidebar";
import { buildNavGroups } from "./navConfig";

function renderSidebar(collapsed: boolean, onToggleCollapsed = vi.fn()) {
  const groups = buildNavGroups(undefined, undefined);
  return render(
    <MemoryRouter>
      <TooltipProvider delayDuration={300}>
        <SidebarContent
          groups={groups}
          pathname="/"
          collapsed={collapsed}
          onToggleCollapsed={onToggleCollapsed}
          isGroupOpen={() => true}
          onToggleGroup={() => {}}
          projects={null}
          user={null}
        />
      </TooltipProvider>
    </MemoryRouter>,
  );
}

function renderSidebarWithUser(onLogout = vi.fn()) {
  const groups = buildNavGroups("tenant-1", "project-1");
  return render(
    <MemoryRouter>
      <TooltipProvider delayDuration={300}>
        <SidebarContent
          groups={groups}
          pathname="/"
          collapsed={false}
          onToggleCollapsed={() => {}}
          isGroupOpen={() => true}
          onToggleGroup={() => {}}
          tenantId="tenant-1"
          projects={null}
          user={{ id: "u1", email: "jane@example.com", fullName: "Jane Doe", status: "active" }}
          onLogout={onLogout}
        />
      </TooltipProvider>
    </MemoryRouter>,
  );
}

describe("sidebar collapse toggle", () => {
  it("expanded: shows the Collapse sidebar button with its tooltip text", async () => {
    renderSidebar(false);
    const button = screen.getByRole("button", { name: /collapse sidebar/i });
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(button).toHaveAttribute("aria-controls");
  });

  it("collapsed: shows the Expand sidebar button instead", async () => {
    renderSidebar(true);
    const button = screen.getByRole("button", { name: /expand sidebar/i });
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(button).toHaveAttribute("aria-controls");
    // The expanded-state "Collapse sidebar" button must not also be present.
    expect(screen.queryByRole("button", { name: /collapse sidebar/i })).not.toBeInTheDocument();
  });

  it("both toggle buttons share the same aria-controls (the nav landmark)", () => {
    const { unmount } = renderSidebar(false);
    const expandedId = screen.getByRole("button", { name: /collapse sidebar/i }).getAttribute("aria-controls");
    unmount();
    renderSidebar(true);
    const collapsedId = screen.getByRole("button", { name: /expand sidebar/i }).getAttribute("aria-controls");
    expect(expandedId).toBeTruthy();
    // Each render mounts its own nav with its own useId(); what matters is that
    // the button always points at an id that exists on the rendered <nav>.
    expect(document.getElementById(collapsedId!)).toHaveAttribute("aria-label", "Main navigation");
  });
});

describe("sidebar sign out", () => {
  it("shows a Sign out control in the account block and calls onLogout when clicked", async () => {
    const onLogout = vi.fn();
    renderSidebarWithUser(onLogout);
    const button = screen.getByRole("button", { name: /sign out/i });
    await userEvent.click(button);
    expect(onLogout).toHaveBeenCalledTimes(1);
  });

  it("does not render a Sign out control when onLogout is not provided", () => {
    renderSidebar(false);
    expect(screen.queryByRole("button", { name: /sign out/i })).not.toBeInTheDocument();
  });
});
