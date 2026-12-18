import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IntegrationsPage } from "./IntegrationsPage";
import type { IntegrationEntry, Project } from "../api/types";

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
const INTEGRATIONS_PATH = `${BASE}/integrations`;

const project: Project = {
  id: PROJECT_ID,
  tenant_id: TENANT_ID,
  name: "Acme Project",
  slug: "acme",
  created_by: null,
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
} as Project;

function entry(overrides: Partial<IntegrationEntry>): IntegrationEntry {
  return {
    provider: "listmonk",
    label: "Listmonk",
    category: "newsletter",
    status: "not_connected",
    scopes: [],
    config: {},
    hasSecret: false,
    real: true,
    updatedAt: null,
    ...overrides,
  };
}

// Mirrors apps/api/src/routes/integrations.ts's real 16-provider registry —
// never a shortened list, since the page's own job is to render exactly
// what the backend returns.
const FULL_REGISTRY: IntegrationEntry[] = [
  entry({ provider: "twenty", label: "Twenty", category: "crm", real: false }),
  entry({ provider: "mautic", label: "Mautic", category: "email_marketing", real: false }),
  entry({ provider: "postiz", label: "Postiz", category: "social", status: "not_connected" }),
  entry({ provider: "listmonk", label: "Listmonk", category: "newsletter", status: "connected", hasSecret: true }),
  entry({ provider: "posthog", label: "PostHog", category: "analytics", real: false }),
  entry({ provider: "formbricks", label: "Formbricks", category: "feedback", real: false }),
  entry({ provider: "chatwoot", label: "Chatwoot", category: "chat", status: "error", hasSecret: true }),
  entry({ provider: "hunter", label: "Hunter", category: "enrichment", status: "pending_setup", hasSecret: true }),
  entry({ provider: "clearbit", label: "Clearbit", category: "enrichment" }),
  entry({ provider: "google_ads", label: "Google Ads", category: "ads" }),
  entry({ provider: "meta_ads", label: "Meta Ads", category: "ads" }),
  entry({ provider: "whatsapp_business", label: "WhatsApp Business", category: "messaging" }),
  entry({ provider: "apollo", label: "Apollo", category: "enrichment" }),
  entry({ provider: "google", label: "Google Search", category: "discovery" }),
  entry({ provider: "people_data_labs", label: "People Data Labs", category: "enrichment" }),
  entry({ provider: "abstract_api", label: "Abstract API", category: "verification" }),
];

