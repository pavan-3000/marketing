import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import {
  Bot,
  CircleCheck,
  Circle,
  Globe,
  MessageCircle,
  Pencil,
  Plus,
  RefreshCw,
  Send,
  ShieldCheck,
  Sparkles,
  Trash2,
  Users,
  TriangleAlert,
  ExternalLink,
} from "lucide-react";
import { Link } from "react-router-dom";
import type { ColumnDef } from "@tanstack/react-table";
import { Layout } from "../components/Layout";
import { moduleCrumbs, revealSection } from "../components/page/PageHeader";
import { WorkspaceTabs } from "../components/page/WorkspaceTabs";
import { engagementTabs } from "./engagement/engagementTabs";
import { api, ApiError, API_BASE_URL } from "../api/client";
import type { Project } from "../api/types";
import { Badge, type BadgeTone } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle, StatCard, StatGrid } from "../ui/Card";
import {
  ConfirmDialog,
} from "../ui/ConfirmDialog";
import { DataTable, type DataTableFilter } from "../ui/DataTable";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/Dialog";
import { Drawer, DrawerContent, DrawerDescription, DrawerHeader, DrawerTitle } from "../ui/Drawer";
import { EmptyState } from "../ui/EmptyState";
import { ErrorState } from "../ui/ErrorState";
import { Field } from "../ui/Field";
import { Input, Textarea } from "../ui/Input";
import { Skeleton, SkeletonText } from "../ui/Skeleton";
import { CodeBlock } from "../ui/CopyField";
import { Switch } from "../ui/Switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/Tabs";
import { toast } from "../ui/Toast";
import { cn } from "../ui/cn";

// ---------------------------------------------------------------------------
// Shapes — mirror apps/api/src/routes/chatbotAdmin.ts and packages/db
// migrations 271-275 exactly. Kept page-local (same convention as other
// not-yet-shared-type pages in this app) rather than apps/dashboard/src/
// api/types.ts, which other agents are editing in parallel this round.
// ---------------------------------------------------------------------------

interface ChatbotConfig {
  id: string;
  project_id: string;
  enabled: boolean;
  welcome_message: string;
  fallback_message: string;
  consent_notice: string;
  qualifying_questions: string[];
  exchanges_before_qualifying: number;
  confidence_threshold: number;
  created_at: string;
  updated_at: string;
}

type KnowledgeSourceStatus = "pending_review" | "approved" | "rejected";
type KnowledgeSourceOrigin = "manual" | "website_import";

interface KnowledgeSource {
  id: string;
  question: string;
  answer: string;
  tags: string[];
  origin: KnowledgeSourceOrigin;
  status: KnowledgeSourceStatus;
  source_url: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

type ConversationStatus = "active" | "awaiting_consent" | "qualifying" | "awaiting_contact" | "captured" | "ended";

interface Conversation {
  id: string;
  status: ConversationStatus;
  consent_given: boolean;
  lead_id: string | null;
  qualifying_question_index: number;
  qualifying_answers: string[];
  visitor_exchange_count: number;
  started_at: string;
  last_message_at: string;
  // Additive columns from the GET .../conversations enhancement (see
  // chatbotAdmin.ts's doc comment on that route).
  lead_name: string | null;
  lead_email: string | null;
  last_message_preview: string | null;
}

interface ConversationMessage {
  id: string;
  role: "visitor" | "bot";
  content: string;
  matched_knowledge_source_id: string | null;
  confidence_score: string | number | null;
  created_at: string;
}

interface PreviewState {
  status: ConversationStatus;
  consentGiven: boolean;
  qualifyingQuestionIndex: number;
  qualifyingAnswers: string[];
  visitorExchangeCount: number;
}

interface PreviewTurnResponse {
  message: string;
  status: ConversationStatus;
  matchedKnowledgeSourceId: string | null;
  confidence: number | null;
  wouldCaptureLead: { name: string | null; email: string | null } | null;
  previewOnly: true;
  state: PreviewState;
}

interface PreviewChatMessage {
  role: "bot" | "visitor";
  content: string;
  matchedKnowledgeSourceId?: string | null;
}

// The real DB default for welcome_message (packages/db/migrations/
// 274_create_chatbot_configs.sql) — used ONLY to tell whether a tenant has
// ever actually customized it, never duplicated as a second source of truth
// for the value itself.
const DEFAULT_WELCOME_MESSAGE = "Hi! Ask me anything and I'll do my best to help.";

function statusTone(status: KnowledgeSourceStatus): BadgeTone {
  switch (status) {
    case "approved":
      return "success";
    case "pending_review":
      return "warning";
    case "rejected":
      return "danger";
    default:
      return "neutral";
  }
}

function statusLabel(status: KnowledgeSourceStatus): string {
  switch (status) {
    case "approved":
      return "Approved";
    case "pending_review":
      return "Pending review";
    case "rejected":
      return "Rejected";
  }
}

function relativeTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "—";
  const diffMs = Date.now() - then;
  const diffMin = Math.round(diffMs / 60000);
  if (diffMin < 1) return "just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.round(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d ago`;
  return new Date(iso).toLocaleDateString();
}

const STALE_FLOW_MS = 30 * 60 * 1000; // 30 minutes — see conversationBucket() below

type ConversationBucket = "new" | "lead_captured" | "needs_attention" | "closed" | "in_progress";

/**
 * Derives an honest, real-data-only "attention" bucket for a conversation —
 * no fabricated status exists in chatbot_conversations, so every case here
 * maps directly from columns the API actually returns:
 *   - closed            -- status = 'ended'
 *   - lead_captured      -- status = 'captured' (a real leads row exists)
 *   - needs_attention    -- bot is mid-flow (awaiting consent/qualifying
 *                           answers/contact info) and the visitor has gone
 *                           quiet for 30+ minutes — a real stalled handoff,
 *                           not a guess.
 *   - new                -- conversation started, visitor hasn't replied yet
 *   - in_progress        -- still active and exchanging messages normally
 *                           (shown under "All", has no dedicated filter
 *                           button — matches the product spec's 4 filters
 *                           plus "All").
 */
function conversationBucket(c: Conversation): ConversationBucket {
  if (c.status === "ended") return "closed";
  if (c.status === "captured") return "lead_captured";
  const midFlow = c.status === "awaiting_consent" || c.status === "qualifying" || c.status === "awaiting_contact";
  if (midFlow && Date.now() - new Date(c.last_message_at).getTime() > STALE_FLOW_MS) return "needs_attention";
  if (c.status === "active" && c.visitor_exchange_count === 0) return "new";
  return "in_progress";
}

