import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrandingPage } from "./BrandingPage";
import type { OnboardingCompleteness, Project, Tenant } from "../api/types";

vi.mock("../components/Layout", () => ({
  Layout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const apiGet = vi.fn();
const apiPatch = vi.fn();

vi.mock("../api/client", async () => {
  const actual = await vi.importActual<typeof import("../api/client")>("../api/client");
  return {
    ...actual,
    api: {
      get: (...args: unknown[]) => apiGet(...args),
      patch: (...args: unknown[]) => apiPatch(...args),
    },
  };
});

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_ID = "22222222-2222-2222-2222-222222222222";
const BASE = `/tenants/${TENANT_ID}`;

function makeTenant(overrides: Partial<Tenant> = {}): Tenant {
  return {
    id: TENANT_ID,
    slug: "acme",
    name: "Acme Co",
    industry: "B2B SaaS",
    goals: "Grow qualified pipeline 20% this quarter",
    logo_url: "https://cdn.example.com/logo.png",
    primary_color: "#10b981",
    subdomain: "acme",
    status: "active",
    ...overrides,
  };
}

function makeCompleteness(overrides: Partial<OnboardingCompleteness> = {}): OnboardingCompleteness {
  return {
    checklist: [
      { key: "orgCreated", label: "Organization created", done: true },
      { key: "brandingSet", label: "Branding & profile set", done: true },
      { key: "firstProjectCreated", label: "First project created", done: true },
      { key: "widgetEnabled", label: "Lead-capture widget enabled", done: false },
    ],
    completedCount: 3,
    totalCount: 4,
    ...overrides,
  };
}

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: PROJECT_ID,
    tenant_id: TENANT_ID,
    name: "Main website",
    slug: "main-website",
    description: null,
    status: "active",
    created_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function mockLoad(opts: {
  tenant?: Tenant;
  role?: string;
  completeness?: OnboardingCompleteness;
  projects?: Project[];
} = {}) {
  const tenant = opts.tenant ?? makeTenant();
  const role = opts.role ?? "owner";
  const completeness = opts.completeness ?? makeCompleteness();
  const projects = opts.projects ?? [makeProject()];
  apiGet.mockImplementation(async (path: string) => {
    if (path === BASE) return { tenant, role };
    if (path === `${BASE}/onboarding-completeness`) return completeness;
    if (path === `${BASE}/projects`) return { projects };
    throw new Error(`Unexpected GET ${path}`);
  });
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={[`${BASE}/branding`]}>
      <Routes>
        <Route path="/tenants/:tenantId/branding" element={<BrandingPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  vi.clearAllMocks();
  document.documentElement.removeAttribute("style");
});

describe("BrandingPage — onboarding checklist", () => {
  it("renders all 4 real steps with an accurate completion count and progress, computed from the real backend response", async () => {
    mockLoad();
    renderPage();
    expect(await screen.findByText("Organization created")).toBeInTheDocument();
    expect(screen.getByText("Branding & profile set")).toBeInTheDocument();
    expect(screen.getByText("First project created")).toBeInTheDocument();
    expect(screen.getByText("Lead-capture widget enabled")).toBeInTheDocument();
    expect(screen.getByText("3 of 4 steps complete")).toBeInTheDocument();
    // 3 done items show a "Done" badge; the 4th (widget) does not.
    expect(screen.getAllByText("Done")).toHaveLength(3);
  });

  it("an incomplete step with a real destination (the widget) is clickable and links to the real widget-settings page", async () => {
    mockLoad();
    renderPage();
    const row = (await screen.findByText("Lead-capture widget enabled")).closest("a");
    expect(row).toHaveAttribute("href", `/tenants/${TENANT_ID}/projects/${PROJECT_ID}/widget-settings`);
  });

  it("a completed step is never clickable, even though the checklist always returns it", async () => {
    mockLoad();
    renderPage();
    const orgCreated = await screen.findByText("Organization created");
    expect(orgCreated.closest("a")).toBeNull();
  });

  it("an incomplete step with no real destination (no project exists yet) renders as plain 'Not yet', not a fake link", async () => {
    mockLoad({
      projects: [],
      completeness: makeCompleteness({
        checklist: [
          { key: "orgCreated", label: "Organization created", done: true },
          { key: "brandingSet", label: "Branding & profile set", done: true },
          { key: "firstProjectCreated", label: "First project created", done: false },
          { key: "widgetEnabled", label: "Lead-capture widget enabled", done: false },
        ],
        completedCount: 2,
      }),
    });
    renderPage();
    const widgetRow = (await screen.findByText("Lead-capture widget enabled")).closest("div, a");
    expect(widgetRow?.tagName.toLowerCase()).toBe("div");
    // First project created DOES have a real destination (the tenant home page), even with no projects yet.
    const projectRow = screen.getByText("First project created").closest("a");
    expect(projectRow).toHaveAttribute("href", `/tenants/${TENANT_ID}`);
  });
});

describe("BrandingPage — organization profile", () => {
  it("loads the real industry/goals values into the fields", async () => {
    mockLoad();
    renderPage();
    expect(await screen.findByDisplayValue("B2B SaaS")).toBeInTheDocument();
    expect(screen.getByDisplayValue("Grow qualified pipeline 20% this quarter")).toBeInTheDocument();
  });

  it("owners/admins can edit; a non-owner/admin role sees disabled fields and no Save action", async () => {
    mockLoad({ role: "viewer" });
    renderPage();
    const industryInput = (await screen.findByDisplayValue("B2B SaaS")) as HTMLInputElement;
    expect(industryInput).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Save Branding" })).not.toBeInTheDocument();
    expect(screen.getByText(/only organization owners and administrators can make changes/i)).toBeInTheDocument();
  });

  it("a platform admin without a membership row (role: platform_admin) can still manage branding", async () => {
    mockLoad({ role: "platform_admin" });
    renderPage();
    expect(await screen.findByRole("button", { name: "Save Branding" })).toBeInTheDocument();
  });
});

describe("BrandingPage — logo", () => {
  it("shows a real image preview for a valid logo URL", async () => {
    mockLoad();
    renderPage();
    const preview = (await screen.findAllByAltText("Logo preview"))[0] as HTMLImageElement;
    expect(preview.src).toBe("https://cdn.example.com/logo.png");
  });

  it("shows the exact empty-state copy when no logo is configured", async () => {
    mockLoad({ tenant: makeTenant({ logo_url: null }) });
    renderPage();
    expect(await screen.findByText("No organization logo configured.")).toBeInTheDocument();
  });

  it("flags a malformed logo URL instead of attempting to load it", async () => {
    mockLoad();
    const user = userEvent.setup();
    renderPage();
    const logoInput = await screen.findByDisplayValue("https://cdn.example.com/logo.png");
    await user.clear(logoInput);
    await user.type(logoInput, "not-a-url");
    expect(await screen.findByText(/enter a full url/i)).toBeInTheDocument();
  });

  it("handles a broken image gracefully instead of showing a native broken-image icon", async () => {
    mockLoad();
    renderPage();
    const preview = (await screen.findAllByAltText("Logo preview"))[0] as HTMLImageElement;
    preview.dispatchEvent(new Event("error"));
    expect(await screen.findByText("This URL did not load as an image.")).toBeInTheDocument();
  });
});

describe("BrandingPage — primary brand color", () => {
  it("flags an invalid hex value and blocks saving", async () => {
    mockLoad();
    const user = userEvent.setup();
    renderPage();
    const colorInput = await screen.findByLabelText("Primary color hex value");
    await user.clear(colorInput);
    await user.type(colorInput, "#zzz");
    expect(await screen.findByText(/enter a 6-digit hex color/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save Branding" })).toBeDisabled();
  });

  it("the live preview badge flips to 'Unsaved changes' on edit, and never touches the real document theme", async () => {
    mockLoad();
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByText("Matches saved branding")).toBeInTheDocument();
    const colorInput = screen.getByLabelText("Primary color hex value");
    await user.clear(colorInput);
    await user.type(colorInput, "#6d5cf0");
    expect(await screen.findByText("Unsaved changes")).toBeInTheDocument();
    // Layout (mocked out here) owns the real applyBrandToDocument() call; this
    // page must never mutate <html>'s style itself while a change is unsaved.
    expect(document.documentElement.style.getPropertyValue("--primary")).toBe("");
  });

  it("a successful save sends the real PATCH payload and the preview returns to 'Matches saved branding'", async () => {
    mockLoad();
    apiPatch.mockResolvedValue({ tenant: makeTenant({ primary_color: "#6d5cf0" }) });
    const user = userEvent.setup();
    renderPage();
    const colorInput = await screen.findByLabelText("Primary color hex value");
    await user.clear(colorInput);
    await user.type(colorInput, "#6d5cf0");
    await user.click(screen.getByRole("button", { name: "Save Branding" }));

    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith(BASE, {
        name: "Acme Co",
        industry: "B2B SaaS",
        goals: "Grow qualified pipeline 20% this quarter",
        logoUrl: "https://cdn.example.com/logo.png",
        primaryColor: "#6d5cf0",
        subdomain: "acme",
      }),
    );
    expect(await screen.findByText("Branding saved.")).toBeInTheDocument();
    expect(await screen.findByText("Matches saved branding")).toBeInTheDocument();
  });
});

describe("BrandingPage — workspace identity (name)", () => {
  it("pre-fills the real workspace name into the field for an owner/admin", async () => {
    mockLoad();
    renderPage();
    expect(await screen.findByDisplayValue("Acme Co")).toBeInTheDocument();
  });

  it("a non-owner/admin sees the name as plain read-only text with no edit control", async () => {
    mockLoad({ role: "viewer" });
    renderPage();
    expect(await screen.findByText("Workspace name")).toBeInTheDocument();
    expect(screen.getAllByText("Acme Co").length).toBeGreaterThan(0);
    expect(screen.queryByDisplayValue("Acme Co")).not.toBeInTheDocument();
  });

  it("blocks saving an empty workspace name with an inline validation message", async () => {
    mockLoad();
    const user = userEvent.setup();
    renderPage();
    const nameInput = await screen.findByDisplayValue("Acme Co");
    await user.clear(nameInput);
    expect(await screen.findByText("Workspace name is required.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save Branding" })).toBeDisabled();
  });

  it("caps real typing at 100 characters via the input's own maxLength, same pattern as the other fields", async () => {
    mockLoad();
    const user = userEvent.setup();
    renderPage();
    const nameInput = (await screen.findByDisplayValue("Acme Co")) as HTMLInputElement;
    expect(nameInput).toHaveAttribute("maxlength", "100");
  });

  it("a successful rename sends the real PATCH payload with the new name and reflects it immediately", async () => {
    mockLoad();
    apiPatch.mockResolvedValue({ tenant: makeTenant({ name: "Acme Incorporated" }) });
    const user = userEvent.setup();
    renderPage();
    const nameInput = await screen.findByDisplayValue("Acme Co");
    await user.clear(nameInput);
    await user.type(nameInput, "Acme Incorporated");
    await user.click(screen.getByRole("button", { name: "Save Branding" }));

    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith(BASE, expect.objectContaining({ name: "Acme Incorporated" })),
    );
    expect(await screen.findByText("Branding saved.")).toBeInTheDocument();
    expect(await screen.findByDisplayValue("Acme Incorporated")).toBeInTheDocument();
  });
});

describe("BrandingPage — custom workspace domain", () => {
  it("renders the existing requested subdomain value", async () => {
    mockLoad();
    renderPage();
    expect(await screen.findByDisplayValue("acme")).toBeInTheDocument();
  });

  it("states plainly that the subdomain is requested only, never implying it is live or verified", async () => {
    mockLoad();
    renderPage();
    expect(await screen.findByText("Requested — Not Provisioned")).toBeInTheDocument();
    expect(
      screen.getByText(
        "This is a requested reference only. No DNS record or TLS certificate has been provisioned. Contact support to activate a custom subdomain.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/verified/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/^live$/i)).not.toBeInTheDocument();
  });
});

describe("BrandingPage — save behavior", () => {
  it("Save is disabled until something actually changes", async () => {
    mockLoad();
    renderPage();
    expect(await screen.findByRole("button", { name: "Save Branding" })).toBeDisabled();
  });

  it("shows a loading state while saving and never submits twice from one click burst", async () => {
    mockLoad();
    let resolveSave: (v: unknown) => void = () => {};
    apiPatch.mockImplementation(() => new Promise((resolve) => (resolveSave = resolve)));
    const user = userEvent.setup();
    renderPage();
    const industryInput = await screen.findByDisplayValue("B2B SaaS");
    await user.type(industryInput, " Inc");
    const saveButton = screen.getByRole("button", { name: "Save Branding" });
    await user.click(saveButton);
    expect(saveButton).toBeDisabled();
    await user.click(saveButton); // should no-op: button is disabled/loading
    resolveSave({ tenant: makeTenant({ industry: "B2B SaaS Inc" }) });
    await waitFor(() => expect(apiPatch).toHaveBeenCalledTimes(1));
  });

  it("a real API error is shown and the user's edited values are preserved, never cleared", async () => {
    mockLoad();
    apiPatch.mockRejectedValue(new Error("network down"));
    const user = userEvent.setup();
    renderPage();
    const industryInput = (await screen.findByDisplayValue("B2B SaaS")) as HTMLInputElement;
    await user.clear(industryInput);
    await user.type(industryInput, "Fintech");
    await user.click(screen.getByRole("button", { name: "Save Branding" }));
    expect(await screen.findByText("Could not save branding settings.")).toBeInTheDocument();
    expect(industryInput.value).toBe("Fintech");
  });

  it("clearing an optional field and saving sends null, per the existing clear-vs-leave-unchanged API semantics", async () => {
    mockLoad();
    apiPatch.mockResolvedValue({ tenant: makeTenant({ industry: null }) });
    const user = userEvent.setup();
    renderPage();
    const industryInput = await screen.findByDisplayValue("B2B SaaS");
    await user.clear(industryInput);
    await user.click(screen.getByRole("button", { name: "Save Branding" }));
    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith(
        BASE,
        expect.objectContaining({ industry: null }),
      ),
    );
  });
});
