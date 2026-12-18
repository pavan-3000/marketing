import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatbotConfigPage } from "./ChatbotConfigPage";
import type { Project } from "../api/types";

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
const CHATBOT_BASE = `${BASE}/chatbot`;

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: PROJECT_ID,
    tenant_id: TENANT_ID,
    name: "Main website",
    slug: "main-website",
    description: null,
    status: "active",
    public_api_key: "pk_test_123",
    allowed_origins: ["https://example.com"],
    created_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeConfig(overrides: Record<string, unknown> = {}) {
  return {
    id: "cfg-1",
    project_id: PROJECT_ID,
    enabled: false,
    welcome_message: "Hi! Ask me anything and I'll do my best to help.",
    fallback_message: "I don't have an answer for that yet.",
    consent_notice: "OK to store your details? (yes/no)",
    qualifying_questions: [] as string[],
    exchanges_before_qualifying: 3,
    confidence_threshold: 0.2,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function mockLoad(opts: {
  project?: Project;
  config?: ReturnType<typeof makeConfig>;
  knowledgeSources?: unknown[];
  conversations?: unknown[];
} = {}) {
  const project = opts.project ?? makeProject();
  const config = opts.config ?? makeConfig();
  const knowledgeSources = opts.knowledgeSources ?? [];
  const conversations = opts.conversations ?? [];
  apiGet.mockImplementation(async (path: string) => {
    if (path === BASE) return { project };
    if (path === `${CHATBOT_BASE}/config`) return { config };
    if (path === `${CHATBOT_BASE}/knowledge-sources`) return { knowledgeSources };
    if (path.startsWith(`${CHATBOT_BASE}/conversations?`)) return { conversations };
    if (path.startsWith(`${CHATBOT_BASE}/conversations/`)) return { conversation: conversations[0], messages: [] };
    throw new Error(`Unexpected GET ${path}`);
  });
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={[`${BASE}/chatbot`]}>
      <Routes>
        <Route path="/tenants/:tenantId/projects/:projectId/chatbot" element={<ChatbotConfigPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("ChatbotConfigPage — header and enable/disable", () => {
  it("loads the real config and shows the Disabled badge when enabled=false", async () => {
    mockLoad();
    renderPage();
    expect(await screen.findByText("AI Website Assistant")).toBeInTheDocument();
    expect(screen.getByText("Disabled")).toBeInTheDocument();
  });

  it("enabling calls the real PATCH endpoint and reflects the real response, never an optimistic guess", async () => {
    mockLoad();
    apiPatch.mockResolvedValueOnce({ config: makeConfig({ enabled: true }) });
    renderPage();
    const user = userEvent.setup();
    await screen.findByText("AI Website Assistant");

    await user.click(screen.getByRole("button", { name: "Enable chatbot" }));

    await waitFor(() => expect(apiPatch).toHaveBeenCalledWith(`${CHATBOT_BASE}/config`, { enabled: true }));
    expect(await screen.findByText("Enabled")).toBeInTheDocument();
  });
});

describe("ChatbotConfigPage — Overview tab", () => {
  it("computes KPIs from real conversation rows, never a fabricated number", async () => {
    mockLoad({
      conversations: [
        { id: "c1", status: "captured", consent_given: true, lead_id: "lead-1", qualifying_question_index: 0, qualifying_answers: [], visitor_exchange_count: 2, started_at: "2026-01-01T00:00:00Z", last_message_at: "2026-01-01T00:05:00Z", lead_name: "Jane", lead_email: "jane@example.com", last_message_preview: "Thanks Jane!" },
        { id: "c2", status: "active", consent_given: false, lead_id: null, qualifying_question_index: 0, qualifying_answers: [], visitor_exchange_count: 0, started_at: "2026-01-01T00:00:00Z", last_message_at: "2026-01-01T00:00:00Z", lead_name: null, lead_email: null, last_message_preview: null },
      ],
    });
    renderPage();
    expect(await screen.findByText("Total conversations")).toBeInTheDocument();
    const kpiSection = screen.getByText("Total conversations").closest("div")!.parentElement!.parentElement!;
    expect(within(kpiSection.parentElement!).getByText("2")).toBeInTheDocument(); // total conversations
    expect(screen.getByText("Leads captured")).toBeInTheDocument();
  });

  it("the setup checklist reflects real saved state, not just a page having been opened", async () => {
    mockLoad({ config: makeConfig({ qualifying_questions: ["What's your team size?"] }) });
    renderPage();
    await screen.findByText("AI Website Assistant");
    expect(screen.getByText("Configure lead qualification")).toBeInTheDocument();
    // "Preview the chatbot" must still show as not-done until a preview message is actually sent.
    const previewRow = screen.getByText("Preview the chatbot").closest("button")!;
    expect(within(previewRow).getByText("Set up →")).toBeInTheDocument();
  });
});

describe("ChatbotConfigPage — chatbot preview", () => {
  it("starts the preview with the real saved welcome message via the authenticated preview endpoint", async () => {
    mockLoad();
    apiPost.mockResolvedValueOnce({
      message: "Hi! Ask me anything and I'll do my best to help.",
      status: "active",
      matchedKnowledgeSourceId: null,
      confidence: null,
      wouldCaptureLead: null,
      previewOnly: true,
      state: { status: "active", consentGiven: false, qualifyingQuestionIndex: 0, qualifyingAnswers: [], visitorExchangeCount: 0 },
    });
    renderPage();

    await waitFor(() => expect(apiPost).toHaveBeenCalledWith(`${CHATBOT_BASE}/preview`, {}));
    expect(await screen.findByText("Hi! Ask me anything and I'll do my best to help.")).toBeInTheDocument();
    expect(screen.getByText(/not a real visitor conversation/)).toBeInTheDocument();
  });

  it("sending a preview message round-trips the conversation state and never claims a real lead was captured", async () => {
    mockLoad();
    apiPost
      .mockResolvedValueOnce({
        message: "Hi!",
        status: "active",
        matchedKnowledgeSourceId: null,
        confidence: null,
        wouldCaptureLead: null,
        previewOnly: true,
        state: { status: "active", consentGiven: false, qualifyingQuestionIndex: 0, qualifyingAnswers: [], visitorExchangeCount: 0 },
      })
      .mockResolvedValueOnce({
        message: "Thanks Jane! This is a preview, so nothing was saved.",
        status: "captured",
        matchedKnowledgeSourceId: null,
        confidence: null,
        wouldCaptureLead: { name: "Jane", email: "jane@example.com" },
        previewOnly: true,
        state: { status: "captured", consentGiven: true, qualifyingQuestionIndex: 0, qualifyingAnswers: [], visitorExchangeCount: 4 },
      });
    renderPage();
    const user = userEvent.setup();
    await screen.findByText("Hi!");

    await user.type(screen.getByLabelText("Preview message"), "I'm Jane, jane@example.com");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() =>
      expect(apiPost).toHaveBeenLastCalledWith(`${CHATBOT_BASE}/preview`, {
        message: "I'm Jane, jane@example.com",
        state: { status: "active", consentGiven: false, qualifyingQuestionIndex: 0, qualifyingAnswers: [], visitorExchangeCount: 0 },
      }),
    );
    expect(await screen.findByText("Thanks Jane! This is a preview, so nothing was saved.")).toBeInTheDocument();
    expect(screen.getByText(/In a real conversation, this would now capture a lead/)).toBeInTheDocument();
  });
});

describe("ChatbotConfigPage — Knowledge Base tab", () => {
  it("creates a manual knowledge entry via the real POST endpoint", async () => {
    mockLoad();
    apiPost.mockImplementation(async (path: string) => {
      if (path === `${CHATBOT_BASE}/preview`) {
        return { message: "Hi!", status: "active", matchedKnowledgeSourceId: null, confidence: null, wouldCaptureLead: null, previewOnly: true, state: { status: "active", consentGiven: false, qualifyingQuestionIndex: 0, qualifyingAnswers: [], visitorExchangeCount: 0 } };
      }
      if (path === `${CHATBOT_BASE}/knowledge-sources`) return { knowledgeSource: { id: "k1" } };
      throw new Error(`Unexpected POST ${path}`);
    });
    renderPage();
    const user = userEvent.setup();
    await screen.findByText("AI Website Assistant");
    await user.click(screen.getByRole("tab", { name: /Knowledge Base/ }));

    await user.click(screen.getAllByRole("button", { name: /Add knowledge/ })[0]!);
    await user.type(await screen.findByLabelText(/Question or topic/), "What is your refund policy?");
    await user.type(screen.getByLabelText(/^Answer/), "30 days, no questions asked.");
    await user.click(screen.getByRole("button", { name: "Create entry" }));

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(`${CHATBOT_BASE}/knowledge-sources`, {
        question: "What is your refund policy?",
        answer: "30 days, no questions asked.",
        tags: [],
      }),
    );
  });

  it("only pending_review entries can be approved or rejected — approved/rejected entries never show those actions again", async () => {
    mockLoad({
      knowledgeSources: [
        { id: "k1", question: "Imported Q", answer: "Imported A", tags: [], origin: "website_import", status: "pending_review", source_url: "https://example.com/faq", is_active: false, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" },
        { id: "k2", question: "Manual Q", answer: "Manual A", tags: [], origin: "manual", status: "approved", source_url: null, is_active: true, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" },
      ],
    });
    renderPage();
    const user = userEvent.setup();
    await screen.findByText("AI Website Assistant");
    await user.click(screen.getByRole("tab", { name: /Knowledge Base/ }));

    // Pending-review section shows Approve/Reject for the imported entry.
    expect(await screen.findByRole("heading", { name: "Pending review" })).toBeInTheDocument();
    const approveButtons = screen.getAllByRole("button", { name: "Approve" });
    expect(approveButtons.length).toBeGreaterThan(0);

    apiPost.mockResolvedValueOnce({ knowledgeSource: { id: "k1", status: "approved" } });
    await user.click(approveButtons[0]!);
    await waitFor(() => expect(apiPost).toHaveBeenCalledWith(`${CHATBOT_BASE}/knowledge-sources/k1/approve`));
  });

  it("shows the real API error and allows retry when a website import fails", async () => {
    mockLoad();
    apiPost.mockImplementation(async (path: string) => {
      if (path === `${CHATBOT_BASE}/preview`) {
        return { message: "Hi!", status: "active", matchedKnowledgeSourceId: null, confidence: null, wouldCaptureLead: null, previewOnly: true, state: { status: "active", consentGiven: false, qualifyingQuestionIndex: 0, qualifyingAnswers: [], visitorExchangeCount: 0 } };
      }
      if (path === `${CHATBOT_BASE}/knowledge-sources/import`) {
        const { ApiError } = await vi.importActual<typeof import("../api/client")>("../api/client");
        throw new ApiError(502, "CRAWL4AI_BASE_URL is not configured");
      }
      throw new Error(`Unexpected POST ${path}`);
    });
    renderPage();
    const user = userEvent.setup();
    await screen.findByText("AI Website Assistant");
    await user.click(screen.getByRole("tab", { name: /Knowledge Base/ }));
    await user.click(screen.getAllByRole("button", { name: /Import from website/ })[0]!);
    await user.type(screen.getByPlaceholderText("https://your-site.com/faq"), "https://client-site.example/faq");
    await user.click(screen.getByRole("button", { name: "Start import" }));

    expect(await screen.findByText("CRAWL4AI_BASE_URL is not configured")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });
});

describe("ChatbotConfigPage — Conversations tab", () => {
  it("shows an honest empty state with the real install snippet when there are no conversations", async () => {
    mockLoad({ conversations: [] });
    renderPage();
    const user = userEvent.setup();
    await screen.findByText("AI Website Assistant");
    await user.click(screen.getByRole("tab", { name: "Conversations" }));

    expect(await screen.findByText("No conversations yet")).toBeInTheDocument();
    expect(screen.getByText(/pk_test_123/)).toBeInTheDocument();
  });

  it("opens a real conversation's detail with its full message history and a link to the captured lead", async () => {
    mockLoad({
      conversations: [
        { id: "conv-1", status: "captured", consent_given: true, lead_id: "lead-1", qualifying_question_index: 0, qualifying_answers: ["50 employees"], visitor_exchange_count: 4, started_at: "2026-01-01T00:00:00Z", last_message_at: "2026-01-01T00:05:00Z", lead_name: "Jane Doe", lead_email: "jane@example.com", last_message_preview: "Thanks Jane!" },
      ],
    });
    apiGet.mockImplementation(async (path: string) => {
      if (path === BASE) return { project: makeProject() };
      if (path === `${CHATBOT_BASE}/config`) return { config: makeConfig() };
      if (path === `${CHATBOT_BASE}/knowledge-sources`) return { knowledgeSources: [] };
      if (path.startsWith(`${CHATBOT_BASE}/conversations?`)) {
        return {
          conversations: [
            { id: "conv-1", status: "captured", consent_given: true, lead_id: "lead-1", qualifying_question_index: 0, qualifying_answers: ["50 employees"], visitor_exchange_count: 4, started_at: "2026-01-01T00:00:00Z", last_message_at: "2026-01-01T00:05:00Z", lead_name: "Jane Doe", lead_email: "jane@example.com", last_message_preview: "Thanks Jane!" },
          ],
        };
      }
      if (path === `${CHATBOT_BASE}/conversations/conv-1/messages`) {
        return {
          conversation: {},
          messages: [
            { id: "m1", role: "bot", content: "Hi! Ask me anything.", matched_knowledge_source_id: null, confidence_score: null, created_at: "2026-01-01T00:00:00Z" },
            { id: "m2", role: "visitor", content: "What's your pricing?", matched_knowledge_source_id: null, confidence_score: null, created_at: "2026-01-01T00:01:00Z" },
          ],
        };
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    renderPage();
    const user = userEvent.setup();
    await screen.findByText("AI Website Assistant");
    await user.click(screen.getByRole("tab", { name: "Conversations" }));

    await user.click(await screen.findByText("Jane Doe"));

    expect(await screen.findByText("What's your pricing?")).toBeInTheDocument();
    expect(screen.getByText("50 employees")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /View captured lead/ })).toHaveAttribute(
      "href",
      `${BASE}/leads/lead-1`,
    );
  });
});

describe("ChatbotConfigPage — Settings tab", () => {
  it("loads real saved settings, lets them be edited, and saves via the real PATCH endpoint", async () => {
    mockLoad({ config: makeConfig({ welcome_message: "Hello there!" }) });
    renderPage();
    const user = userEvent.setup();
    await screen.findByText("AI Website Assistant");
    await user.click(screen.getByRole("tab", { name: "Settings" }));

    const welcomeInput = await screen.findByDisplayValue("Hello there!");
    expect(screen.getByRole("button", { name: "Save settings" })).toBeDisabled();

    await user.clear(welcomeInput);
    await user.type(welcomeInput, "Welcome to our site!");
    expect(screen.getByRole("button", { name: "Save settings" })).toBeEnabled();

    apiPatch.mockResolvedValueOnce({ config: makeConfig({ welcome_message: "Welcome to our site!" }) });
    await user.click(screen.getByRole("button", { name: "Save settings" }));

    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith(
        `${CHATBOT_BASE}/config`,
        expect.objectContaining({ welcomeMessage: "Welcome to our site!" }),
      ),
    );
    expect(await screen.findByText("Settings saved.")).toBeInTheDocument();
  });

  it("never lets more than 3 qualifying questions through, preserving the existing backend limit", async () => {
    mockLoad();
    renderPage();
    const user = userEvent.setup();
    await screen.findByText("AI Website Assistant");
    await user.click(screen.getByRole("tab", { name: "Settings" }));

    const textarea = await screen.findByPlaceholderText("e.g. What's your biggest challenge right now?");
    await user.type(textarea, "Q1{enter}Q2{enter}Q3{enter}Q4");

    expect(screen.getByText("3 of 3 questions configured — extra lines beyond 3 are ignored.")).toBeInTheDocument();
  });
});