function apiOrigin(): string {
  // Same convention as ProjectPage.tsx's apiOrigin(): API_BASE_URL looks
  // like "http://localhost:4000/api/v1" — the embed widget's data-api-base
  // is everything up to (not including) "/api/v1".
  return API_BASE_URL.replace(/\/api\/v1\/?$/, "");
}

function previewedKey(projectId: string): string {
  return `devlaunch.chatbotPreviewed.${projectId}`;
}

function hasPreviewedThisSession(projectId: string): boolean {
  try {
    return sessionStorage.getItem(previewedKey(projectId)) === "1";
  } catch {
    return false;
  }
}

function markPreviewed(projectId: string): void {
  try {
    sessionStorage.setItem(previewedKey(projectId), "1");
  } catch {
    // ignore — this is a soft, session-local nicety, never required
  }
}

// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

export function ChatbotConfigPage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = searchParams.get("tab") ?? "overview";

  const [project, setProject] = useState<Project | null>(null);
  const [config, setConfig] = useState<ChatbotConfig | null>(null);
  const [knowledgeSources, setKnowledgeSources] = useState<KnowledgeSource[] | null>(null);
  const [conversations, setConversations] = useState<Conversation[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [togglingEnabled, setTogglingEnabled] = useState(false);
  const [previewed, setPreviewed] = useState(() => (projectId ? hasPreviewedThisSession(projectId) : false));

  const load = useCallback(async () => {
    if (!tenantId || !projectId) return;
    try {
      const [projectRes, configRes, knowledgeRes, conversationsRes] = await Promise.all([
        api.get<{ project: Project }>(`/tenants/${tenantId}/projects/${projectId}`),
        api.get<{ config: ChatbotConfig }>(`/tenants/${tenantId}/projects/${projectId}/chatbot/config`),
        api.get<{ knowledgeSources: KnowledgeSource[] }>(
          `/tenants/${tenantId}/projects/${projectId}/chatbot/knowledge-sources`,
        ),
        api.get<{ conversations: Conversation[] }>(
          `/tenants/${tenantId}/projects/${projectId}/chatbot/conversations?limit=200`,
        ),
      ]);
      setProject(projectRes.project);
      setConfig(configRes.config);
      setKnowledgeSources(knowledgeRes.knowledgeSources);
      setConversations(conversationsRes.conversations);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load the AI website assistant for this project.");
    } finally {
      setLoading(false);
    }
  }, [tenantId, projectId]);

  useEffect(() => {
    load();
  }, [load]);

  async function handleToggleEnabled() {
    if (!tenantId || !projectId || !config) return;
    setTogglingEnabled(true);
    try {
      const res = await api.patch<{ config: ChatbotConfig }>(
        `/tenants/${tenantId}/projects/${projectId}/chatbot/config`,
        { enabled: !config.enabled },
      );
      setConfig(res.config);
      toast.success(res.config.enabled ? "Chatbot enabled on your website." : "Chatbot disabled.");
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "Could not update the chatbot.");
    } finally {
      setTogglingEnabled(false);
    }
  }

  function goToTab(tab: string, anchorId?: string) {
    setSearchParams((p) => {
      p.set("tab", tab);
      return p;
    });
    if (anchorId) revealSection(anchorId);
  }

  function handlePreviewed() {
    if (!projectId || previewed) return;
    markPreviewed(projectId);
    setPreviewed(true);
  }

  const crumbs = moduleCrumbs(tenantId, projectId, "chatbot");

  if (loadError && !config) {
    return (
      <Layout crumbs={crumbs} projectName={project?.name}>
        <ErrorState message={loadError} onRetry={load} />
      </Layout>
    );
  }

  const pendingCount = (knowledgeSources ?? []).filter((k) => k.status === "pending_review").length;

  return (
    <Layout
      crumbs={crumbs}
      projectName={project?.name}
      secondaryNav={<WorkspaceTabs items={engagementTabs(tenantId, projectId)} activeId="chatbot" />}
    >
      <div data-ui className="flex flex-col gap-5 font-sans">
        {/* Premium header */}
        <header className="flex flex-col gap-4 rounded-card border border-border bg-surface p-5 shadow-card lg:flex-row lg:items-center lg:justify-between">
          <div className="flex min-w-0 items-start gap-3">
            <span className="grid size-11 shrink-0 place-items-center rounded-full bg-primary-soft text-primary-text" aria-hidden="true">
              <Bot className="size-5" />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="m-0 font-heading text-title-lg font-semibold text-foreground">AI Website Assistant</h1>
                {config ? (
                  <Badge tone={config.enabled ? "success" : "neutral"}>{config.enabled ? "Enabled" : "Disabled"}</Badge>
                ) : (
                  <Skeleton className="h-5 w-16 rounded-full" />
                )}
              </div>
              <p className="mt-1 mb-0 max-w-2xl text-body-sm text-muted-foreground">
                Turn website visitors into customers with an AI assistant that answers questions, understands visitor
                intent and captures qualified leads.
              </p>
              {config ? (
                <p className="mt-1 mb-0 text-caption text-subtle-foreground">Settings last updated {relativeTime(config.updated_at)}</p>
              ) : null}
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button variant="secondary" onClick={() => goToTab("overview", "chatbot-preview")}>
              <MessageCircle aria-hidden="true" />
              Preview chatbot
            </Button>
            {config ? (
              <Button
                variant={config.enabled ? "secondary" : "primary"}
                loading={togglingEnabled}
                onClick={handleToggleEnabled}
              >
                {config.enabled ? "Disable chatbot" : "Enable chatbot"}
              </Button>
            ) : null}
          </div>
        </header>

        {loadError ? <ErrorState compact message={loadError} onRetry={load} /> : null}

        <Tabs
          value={activeTab}
          onValueChange={(v) =>
            setSearchParams((p) => {
              p.set("tab", v);
              return p;
            })
          }
        >
          <TabsList aria-label="AI Website Assistant sections">
            <TabsTrigger value="overview">Overview</TabsTrigger>
            <TabsTrigger value="knowledge">
              Knowledge Base
              {pendingCount > 0 ? <Badge tone="warning">{pendingCount}</Badge> : null}
            </TabsTrigger>
            <TabsTrigger value="conversations">Conversations</TabsTrigger>
            <TabsTrigger value="settings">Settings</TabsTrigger>
          </TabsList>

          <TabsContent value="overview">
            <OverviewTab
              tenantId={tenantId}
              projectId={projectId}
              config={config}
              knowledgeSources={knowledgeSources}
              conversations={conversations}
              previewed={previewed}
              onPreviewed={handlePreviewed}
              onGoToTab={goToTab}
              loading={loading}
            />
          </TabsContent>

          <TabsContent value="knowledge">
            <KnowledgeBaseTab
              tenantId={tenantId}
              projectId={projectId}
              knowledgeSources={knowledgeSources}
              loading={loading}
              onReload={load}
            />
          </TabsContent>

          <TabsContent value="conversations">
            <ConversationsTab tenantId={tenantId} projectId={projectId} project={project} conversations={conversations} loading={loading} />
          </TabsContent>

          <TabsContent value="settings">
            <SettingsTab tenantId={tenantId} projectId={projectId} config={config} loading={loading} onSaved={setConfig} />
          </TabsContent>
        </Tabs>
      </div>
    </Layout>
  );
}