function mockLoad(integrations: IntegrationEntry[] = FULL_REGISTRY) {
  apiGet.mockImplementation(async (path: string) => {
    if (path === `${BASE}`) return { project };
    if (path === INTEGRATIONS_PATH) return { integrations, note: "test note" };
    if (path === `${BASE}/integrations/postiz`) return { provider: "postiz", status: "not_connected", baseUrl: null, organization: null, updatedAt: null };
    throw new Error(`Unexpected GET ${path}`);
  });
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={[BASE]}>
      <Routes>
        <Route path="/tenants/:tenantId/projects/:projectId" element={<IntegrationsPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("IntegrationsPage — marketplace rendering, real vs. registry-only", () => {
  it("renders every provider from the real registry response, never a hardcoded shorter list", async () => {
    mockLoad();
    renderPage();
    for (const i of FULL_REGISTRY) {
      expect(await screen.findByText(i.label)).toBeInTheDocument();
    }
  });

  it("shows an honest status badge driven by real API data — connected only when the backend says connected", async () => {
    mockLoad();
    renderPage();
    const listmonkCard = (await screen.findByText("Listmonk")).closest("[data-ui]") as HTMLElement;
    expect(within(listmonkCard).getByText("Connected & Healthy")).toBeInTheDocument();

    const chatwootCard = screen.getByText("Chatwoot").closest("[data-ui]") as HTMLElement;
    expect(within(chatwootCard).getByText("Needs Attention")).toBeInTheDocument();

    const hunterCard = screen.getByText("Hunter").closest("[data-ui]") as HTMLElement;
    expect(within(hunterCard).getByText("Connected — Not Yet Verified")).toBeInTheDocument();
  });

  it("distinguishes registry-only providers with a non-functional action, never a fake Connect button", async () => {
    mockLoad();
    renderPage();
    const twentyCard = (await screen.findByText("Twenty")).closest("[data-ui]") as HTMLElement;
    expect(within(twentyCard).getByText("Registry Only")).toBeInTheDocument();
    expect(within(twentyCard).getByText(/not implemented yet/i)).toBeInTheDocument();
    const comingLater = within(twentyCard).getByRole("button", { name: "Coming later" });
    expect(comingLater).toBeDisabled();
  });

  it("search filters the list by provider name", async () => {
    mockLoad();
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Listmonk");
    await user.type(screen.getByPlaceholderText("Search integrations by name..."), "hunter");
    expect(screen.getByText("Hunter")).toBeInTheDocument();
    expect(screen.queryByText("Listmonk")).not.toBeInTheDocument();
    expect(screen.queryByText("Twenty")).not.toBeInTheDocument();
  });

  it("shows 'no integrations match' with Clear filters when a search matches nothing, and clearing restores the list", async () => {
    mockLoad();
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Listmonk");
    await user.type(screen.getByPlaceholderText("Search integrations by name..."), "zzz-no-such-provider");
    expect(await screen.findByText(/no integrations match your search/i)).toBeInTheDocument();
    const clearButtons = screen.getAllByRole("button", { name: "Clear filters" });
    await user.click(clearButtons[clearButtons.length - 1]);
    expect(await screen.findByText("Listmonk")).toBeInTheDocument();
  });

  it("an honest loading state renders skeleton cards, not a blank screen, before data arrives", async () => {
    let resolveIntegrations: (v: unknown) => void = () => {};
    apiGet.mockImplementation((path: string) => {
      if (path === `${BASE}`) return Promise.resolve({ project });
      if (path === INTEGRATIONS_PATH) return new Promise((resolve) => (resolveIntegrations = resolve));
      throw new Error(`Unexpected GET ${path}`);
    });
    renderPage();
    expect(screen.getByRole("status", { name: /loading/i })).toBeInTheDocument();
    resolveIntegrations({ integrations: FULL_REGISTRY, note: "" });
    await screen.findByText("Listmonk");
  });

  it("shows a real backend error and a working Retry, never a silent blank page", async () => {
    apiGet.mockImplementation((path: string) => {
      if (path === `${BASE}`) return Promise.resolve({ project });
      if (path === INTEGRATIONS_PATH) return Promise.reject(new Error("integrations lookup failed"));
      throw new Error(`Unexpected GET ${path}`);
    });
    renderPage();
    expect(await screen.findByText(/integrations lookup failed|could not load integrations/i)).toBeInTheDocument();
    mockLoad();
    await userEvent.setup().click(screen.getByRole("button", { name: /retry/i }));
    await screen.findByText("Listmonk");
  });

  it("opening a real provider's card launches the connection dialog with its own provider-specific fields, never a raw JSON textarea", async () => {
    mockLoad();
    const user = userEvent.setup();
    renderPage();
    const listmonkCard = (await screen.findByText("Listmonk")).closest("[data-ui]") as HTMLElement;
    await user.click(within(listmonkCard).getByRole("button", { name: "Manage Connection" }));

    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(screen.getByLabelText(/^Base URL/)).toBeInTheDocument();
    expect(screen.getByLabelText(/^API username/)).toBeInTheDocument();
    // The old generic form's raw-JSON config textarea must be gone.
    expect(screen.queryByPlaceholderText('{"baseUrl": "https://..."}')).not.toBeInTheDocument();
  });

  it("never prepopulates the secret field even when the backend reports a credential is already on file", async () => {
    mockLoad();
    const user = userEvent.setup();
    renderPage();
    const listmonkCard = (await screen.findByText("Listmonk")).closest("[data-ui]") as HTMLElement;
    await user.click(within(listmonkCard).getByRole("button", { name: "Manage Connection" }));
    await screen.findByRole("dialog");
    const secretInput = screen.getByLabelText("API key") as HTMLInputElement;
    expect(secretInput.value).toBe("");
    expect(secretInput.type).toBe("password");
  });

  it("saving with a blank secret updates config but never sends a secret key — preserving the existing encrypted credential", async () => {
    mockLoad();
    apiPost.mockResolvedValue({ integration: { id: "i1" }, note: "" });
    const user = userEvent.setup();
    renderPage();
    const listmonkCard = (await screen.findByText("Listmonk")).closest("[data-ui]") as HTMLElement;
    await user.click(within(listmonkCard).getByRole("button", { name: "Manage Connection" }));
    await screen.findByRole("dialog");

    await user.clear(screen.getByLabelText(/^Base URL/));
    await user.type(screen.getByLabelText(/^Base URL/), "https://listmonk.example.com");
    await user.clear(screen.getByLabelText(/^API username/));
    await user.type(screen.getByLabelText(/^API username/), "api-user");
    await user.click(screen.getByRole("button", { name: "Save Connection" }));

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(`${BASE}/integrations/listmonk/connect`, {
        config: { baseUrl: "https://listmonk.example.com", apiUser: "api-user" },
      }),
    );
  });

  it("saving with a new secret sends it, and the secret is never logged or echoed back to any visible element", async () => {
    mockLoad();
    apiPost.mockResolvedValue({ integration: { id: "i1" }, note: "" });
    const user = userEvent.setup();
    renderPage();
    const hunterCard = (await screen.findByText("Hunter")).closest("[data-ui]") as HTMLElement;
    await user.click(within(hunterCard).getByRole("button", { name: "Manage Connection" }));
    await screen.findByRole("dialog");

    await user.type(screen.getByLabelText("API key"), "hunter-secret-key");
    await user.click(screen.getByRole("button", { name: "Save Connection" }));

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(`${BASE}/integrations/hunter/connect`, {
        config: {},
        secret: "hunter-secret-key",
      }),
    );
    expect(screen.queryByText("hunter-secret-key")).not.toBeInTheDocument();
  });

  it("Postiz uses its own dedicated connect endpoint with a flat { baseUrl, apiKey } body, not the generic { config, secret } shape", async () => {
    mockLoad();
    apiPost.mockResolvedValue({ integration: { id: "i1", provider: "postiz", status: "connected" }, organization: { id: "org1", name: "Acme Org" } });
    const user = userEvent.setup();
    renderPage();
    const postizCard = (await screen.findByText("Postiz")).closest("[data-ui]") as HTMLElement;
    await user.click(within(postizCard).getByRole("button", { name: "Configure Connection" }));
    await screen.findByRole("dialog");

    await user.type(screen.getByLabelText(/^Base URL/), "https://postiz.example.com");
    await user.type(screen.getByLabelText(/api key/i), "postiz-key");
    await user.click(screen.getByRole("button", { name: "Connect & Verify" }));

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(`${BASE}/integrations/postiz/connect`, {
        baseUrl: "https://postiz.example.com",
        apiKey: "postiz-key",
      }),
    );
  });

  it("a registry-only provider's card never opens a connection dialog or triggers a health check", async () => {
    mockLoad();
    renderPage();
    const twentyCard = (await screen.findByText("Twenty")).closest("[data-ui]") as HTMLElement;
    expect(within(twentyCard).queryByRole("button", { name: /configure connection|manage connection|test connection/i })).not.toBeInTheDocument();
    expect(apiPost).not.toHaveBeenCalled();
  });

  it("quick Test Connection from the card calls the real health-check endpoint and shows the real result", async () => {
    mockLoad();
    apiPost.mockResolvedValue({ provider: "chatwoot", status: "error", detail: "Missing baseUrl/accountId in config or no apiAccessToken secret stored yet — connect first." });
    const user = userEvent.setup();
    renderPage();
    const chatwootCard = (await screen.findByText("Chatwoot")).closest("[data-ui]") as HTMLElement;
    await user.click(within(chatwootCard).getByRole("button", { name: "Retry Health Check" }));

    await waitFor(() => expect(apiPost).toHaveBeenCalledWith(`${BASE}/integrations/chatwoot/health-check`));
    expect(await within(chatwootCard).findByText(/connect first/i)).toBeInTheDocument();
  });
});