// ---------------------------------------------------------------------------
// Overview tab
// ---------------------------------------------------------------------------

function OverviewTab({
  tenantId,
  projectId,
  config,
  knowledgeSources,
  conversations,
  previewed,
  onPreviewed,
  onGoToTab,
  loading,
}: {
  tenantId: string | undefined;
  projectId: string | undefined;
  config: ChatbotConfig | null;
  knowledgeSources: KnowledgeSource[] | null;
  conversations: Conversation[] | null;
  previewed: boolean;
  onPreviewed: () => void;
  onGoToTab: (tab: string, anchorId?: string) => void;
  loading: boolean;
}) {
  const totalConversations = conversations?.length ?? null;
  const atCap = conversations !== null && conversations.length === 200;
  const engaged = conversations ? conversations.filter((c) => c.visitor_exchange_count > 0).length : null;
  const leadsCaptured = conversations ? conversations.filter((c) => c.lead_id).length : null;
  const needingAttention = conversations ? conversations.filter((c) => conversationBucket(c) === "needs_attention").length : null;

  const suffix = (n: number | null) => (atCap && n !== null ? `${n}+` : n === null ? null : `${n}`);

  const pendingReview = (knowledgeSources ?? []).filter((k) => k.status === "pending_review").length;
  const hasKnowledge = (knowledgeSources ?? []).length > 0;
  const welcomeConfigured = Boolean(config && config.welcome_message.trim() !== DEFAULT_WELCOME_MESSAGE);
  const qualificationConfigured = Boolean(config && config.qualifying_questions.length > 0);

  const checklist: { label: string; done: boolean; onAction: () => void }[] = [
    { label: "Configure your welcome message", done: welcomeConfigured, onAction: () => onGoToTab("settings", "welcome-message-field") },
    { label: "Add knowledge entries", done: hasKnowledge, onAction: () => onGoToTab("knowledge") },
    { label: "Review imported website content", done: pendingReview === 0, onAction: () => onGoToTab("knowledge", "pending-review-section") },
    { label: "Configure lead qualification", done: qualificationConfigured, onAction: () => onGoToTab("settings", "lead-qualification-section") },
    { label: "Preview the chatbot", done: previewed, onAction: () => onGoToTab("overview", "chatbot-preview") },
    { label: "Enable the website widget", done: Boolean(config?.enabled), onAction: () => onGoToTab("settings", "general-settings-section") },
  ];
  const completedCount = checklist.filter((c) => c.done).length;
  const nextStep = checklist.find((c) => !c.done);

  return (
    <div className="flex flex-col gap-5 pt-1">
      <StatGrid>
        <StatCard label="Total conversations" value={suffix(totalConversations)} loading={loading} icon={<MessageCircle />} />
        <StatCard
          label="Website visitors engaged"
          value={suffix(engaged)}
          loading={loading}
          icon={<Users />}
          help="Replied at least once"
        />
        <StatCard label="Leads captured" value={suffix(leadsCaptured)} loading={loading} icon={<ShieldCheck />} />
        <StatCard
          label="Needs attention"
          value={suffix(needingAttention)}
          loading={loading}
          icon={<TriangleAlert />}
          help="Stalled mid-conversation 30+ min"
        />
      </StatGrid>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[1.1fr_1fr]">
        <Card>
          <CardHeader>
            <CardTitle>Setup progress</CardTitle>
            <CardDescription>
              {completedCount} of {checklist.length} steps complete — based on what's actually saved, never just on a
              page being opened.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-2">
            {nextStep ? (
              <div className="mb-1 flex items-center justify-between gap-3 rounded-control border border-primary/30 bg-primary-soft px-3.5 py-2.5">
                <span className="text-body-sm font-medium text-primary-text">Next: {nextStep.label}</span>
                <Button size="sm" onClick={nextStep.onAction}>
                  Go
                </Button>
              </div>
            ) : (
              <div className="mb-1 flex items-center gap-2 rounded-control border border-success/30 bg-success-bg px-3.5 py-2.5 text-body-sm font-medium text-success-fg">
                <CircleCheck className="size-4" aria-hidden="true" />
                Everything is set up.
              </div>
            )}
            <ul className="m-0 flex list-none flex-col gap-1 p-0">
              {checklist.map((item) => (
                <li key={item.label}>
                  <button
                    type="button"
                    onClick={item.onAction}
                    className="focus-ring flex w-full items-center justify-between gap-3 rounded-control px-2.5 py-2 text-left hover:bg-surface-sunken"
                  >
                    <span className="flex items-center gap-2.5">
                      {item.done ? (
                        <CircleCheck className="size-4 shrink-0 text-success-fg" aria-hidden="true" />
                      ) : (
                        <Circle className="size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
                      )}
                      <span className="text-body-sm font-medium text-foreground">{item.label}</span>
                    </span>
                    {!item.done ? <span className="shrink-0 text-caption font-medium text-primary-text">Set up →</span> : null}
                  </button>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>

        <div id="chatbot-preview">
          <ChatbotPreviewCard tenantId={tenantId} projectId={projectId} config={config} onSentMessage={onPreviewed} />
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Preview — authenticated POST .../chatbot/preview, same decision engine as
// the real public widget, zero DB writes. See chatbotAdmin.ts's doc comment.
// ---------------------------------------------------------------------------

function ChatbotPreviewCard({
  tenantId,
  projectId,
  config,
  onSentMessage,
}: {
  tenantId: string | undefined;
  projectId: string | undefined;
  config: ChatbotConfig | null;
  onSentMessage: () => void;
}) {
  const [messages, setMessages] = useState<PreviewChatMessage[]>([]);
  const [previewState, setPreviewState] = useState<PreviewState | null>(null);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wouldCaptureLead, setWouldCaptureLead] = useState<{ name: string | null; email: string | null } | null>(null);
  const started = useRef(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const start = useCallback(async () => {
    if (!tenantId || !projectId) return;
    setError(null);
    setWouldCaptureLead(null);
    try {
      const res = await api.post<PreviewTurnResponse>(`/tenants/${tenantId}/projects/${projectId}/chatbot/preview`, {});
      setMessages([{ role: "bot", content: res.message }]);
      setPreviewState(res.state);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not start the chatbot preview.");
    }
  }, [tenantId, projectId]);

  useEffect(() => {
    if (!config || started.current) return;
    started.current = true;
    start();
  }, [config, start]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el && typeof el.scrollTo === "function") el.scrollTo({ top: el.scrollHeight });
  }, [messages]);

  async function handleSend(e?: FormEvent) {
    e?.preventDefault();
    const text = input.trim();
    if (!text || !tenantId || !projectId || !previewState || sending) return;
    setSending(true);
    setError(null);
    setMessages((m) => [...m, { role: "visitor", content: text }]);
    setInput("");
    try {
      const res = await api.post<PreviewTurnResponse>(`/tenants/${tenantId}/projects/${projectId}/chatbot/preview`, {
        message: text,
        state: previewState,
      });
      setMessages((m) => [...m, { role: "bot", content: res.message, matchedKnowledgeSourceId: res.matchedKnowledgeSourceId }]);
      setPreviewState(res.state);
      if (res.wouldCaptureLead) setWouldCaptureLead(res.wouldCaptureLead);
      onSentMessage();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not reach the chatbot preview.");
    } finally {
      setSending(false);
    }
  }

  function handleReset() {
    setMessages([]);
    setPreviewState(null);
    setWouldCaptureLead(null);
    setError(null);
    start();
  }

  return (
    <Card className="flex h-full flex-col">
      <CardHeader className="flex-row items-center justify-between gap-2">
        <div>
          <CardTitle>Chatbot preview</CardTitle>
          <CardDescription>Test the real chatbot — your actual welcome message, knowledge and flow.</CardDescription>
        </div>
        <Button variant="ghost" size="sm" onClick={handleReset}>
          <RefreshCw aria-hidden="true" />
          Restart
        </Button>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col gap-3">
        <div className="flex items-center gap-1.5 rounded-control bg-warning-bg px-2.5 py-1.5 text-caption font-medium text-warning-fg">
          <Sparkles className="size-3.5 shrink-0" aria-hidden="true" />
          Preview / test only — this is not a real visitor conversation, and nothing here is saved as a lead.
        </div>

        {error ? <ErrorState compact message={error} onRetry={previewState ? undefined : start} /> : null}

        <div
          ref={scrollRef}
          className="flex min-h-56 flex-1 flex-col gap-2 overflow-y-auto rounded-control border border-border bg-surface-muted p-3"
          aria-live="polite"
        >
          {messages.length === 0 && !error ? (
            <div className="flex flex-1 items-center justify-center">
              <SkeletonText lines={2} className="w-40" />
            </div>
          ) : (
            messages.map((m, i) => (
              <div key={i} className={cn("flex", m.role === "visitor" ? "justify-end" : "justify-start")}>
                <span
                  className={cn(
                    "max-w-[85%] rounded-control px-3 py-1.5 text-body-sm",
                    m.role === "visitor" ? "bg-primary text-primary-foreground" : "border border-border bg-surface text-foreground",
                  )}
                >
                  {m.content}
                </span>
              </div>
            ))
          )}
        </div>

        {wouldCaptureLead ? (
          <p className="m-0 rounded-control bg-info-bg px-3 py-2 text-caption text-info-fg">
            In a real conversation, this would now capture a lead ({wouldCaptureLead.name ?? wouldCaptureLead.email}) —
            nothing was saved here.
          </p>
        ) : null}

        <form onSubmit={handleSend} className="flex gap-2">
          <Input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={previewState?.status === "captured" || previewState?.status === "ended" ? "Conversation finished — restart to try again" : "Type a visitor message…"}
            disabled={!previewState || sending}
            aria-label="Preview message"
          />
          <Button type="submit" size="icon" disabled={!previewState || sending || !input.trim()} aria-label="Send">
            <Send aria-hidden="true" />
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Knowledge Base tab
// ---------------------------------------------------------------------------

function KnowledgeBaseTab({
  tenantId,
  projectId,
  knowledgeSources,
  loading,
  onReload,
}: {
  tenantId: string | undefined;
  projectId: string | undefined;
  knowledgeSources: KnowledgeSource[] | null;
  loading: boolean;
  onReload: () => Promise<void>;
}) {
  const [addOpen, setAddOpen] = useState(false);
  const [editing, setEditing] = useState<KnowledgeSource | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [deleting, setDeleting] = useState<KnowledgeSource | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);

  const approved = (knowledgeSources ?? []).filter((k) => k.status === "approved").length;
  const pending = (knowledgeSources ?? []).filter((k) => k.status === "pending_review");
  const rejected = (knowledgeSources ?? []).filter((k) => k.status === "rejected").length;
  const lastImport = (knowledgeSources ?? [])
    .filter((k) => k.origin === "website_import")
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())[0];

  async function handleApproveReject(id: string, action: "approve" | "reject") {
    if (!tenantId || !projectId) return;
    setReviewError(null);
    try {
      await api.post(`/tenants/${tenantId}/projects/${projectId}/chatbot/knowledge-sources/${id}/${action}`);
      await onReload();
      toast.success(action === "approve" ? "Approved — now live for the chatbot." : "Rejected.");
    } catch (err) {
      setReviewError(err instanceof ApiError ? err.message : "Could not review this entry.");
    }
  }

  async function handleDelete(source: KnowledgeSource) {
    if (!tenantId || !projectId) return;
    await api.delete(`/tenants/${tenantId}/projects/${projectId}/chatbot/knowledge-sources/${source.id}`);
    await onReload();
    toast.success("Deleted.");
  }

  const columns = useMemo<ColumnDef<KnowledgeSource, unknown>[]>(
    () => [
      {
        accessorKey: "question",
        header: "Question / topic",
        cell: ({ row }) => <span className="font-medium text-foreground">{row.original.question}</span>,
      },
      {
        accessorKey: "answer",
        header: "Answer preview",
        cell: ({ row }) => <span className="line-clamp-2 max-w-sm text-muted-foreground">{row.original.answer}</span>,
      },
      {
        id: "category",
        header: "Category",
        cell: ({ row }) =>
          row.original.tags[0] ? <Badge tone="outline">{row.original.tags[0]}</Badge> : <span className="text-subtle-foreground">—</span>,
      },
      {
        accessorKey: "status",
        header: "Status",
        cell: ({ row }) => (
          <div className="flex flex-wrap gap-1.5">
            <Badge tone={statusTone(row.original.status)}>{statusLabel(row.original.status)}</Badge>
            {row.original.origin === "website_import" ? <Badge tone="info">Imported</Badge> : null}
          </div>
        ),
      },
      {
        id: "updated",
        header: "Updated",
        accessorFn: (row) => row.updated_at,
        cell: ({ row }) => <span className="text-muted-foreground">{relativeTime(row.original.updated_at)}</span>,
      },
      {
        id: "actions",
        header: "",
        enableHiding: false,
        enableSorting: false,
        cell: ({ row }) => {
          const source = row.original;
          return (
            <div className="flex items-center justify-end gap-1.5" onClick={(e) => e.stopPropagation()}>
              {source.status === "pending_review" ? (
                <>
                  <Button size="sm" onClick={() => handleApproveReject(source.id, "approve")}>
                    Approve
                  </Button>
                  <Button size="sm" variant="secondary" onClick={() => handleApproveReject(source.id, "reject")}>
                    Reject
                  </Button>
                </>
              ) : (
                <Button size="icon-sm" variant="ghost" aria-label="Edit" onClick={() => setEditing(source)}>
                  <Pencil aria-hidden="true" />
                </Button>
              )}
              <Button size="icon-sm" variant="ghost" aria-label="Delete" onClick={() => setDeleting(source)}>
                <Trash2 aria-hidden="true" className="text-danger-fg" />
              </Button>
            </div>
          );
        },
      },
    ],
    [],
  );

  const filters: DataTableFilter[] = [
    {
      columnId: "status",
      label: "Status",
      options: [
        { label: "Approved", value: "approved" },
        { label: "Pending review", value: "pending_review" },
        { label: "Rejected", value: "rejected" },
      ],
    },
  ];

  return (
    <div className="flex flex-col gap-5 pt-1">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="m-0 font-heading text-title-sm font-semibold text-foreground">Knowledge Base</h2>
          <p className="mt-1 mb-0 max-w-xl text-body-sm text-muted-foreground">
            Teach your AI assistant about your business, products, services and frequently asked questions.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={() => setImportOpen(true)}>
            <Globe aria-hidden="true" />
            Import from website
          </Button>
          <Button onClick={() => setAddOpen(true)}>
            <Plus aria-hidden="true" />
            Add knowledge
          </Button>
        </div>
      </div>

      <StatGrid>
        <StatCard label="Approved" value={loading ? null : approved} loading={loading} icon={<CircleCheck />} />
        <StatCard label="Pending review" value={loading ? null : pending.length} loading={loading} icon={<TriangleAlert />} />
        <StatCard label="Rejected" value={loading ? null : rejected} loading={loading} icon={<Trash2 />} />
        <StatCard
          label="Last import"
          value={loading ? null : lastImport ? relativeTime(lastImport.created_at) : "Never imported"}
          loading={loading}
          icon={<Globe />}
        />
      </StatGrid>

      {pending.length > 0 ? (
        <Card id="pending-review-section" className="border-warning/40">
          <CardHeader>
            <CardTitle>Pending review</CardTitle>
            <CardDescription>
              Extracted from your website import — not live yet. Approve each one you want the bot to actually use, or
              reject it. Pending entries can never be used to answer a real visitor.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            {reviewError ? <ErrorState compact message={reviewError} /> : null}
            {pending.map((k) => (
              <div key={k.id} className="flex flex-col gap-2 rounded-control border border-border bg-surface p-3.5 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0">
                  <p className="m-0 font-medium text-foreground">{k.question}</p>
                  <p className="m-0 mt-0.5 text-body-sm text-muted-foreground">{k.answer}</p>
                  {k.source_url ? (
                    <p className="m-0 mt-1 truncate text-caption text-subtle-foreground">Source: {k.source_url}</p>
                  ) : null}
                </div>
                <div className="flex shrink-0 gap-2">
                  <Button size="sm" onClick={() => handleApproveReject(k.id, "approve")}>
                    Approve
                  </Button>
                  <Button size="sm" variant="secondary" onClick={() => handleApproveReject(k.id, "reject")}>
                    Reject
                  </Button>
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      ) : null}

      <DataTable
        label="Knowledge entries"
        columns={columns}
        data={knowledgeSources ?? []}
        getRowId={(row) => row.id}
        loading={loading}
        searchPlaceholder="Search questions and answers…"
        filters={filters}
        onRowClick={(row) => setEditing(row)}
        empty={
          <EmptyState
            title="No knowledge entries yet"
            description="The chatbot needs approved knowledge to answer reliably — add one manually or import from your website."
            action={
              <>
                <Button onClick={() => setAddOpen(true)}>
                  <Plus aria-hidden="true" />
                  Add knowledge
                </Button>
                <Button variant="secondary" onClick={() => setImportOpen(true)}>
                  <Globe aria-hidden="true" />
                  Import from website
                </Button>
              </>
            }
          />
        }
      />

      <KnowledgeEntryDialog
        open={addOpen || editing !== null}
        mode={editing ? "edit" : "create"}
        source={editing}
        tenantId={tenantId}
        projectId={projectId}
        onOpenChange={(open) => {
          if (!open) {
            setAddOpen(false);
            setEditing(null);
          }
        }}
        onSaved={onReload}
      />

      <ImportFromWebsiteDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        tenantId={tenantId}
        projectId={projectId}
        onImported={onReload}
      />

      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title="Delete this knowledge entry?"
        description="This removes it permanently — the chatbot will no longer be able to use it to answer visitors."
        destructive
        confirmLabel="Delete"
        details={deleting ? [{ label: "Question", value: deleting.question }] : undefined}
        onConfirm={() => (deleting ? handleDelete(deleting) : Promise.resolve())}
      />
    </div>
  );
}

function KnowledgeEntryDialog({
  open,
  mode,
  source,
  tenantId,
  projectId,
  onOpenChange,
  onSaved,
}: {
  open: boolean;
  mode: "create" | "edit";
  source: KnowledgeSource | null;
  tenantId: string | undefined;
  projectId: string | undefined;
  onOpenChange: (open: boolean) => void;
  onSaved: () => Promise<void>;
}) {
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState("");
  const [tagsText, setTagsText] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuestion(source?.question ?? "");
    setAnswer(source?.answer ?? "");
    setTagsText((source?.tags ?? []).join(", "));
    setError(null);
  }, [open, source]);

  const canSave = question.trim().length > 0 && answer.trim().length > 0 && !saving;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!tenantId || !projectId || !canSave) return;
    setSaving(true);
    setError(null);
    const tags = tagsText
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    try {
      if (mode === "edit" && source) {
        await api.patch(`/tenants/${tenantId}/projects/${projectId}/chatbot/knowledge-sources/${source.id}`, {
          question: question.trim(),
          answer: answer.trim(),
          tags,
        });
      } else {
        await api.post(`/tenants/${tenantId}/projects/${projectId}/chatbot/knowledge-sources`, {
          question: question.trim(),
          answer: answer.trim(),
          tags,
        });
      }
      await onSaved();
      toast.success(mode === "edit" ? "Knowledge entry updated." : "Knowledge entry added.");
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save this knowledge entry.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>{mode === "edit" ? "Edit knowledge entry" : "Add knowledge"}</DialogTitle>
            <DialogDescription>
              {mode === "edit"
                ? "Manually-added and approved entries are live immediately once saved."
                : "Manually-added entries are trusted as your own content and go live immediately."}
            </DialogDescription>
          </DialogHeader>
          <Field label="Question or topic" required>
            <Input value={question} onChange={(e) => setQuestion(e.target.value)} maxLength={500} placeholder="e.g. What is your refund policy?" />
          </Field>
          <Field label="Answer" required help="What the chatbot should say when a visitor asks this.">
            <Textarea value={answer} onChange={(e) => setAnswer(e.target.value)} rows={4} maxLength={5000} />
          </Field>
          <Field label="Category / tags" help="Comma-separated, optional — used to match related visitor questions.">
            <Input value={tagsText} onChange={(e) => setTagsText(e.target.value)} placeholder="pricing, refunds" />
          </Field>
          {error ? (
            <p role="alert" className="m-0 text-caption font-medium text-danger-fg">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!canSave} loading={saving}>
              {mode === "edit" ? "Save changes" : "Create entry"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ImportFromWebsiteDialog({
  open,
  onOpenChange,
  tenantId,
  projectId,
  onImported,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tenantId: string | undefined;
  projectId: string | undefined;
  onImported: () => Promise<void>;
}) {
  const [url, setUrl] = useState("");
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ count: number } | null>(null);

  useEffect(() => {
    if (open) {
      setUrl("");
      setError(null);
      setResult(null);
    }
  }, [open]);

  async function handleImport(e?: FormEvent) {
    e?.preventDefault();
    if (!tenantId || !projectId || !url.trim()) return;
    setImporting(true);
    setError(null);
    setResult(null);
    try {
      const res = await api.post<{ importedCount: number }>(
        `/tenants/${tenantId}/projects/${projectId}/chatbot/knowledge-sources/import`,
        { urls: [url.trim()] },
      );
      setResult({ count: res.importedCount });
      await onImported();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not import from that page.");
    } finally {
      setImporting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Import from website</DialogTitle>
          <DialogDescription>
            Enter a page on your own website. We'll crawl it and extract candidate Q&amp;A snippets — every one lands
            as <strong>pending review</strong> and the chatbot can never use it until you approve it below (or on the
            Knowledge Base tab).
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleImport} className="flex flex-col gap-3">
          <Field label="Page URL" help="A page on your own site, e.g. your FAQ or pricing page.">
            <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://your-site.com/faq" type="url" />
          </Field>
          {error ? <ErrorState compact message={error} onRetry={() => handleImport()} /> : null}
          {result ? (
            <p className="m-0 rounded-control bg-success-bg px-3 py-2 text-body-sm text-success-fg">
              Imported {result.count} candidate snippet{result.count === 1 ? "" : "s"} for review — go to the Knowledge
              Base tab's "Pending review" section to approve or reject each one.
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
              Close
            </Button>
            <Button type="submit" disabled={importing || !url.trim()} loading={importing}>
              Start import
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Conversations tab
// ---------------------------------------------------------------------------

const BUCKET_LABEL: Record<ConversationBucket, string> = {
  new: "New",
  lead_captured: "Lead captured",
  needs_attention: "Needs attention",
  closed: "Closed",
  in_progress: "In progress",
};

const BUCKET_TONE: Record<ConversationBucket, BadgeTone> = {
  new: "info",
  lead_captured: "success",
  needs_attention: "warning",
  closed: "neutral",
  in_progress: "brand",
};

function ConversationsTab({
  tenantId,
  projectId,
  project,
  conversations,
  loading,
}: {
  tenantId: string | undefined;
  projectId: string | undefined;
  project: Project | null;
  conversations: Conversation[] | null;
  loading: boolean;
}) {
  const [selected, setSelected] = useState<Conversation | null>(null);

  const columns = useMemo<ColumnDef<Conversation, unknown>[]>(
    () => [
      {
        id: "visitor",
        header: "Visitor",
        accessorFn: (row) => row.lead_name ?? row.lead_email ?? "",
        cell: ({ row }) => (
          <span className="font-medium text-foreground">{row.original.lead_name ?? row.original.lead_email ?? "Anonymous visitor"}</span>
        ),
      },
      {
        id: "bucket",
        header: "Stage",
        accessorFn: (row) => conversationBucket(row),
        cell: ({ row }) => {
          const b = conversationBucket(row.original);
          return <Badge tone={BUCKET_TONE[b]}>{BUCKET_LABEL[b]}</Badge>;
        },
      },
      {
        id: "preview",
        header: "Last message",
        cell: ({ row }) => <span className="line-clamp-1 max-w-xs text-muted-foreground">{row.original.last_message_preview ?? "—"}</span>,
      },
      {
        id: "started",
        header: "Started",
        accessorFn: (row) => row.started_at,
        cell: ({ row }) => <span className="text-muted-foreground">{relativeTime(row.original.started_at)}</span>,
      },
      {
        id: "last_interaction",
        header: "Last interaction",
        accessorFn: (row) => row.last_message_at,
        cell: ({ row }) => <span className="text-muted-foreground">{relativeTime(row.original.last_message_at)}</span>,
      },
      {
        id: "lead",
        header: "Lead",
        cell: ({ row }) =>
          row.original.lead_id ? <Badge tone="success">Captured</Badge> : <span className="text-subtle-foreground">—</span>,
      },
    ],
    [],
  );

  const filters: DataTableFilter[] = [
    {
      columnId: "bucket",
      label: "Stage",
      options: [
        { label: "New", value: "new" },
        { label: "Lead captured", value: "lead_captured" },
        { label: "Needs attention", value: "needs_attention" },
        { label: "Closed", value: "closed" },
      ],
    },
  ];

  const installSnippet = project?.public_api_key
    ? `<script src="${apiOrigin()}/embed/chatbot.js" defer\n        data-api-base="${apiOrigin()}"\n        data-project-key="${project.public_api_key}"></script>`
    : null;

  return (
    <div className="flex flex-col gap-4 pt-1">
      <DataTable
        label="Conversations"
        columns={columns}
        data={conversations ?? []}
        getRowId={(row) => row.id}
        loading={loading}
        searchPlaceholder="Search by visitor name or email…"
        filters={filters}
        onRowClick={(row) => setSelected(row)}
        empty={
          <EmptyState
            icon={<MessageCircle />}
            title="No conversations yet"
            description="They'll show up here once a visitor uses the chatbot widget on your website."
            action={
              installSnippet ? (
                <div className="w-full max-w-lg text-left">
                  <CodeBlock code={installSnippet} language="html" title="Paste this before </body>" />
                </div>
              ) : undefined
            }
          />
        }
      />

      <ConversationDetailDrawer
        conversation={selected}
        tenantId={tenantId}
        projectId={projectId}
        onOpenChange={(open) => !open && setSelected(null)}
      />
    </div>
  );
}

function ConversationDetailDrawer({
  conversation,
  tenantId,
  projectId,
  onOpenChange,
}: {
  conversation: Conversation | null;
  tenantId: string | undefined;
  projectId: string | undefined;
  onOpenChange: (open: boolean) => void;
}) {
  const [messages, setMessages] = useState<ConversationMessage[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!conversation || !tenantId || !projectId) {
      setMessages(null);
      return;
    }
    setMessages(null);
    setError(null);
    api
      .get<{ messages: ConversationMessage[] }>(
        `/tenants/${tenantId}/projects/${projectId}/chatbot/conversations/${conversation.id}/messages`,
      )
      .then((res) => setMessages(res.messages))
      .catch((err) => setError(err instanceof ApiError ? err.message : "Could not load this conversation."));
  }, [conversation, tenantId, projectId]);

  return (
    <Drawer open={conversation !== null} onOpenChange={onOpenChange}>
      <DrawerContent>
        {conversation ? (
          <>
            <DrawerHeader>
              <DrawerTitle>{conversation.lead_name ?? conversation.lead_email ?? "Anonymous visitor"}</DrawerTitle>
              <DrawerDescription>
                Started {new Date(conversation.started_at).toLocaleString()} · Last interaction{" "}
                {relativeTime(conversation.last_message_at)}
              </DrawerDescription>
            </DrawerHeader>

            <div className="flex flex-wrap gap-1.5">
              <Badge tone={BUCKET_TONE[conversationBucket(conversation)]}>{BUCKET_LABEL[conversationBucket(conversation)]}</Badge>
              <Badge tone={conversation.consent_given ? "success" : "neutral"}>
                {conversation.consent_given ? "Consent given" : "No consent on file"}
              </Badge>
              {conversation.lead_id ? (
                <Link
                  to={`/tenants/${tenantId}/projects/${projectId}/leads/${conversation.lead_id}`}
                  className="focus-ring inline-flex items-center gap-1 rounded-full border border-success/40 bg-success-bg px-2 py-0.5 text-caption font-medium text-success-fg hover:underline"
                >
                  View captured lead <ExternalLink className="size-3" aria-hidden="true" />
                </Link>
              ) : null}
            </div>

            {conversation.qualifying_answers.length > 0 ? (
              <div className="rounded-control border border-border bg-surface-muted p-3">
                <p className="m-0 text-caption font-semibold tracking-wide text-muted-foreground uppercase">Qualifying answers</p>
                <ul className="m-0 mt-1.5 flex list-none flex-col gap-1 p-0 text-body-sm">
                  {conversation.qualifying_answers.map((a, i) => (
                    <li key={i} className="text-foreground">
                      {a}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            <div className="flex-1 overflow-y-auto">
              {error ? (
                <ErrorState compact message={error} />
              ) : messages === null ? (
                <SkeletonText lines={5} />
              ) : messages.length === 0 ? (
                <EmptyState title="No messages recorded" />
              ) : (
                <div className="flex flex-col gap-2">
                  {messages.map((m) => (
                    <div key={m.id} className={cn("flex", m.role === "visitor" ? "justify-end" : "justify-start")}>
                      <div
                        className={cn(
                          "max-w-[85%] rounded-control px-3 py-1.5 text-body-sm",
                          m.role === "visitor" ? "bg-primary text-primary-foreground" : "border border-border bg-surface text-foreground",
                        )}
                      >
                        {m.content}
                        {m.matched_knowledge_source_id ? (
                          <div className="mt-1 text-caption opacity-80">
                            Matched a knowledge entry{m.confidence_score ? ` (${Math.round(Number(m.confidence_score) * 100)}% confidence)` : ""}
                          </div>
                        ) : null}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        ) : null}
      </DrawerContent>
    </Drawer>
  );
}

// ---------------------------------------------------------------------------
// Settings tab
// ---------------------------------------------------------------------------

function SettingsTab({
  tenantId,
  projectId,
  config,
  loading,
  onSaved,
}: {
  tenantId: string | undefined;
  projectId: string | undefined;
  config: ChatbotConfig | null;
  loading: boolean;
  onSaved: (config: ChatbotConfig) => void;
}) {
  const [welcomeMessage, setWelcomeMessage] = useState("");
  const [fallbackMessage, setFallbackMessage] = useState("");
  const [consentNotice, setConsentNotice] = useState("");
  const [qualifyingQuestionsText, setQualifyingQuestionsText] = useState("");
  const [exchangesBeforeQualifying, setExchangesBeforeQualifying] = useState(3);
  const [confidenceThreshold, setConfidenceThreshold] = useState(0.2);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);

  useEffect(() => {
    if (!config) return;
    setWelcomeMessage(config.welcome_message);
    setFallbackMessage(config.fallback_message);
    setConsentNotice(config.consent_notice);
    setQualifyingQuestionsText((config.qualifying_questions ?? []).join("\n"));
    setExchangesBeforeQualifying(config.exchanges_before_qualifying);
    setConfidenceThreshold(Number(config.confidence_threshold));
  }, [config]);

  const qualifyingQuestions = useMemo(
    () =>
      qualifyingQuestionsText
        .split("\n")
        .map((q) => q.trim())
        .filter(Boolean)
        .slice(0, 3),
    [qualifyingQuestionsText],
  );

  const isDirty = useMemo(() => {
    if (!config) return false;
    return (
      welcomeMessage !== config.welcome_message ||
      fallbackMessage !== config.fallback_message ||
      consentNotice !== config.consent_notice ||
      JSON.stringify(qualifyingQuestions) !== JSON.stringify(config.qualifying_questions ?? []) ||
      exchangesBeforeQualifying !== config.exchanges_before_qualifying ||
      confidenceThreshold !== Number(config.confidence_threshold)
    );
  }, [config, welcomeMessage, fallbackMessage, consentNotice, qualifyingQuestions, exchangesBeforeQualifying, confidenceThreshold]);

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    if (!tenantId || !projectId || !isDirty) return;
    setSaving(true);
    setSaveError(null);
    try {
      const res = await api.patch<{ config: ChatbotConfig }>(`/tenants/${tenantId}/projects/${projectId}/chatbot/config`, {
        welcomeMessage,
        fallbackMessage,
        consentNotice,
        qualifyingQuestions,
        exchangesBeforeQualifying,
        confidenceThreshold,
      });
      onSaved(res.config);
      setSavedAt(Date.now());
      toast.success("Chatbot settings saved.");
    } catch (err) {
      setSaveError(err instanceof ApiError ? err.message : "Could not save the chatbot's settings.");
    } finally {
      setSaving(false);
    }
  }

  if (loading || !config) {
    return (
      <div className="flex flex-col gap-4 pt-1">
        <SkeletonText lines={6} />
      </div>
    );
  }

  return (
    <form onSubmit={handleSave} className="flex flex-col gap-5 pt-1">
      <Card id="general-settings-section">
        <CardHeader>
          <CardTitle>General</CardTitle>
          <CardDescription>Whether the chatbot responds to visitors, and the first thing it says.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <div className="flex items-center justify-between gap-3 rounded-control border border-border bg-surface-muted px-3.5 py-3">
            <div>
              <p className="m-0 text-body-sm font-medium text-foreground">Chatbot enabled</p>
              <p className="m-0 text-caption text-muted-foreground">Controlled from the header above — reflected here for reference.</p>
            </div>
            <Switch checked={config.enabled} disabled aria-label="Chatbot enabled (use the header button to change)" />
          </div>
          <Field label="Welcome message" required help="The first message visitors see when they open the chat.">
            <Input id="welcome-message-field" value={welcomeMessage} onChange={(e) => setWelcomeMessage(e.target.value)} maxLength={1000} />
          </Field>
          <p className="m-0 text-caption text-subtle-foreground">
            A custom bot display name isn't supported yet — the assistant currently identifies only by your welcome
            message.
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Answer behavior</CardTitle>
          <CardDescription>
            Answers only come from your approved Knowledge Base entries, matched by keyword relevance — never a
            fabricated or AI-generated answer.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <Field label="Honest fallback message" required help="Shown when no approved knowledge entry matches confidently enough.">
            <Input value={fallbackMessage} onChange={(e) => setFallbackMessage(e.target.value)} maxLength={1000} />
          </Field>
          <Field
            label="Match sensitivity"
            help={`Minimum confidence (${Math.round(confidenceThreshold * 100)}%) required before the chatbot will use a knowledge entry instead of the fallback. Lower = answers more often but less precisely.`}
          >
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={confidenceThreshold}
              onChange={(e) => setConfidenceThreshold(Number(e.target.value))}
              className="h-2 w-full accent-primary"
            />
          </Field>
        </CardContent>
      </Card>

      <Card id="lead-qualification-section">
        <CardHeader>
          <CardTitle>Lead qualification</CardTitle>
          <CardDescription>
            How the chatbot asks for consent and qualifies a visitor before capturing their details as a lead.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <Field label="Consent notice" required help="Shown before any contact info is captured — visitors must reply yes/no.">
            <Textarea value={consentNotice} onChange={(e) => setConsentNotice(e.target.value)} rows={2} maxLength={1000} />
          </Field>
          <Field
            label="Qualifying questions"
            help="Up to 3, one per line. Asked in order after the visitor consents, before capturing their contact info."
          >
            <Textarea
              value={qualifyingQuestionsText}
              onChange={(e) => setQualifyingQuestionsText(e.target.value)}
              rows={3}
              placeholder={"e.g. What's your biggest challenge right now?"}
            />
          </Field>
          <p className="m-0 text-caption text-muted-foreground">
            {qualifyingQuestions.length} of 3 questions configured{qualifyingQuestionsText.split("\n").filter((l) => l.trim()).length > 3 ? " — extra lines beyond 3 are ignored" : ""}.
          </p>
          <Field label="Exchanges before qualifying" help="How many visitor messages before the bot offers to qualify them (or sooner, if they ask to talk to someone/get pricing).">
            <Input
              type="number"
              min={1}
              max={20}
              value={exchangesBeforeQualifying}
              onChange={(e) => setExchangesBeforeQualifying(Math.min(20, Math.max(1, Number(e.target.value) || 1)))}
              className="max-w-32"
            />
          </Field>
        </CardContent>
      </Card>

      <div className="flex flex-col gap-3 rounded-card border border-border bg-surface px-5 py-4 shadow-card sm:flex-row sm:items-center sm:justify-between">
        {saveError ? (
          <p role="alert" className="m-0 text-body-sm font-medium text-danger-fg">
            {saveError}
          </p>
        ) : savedAt && !isDirty ? (
          <p className="m-0 text-body-sm font-medium text-success-fg">Settings saved.</p>
        ) : (
          <p className="m-0 text-body-sm text-muted-foreground">{isDirty ? "You have unsaved changes." : "No changes to save."}</p>
        )}
        <Button type="submit" disabled={!isDirty || saving} loading={saving} className="w-full sm:w-auto">
          Save settings
        </Button>
      </div>
    </form>
  );
}
