import { useCallback, useEffect, useMemo, useState, type FormEvent, type KeyboardEvent } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import {
  Sparkles,
  Send,
  Bot,
  ListChecks,
  History,
  Database,
  BrainCircuit,
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  Loader2,
} from "lucide-react";
import { Layout } from "../components/Layout";
import { Button } from "../ui/Button";
import { Input, Textarea } from "../ui/Input";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "../ui/Card";
import { Badge, type BadgeTone } from "../ui/Badge";
import { EmptyState } from "../ui/EmptyState";
import { ErrorState } from "../ui/ErrorState";
import { Collapsible } from "../ui/Collapsible";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/Tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/Select";
import { api, ApiError } from "../api/client";
import type { Project } from "../api/types";

/**
 * GrowthAssistantPage: the unified "AI Growth Assistant" workspace — merges
 * what used to be two separate pages (Ask DevLauch / Marketing Intelligence
 * at .../marketing-intelligence, and the AI Agent Center at .../agents) into
 * one. Nothing here is a reimplementation: every tab calls the SAME real,
 * already-working backend endpoints those two pages called —
 *   - Ask tab: POST .../growth-assistant/ask (the new thin routing layer in
 *     apps/api/src/lib/growthAssistant.ts) + GET .../marketing-intelligence/qa-log.
 *   - Agents tab: GET/POST .../agents* (apps/api/src/routes/agentPlatform.ts),
 *     the real fixed registry of 14 agents — unchanged.
 *   - Recommended Actions tab: GET .../growth-advisor/recommendations (the
 *     deterministic Growth Advisor, unchanged) + GET
 *     .../marketing-intelligence/next-best-actions (unchanged).
 *   - Reports & History tab: GET .../marketing-intelligence/reports and
 *     .../marketing-intelligence/qa-log (unchanged) plus a link into the
 *     Agents tab for execution history (kept there to avoid firing 14
 *     parallel "runs" requests on every page load).
 *
 * The old routes (/marketing-intelligence, /agents) still work unchanged —
 * see App.tsx; this page is additive.
 */

const CATEGORY_ORDER = [
  "Market & Research",
  "Acquisition & Leads",
  "Marketing",
  "Sales & Customers",
  "Growth Strategy",
] as const;

const AGENT_CATEGORY: Record<string, (typeof CATEGORY_ORDER)[number]> = {
  market_research: "Market & Research",
  competitor_intelligence: "Market & Research",
  icp_research: "Market & Research",
  lead_research: "Acquisition & Leads",
  lead_qualification: "Acquisition & Leads",
  seo_research: "Marketing",
  content_strategy: "Marketing",
  landing_page_optimization: "Marketing",
  email_campaign: "Marketing",
  social_media_strategy: "Marketing",
  sales_intelligence: "Sales & Customers",
  meeting_preparation: "Sales & Customers",
  customer_success: "Sales & Customers",
  growth_advisor_llm: "Growth Strategy",
};

// Real input shape per agent, read directly from each agent's inputSchema in
// apps/api/src/lib/agentPlatform/agents/*.ts — never guessed. `contextField`
// agents get a real searchable selector below (populated from a real list
// endpoint); the rest get one clearly-labeled UUID field (never a raw JSON
// textarea, which stays tucked in "Advanced" for every agent).
type ContextSource = "leads" | "competitors" | "icpProfiles" | "growthAnalyses";

const AGENT_CONTEXT_FIELD: Record<string, { field: string; required: boolean; source?: ContextSource; label: string }> = {
  lead_research: { field: "leadId", required: true, source: "leads", label: "Lead" },
  lead_qualification: { field: "leadId", required: true, source: "leads", label: "Lead" },
  competitor_intelligence: { field: "competitorId", required: true, source: "competitors", label: "Competitor" },
  icp_research: { field: "icpProfileId", required: false, source: "icpProfiles", label: "ICP profile (optional — uses all when left blank)" },
  market_research: { field: "growthAnalysisId", required: true, source: "growthAnalyses", label: "Growth analysis" },
  seo_research: { field: "auditId", required: false, label: "SEO audit ID (optional — UUID, leave blank to use the latest)" },
  landing_page_optimization: { field: "landingPageId", required: true, label: "Landing page ID (UUID)" },
  email_campaign: { field: "campaignId", required: true, label: "Campaign ID (UUID)" },
  sales_intelligence: { field: "dealId", required: true, label: "Deal ID (UUID)" },
  meeting_preparation: { field: "meetingId", required: true, label: "Meeting ID (UUID)" },
  // content_strategy, social_media_strategy, customer_success, growth_advisor_llm: no input required ({}).
};

interface AgentSummary {
  key: string;
  label: string;
  description: string | null;
  requiresApproval: boolean;
}

interface AgentRunResult {
  status: "ok" | "not_configured" | "budget_exceeded" | "error";
  output: Record<string, unknown> | null;
  evidence?: string[];
  tokensUsed: number;
  error?: string;
}

interface AgentRunRow {
  id: string;
  agentKey: string;
  status: string;
  tokensUsed: number;
  createdAt: string;
}

interface QaLogEntry {
  id: string;
  question: string;
  matched_intent: string | null;
  answer_summary: string;
  created_at: string;
}

interface MarketingReport {
  id: string;
  period_type: "weekly" | "monthly";
  period_start: string;
  period_end: string;
  summary_data: Record<string, unknown>;
  generated_at: string;
}

interface GrowthAssistantAnswer {
  provenanceType: "deterministic" | "llm_agent" | "unavailable";
  matchedIntent: string | null;
  agentKey: string | null;
  answer: string;
  evidence: string[] | null;
  tokensUsed: number | null;
  suggestedQuestions: string[];
}

interface SimpleRecord {
  id: string;
  name?: string | null;
  label?: string | null;
}

const PROVENANCE_LABEL: Record<GrowthAssistantAnswer["provenanceType"], string> = {
  deterministic: "Database-backed answer",
  llm_agent: "AI agent analysis (Growth Advisor LLM)",
  unavailable: "No provider configured",
};
const PROVENANCE_TONE: Record<GrowthAssistantAnswer["provenanceType"], BadgeTone> = {
  deterministic: "success",
  llm_agent: "brand",
  unavailable: "warning",
};
const PROVENANCE_ICON: Record<GrowthAssistantAnswer["provenanceType"], typeof Database> = {
  deterministic: Database,
  llm_agent: BrainCircuit,
  unavailable: AlertCircle,
};

function formatDate(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function GrowthAssistantPage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const P = `/tenants/${tenantId}/projects/${projectId}`;

  const [project, setProject] = useState<Project | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const activeTab = searchParams.get("tab") ?? "ask";

  useEffect(() => {
    if (!tenantId || !projectId) return;
    api
      .get<{ project: Project }>(P)
      .then((res) => setProject(res.project))
      .catch((err) => setLoadError(err instanceof ApiError ? err.message : "Could not load this project."));
  }, [tenantId, projectId, P]);

  return (
    <Layout
      crumbs={[
        { label: "Organizations", to: "/" },
        { label: "Organization", to: `/tenants/${tenantId}` },
        { label: project?.name ?? "...", to: P },
        { label: "AI Growth Assistant" },
      ]}
      projectName={project?.name}
    >
      <div data-ui className="flex flex-col gap-4 font-sans">
        {loadError ? <ErrorState message={loadError} compact /> : null}

        <Card>
          <CardContent className="flex flex-col gap-1.5 p-5">
            <h1 className="m-0 flex items-center gap-2 font-heading text-title-lg font-semibold text-foreground">
              <Sparkles className="size-5 text-primary" aria-hidden="true" />
              AI Growth Assistant
            </h1>
            <p className="m-0 text-body text-muted-foreground">
              Ask questions about your real marketing/leads/sales/website data, run specialized research agents,
              review recommended actions, and revisit past reports and runs — all in one place. Every answer here
              says plainly whether it came from a real database query or from an AI agent, and never fabricates a
              number.
            </p>
          </CardContent>
        </Card>

        <Tabs value={activeTab} onValueChange={(v) => setSearchParams((p) => { p.set("tab", v); return p; }, { replace: true })}>
          <TabsList>
            <TabsTrigger value="ask"><Send className="size-4" aria-hidden="true" />Ask</TabsTrigger>
            <TabsTrigger value="agents"><Bot className="size-4" aria-hidden="true" />Specialized AI Agents</TabsTrigger>
            <TabsTrigger value="actions"><ListChecks className="size-4" aria-hidden="true" />Recommended Actions</TabsTrigger>
            <TabsTrigger value="history"><History className="size-4" aria-hidden="true" />Reports & History</TabsTrigger>
          </TabsList>

          <TabsContent value="ask">
            <AskTab P={P} />
          </TabsContent>
          <TabsContent value="agents">
            <AgentsTab P={P} />
          </TabsContent>
          <TabsContent value="actions">
            <ActionsTab P={P} />
          </TabsContent>
          <TabsContent value="history">
            <HistoryTab P={P} onJumpToAgents={() => setSearchParams((p) => { p.set("tab", "agents"); return p; }, { replace: true })} />
          </TabsContent>
        </Tabs>
      </div>
    </Layout>
  );
}

// ---------------------------------------------------------------------------
// A. Ask tab
// ---------------------------------------------------------------------------

function AskTab({ P }: { P: string }) {
  const [question, setQuestion] = useState("");
  const [asking, setAsking] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);
  const [lastAnswer, setLastAnswer] = useState<GrowthAssistantAnswer | null>(null);
  const [qaLog, setQaLog] = useState<QaLogEntry[] | null>(null);
  const [logError, setLogError] = useState<string | null>(null);

  const loadLog = useCallback(async () => {
    try {
      const res = await api.get<{ qaLog: QaLogEntry[] }>(`${P}/marketing-intelligence/qa-log`);
      setQaLog(res.qaLog);
    } catch (err) {
      setLogError(err instanceof ApiError ? err.message : "Could not load question history.");
    }
  }, [P]);

  useEffect(() => {
    loadLog();
  }, [loadLog]);

  const ask = useCallback(
    async (q: string) => {
      if (!q.trim()) return;
      setAsking(true);
      setAskError(null);
      try {
        const res = await api.post<GrowthAssistantAnswer>(`${P}/growth-assistant/ask`, { question: q.trim() });
        setLastAnswer(res);
        setQuestion("");
        await loadLog();
      } catch (err) {
        setAskError(err instanceof ApiError ? err.message : "Could not ask that question.");
      } finally {
        setAsking(false);
      }
    },
    [P, loadLog],
  );

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    ask(question);
  }
  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      ask(question);
    }
  }

  const ProvIcon = lastAnswer ? PROVENANCE_ICON[lastAnswer.provenanceType] : null;

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardContent className="flex flex-col gap-3 p-5">
          <form onSubmit={handleSubmit} className="flex flex-col gap-2">
            <Textarea
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder="Ask about leads, conversion, marketing performance... e.g. how many leads do we have?"
              rows={2}
            />
            <div className="flex items-center justify-between gap-2">
              <span className="text-caption text-subtle-foreground">Enter to submit, Shift+Enter for a new line.</span>
              <Button type="submit" loading={asking} disabled={asking || !question.trim()}>
                <Send className="size-4" aria-hidden="true" />
                Ask
              </Button>
            </div>
          </form>
          {askError ? <ErrorState message={askError} compact /> : null}

          {lastAnswer ? (
            <div className="flex flex-col gap-2 rounded-control border border-border bg-surface-sunken p-3.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge tone={PROVENANCE_TONE[lastAnswer.provenanceType]}>
                  {ProvIcon ? <ProvIcon className="mr-1 size-3 inline" aria-hidden="true" /> : null}
                  {PROVENANCE_LABEL[lastAnswer.provenanceType]}
                </Badge>
                {lastAnswer.matchedIntent ? <Badge tone="outline">{lastAnswer.matchedIntent}</Badge> : null}
              </div>
              <p className="m-0 text-body text-foreground">{lastAnswer.answer}</p>
              {lastAnswer.evidence && lastAnswer.evidence.length > 0 ? (
                <Collapsible title="Evidence" description="What this answer is grounded in">
                  <ul className="m-0 list-disc pl-5 text-caption text-muted-foreground">
                    {lastAnswer.evidence.map((e, i) => (
                      <li key={i}>{e}</li>
                    ))}
                  </ul>
                </Collapsible>
              ) : null}
              {lastAnswer.tokensUsed !== null ? (
                <span className="text-caption text-subtle-foreground">Tokens used: {lastAnswer.tokensUsed}</span>
              ) : null}
            </div>
          ) : null}

          <div className="flex flex-wrap gap-1.5">
            {(lastAnswer?.suggestedQuestions ?? [
              "how many leads do we have",
              "why did leads drop",
              "what's our top lead source",
              "what's our conversion rate",
              "what should I do next",
            ]).map((q) => (
              <button
                key={q}
                type="button"
                onClick={() => ask(q)}
                className="rounded-full border border-border bg-surface px-3 py-1 text-caption text-muted-foreground hover:bg-surface-muted"
              >
                {q}
              </button>
            ))}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Question history</CardTitle>
          <CardDescription>Every question asked, matched or not — a real audit trail (marketing_qa_log).</CardDescription>
        </CardHeader>
        <CardContent>
          {logError ? (
            <ErrorState message={logError} compact />
          ) : qaLog === null ? (
            <p className="text-body-sm text-muted-foreground">Loading...</p>
          ) : qaLog.length === 0 ? (
            <EmptyState title="No questions asked yet" description="Ask something above — it will show up here." />
          ) : (
            <ul className="m-0 flex list-none flex-col gap-2 p-0">
              {qaLog.map((entry) => (
                <li key={entry.id} className="flex flex-col gap-1 rounded-control border border-border bg-surface-sunken p-3">
                  <div className="flex items-center justify-between gap-2">
                    <strong className="text-body-sm font-medium text-foreground">{entry.question}</strong>
                    <Badge tone={entry.matched_intent ? "success" : "warning"}>{entry.matched_intent ?? "unmatched"}</Badge>
                  </div>
                  <span className="text-caption text-muted-foreground">{entry.answer_summary}</span>
                  <span className="text-caption text-subtle-foreground">{formatDate(entry.created_at)}</span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

// ---------------------------------------------------------------------------
// C. Specialized AI Agents tab
// ---------------------------------------------------------------------------

function useRecordOptions(P: string, source: ContextSource | undefined) {
  const [options, setOptions] = useState<SimpleRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!source) return;
    let cancelled = false;
    const endpoints: Record<ContextSource, string> = {
      leads: `${P}/leads`,
      competitors: `${P}/competitors`,
      icpProfiles: `${P}/icp-profiles`,
      growthAnalyses: `${P}/growth-analyses`,
    };
    const fields: Record<ContextSource, string> = {
      leads: "leads",
      competitors: "competitors",
      icpProfiles: "icpProfiles",
      growthAnalyses: "analyses",
    };
    api
      .get<Record<string, unknown[]>>(endpoints[source])
      .then((res) => {
        if (cancelled) return;
        const rows = (res[fields[source]] ?? []) as Array<Record<string, unknown>>;
        setOptions(
          rows.map((r) => ({
            id: String(r.id),
            name: (r.name as string) ?? (r.segment as string) ?? (r.company as string) ?? null,
            label: (r.period_start as string) ? `Analysis ${String(r.period_start ?? r.created_at ?? "").slice(0, 10)}` : null,
          })),
        );
      })
      .catch((err) => !cancelled && setError(err instanceof ApiError ? err.message : "Could not load options."));
    return () => {
      cancelled = true;
    };
  }, [P, source]);

  return { options, error };
}

function AgentsTab({ P }: { P: string }) {
  const [agents, setAgents] = useState<AgentSummary[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);

  useEffect(() => {
    api
      .get<{ agents: AgentSummary[] }>(`${P}/agents`)
      .then((res) => setAgents(res.agents))
      .catch((err) => setLoadError(err instanceof ApiError ? err.message : "Could not load agents."));
  }, [P]);

  const byCategory = useMemo(() => {
    const map = new Map<string, AgentSummary[]>();
    for (const a of agents ?? []) {
      const cat = AGENT_CATEGORY[a.key] ?? "Growth Strategy";
      if (!map.has(cat)) map.set(cat, []);
      map.get(cat)!.push(a);
    }
    return map;
  }, [agents]);

  if (loadError) return <ErrorState message={loadError} compact />;
  if (agents === null) return <p className="text-body-sm text-muted-foreground">Loading agents...</p>;
  if (agents.length === 0) return <EmptyState title="No agents available" />;

  return (
    <div className="flex flex-col gap-5">
      {CATEGORY_ORDER.filter((c) => byCategory.has(c)).map((category) => (
        <div key={category} className="flex flex-col gap-2.5">
          <h2 className="m-0 text-body font-semibold text-foreground">{category}</h2>
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            {byCategory.get(category)!.map((agent) => (
              <AgentCard
                key={agent.key}
                P={P}
                agent={agent}
                expanded={expandedKey === agent.key}
                onToggle={() => setExpandedKey(expandedKey === agent.key ? null : agent.key)}
              />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function AgentCard({ P, agent, expanded, onToggle }: { P: string; agent: AgentSummary; expanded: boolean; onToggle: () => void }) {
  const contextSpec = AGENT_CONTEXT_FIELD[agent.key];
  const { options } = useRecordOptions(P, contextSpec?.source);

  const [contextValue, setContextValue] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [advancedJson, setAdvancedJson] = useState("{}");
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [result, setResult] = useState<AgentRunResult | null>(null);
  const [runs, setRuns] = useState<AgentRunRow[] | null>(null);

  useEffect(() => {
    if (!expanded) return;
    api
      .get<{ runs: AgentRunRow[] }>(`${P}/agents/${agent.key}/runs`)
      .then((res) => setRuns(res.runs))
      .catch(() => setRuns(null));
  }, [P, agent.key, expanded]);

  const canRun = !contextSpec || !contextSpec.required || contextValue.trim().length > 0;

  async function run() {
    setRunning(true);
    setRunError(null);
    setResult(null);
    try {
      let body: Record<string, unknown> = {};
      if (advancedOpen) {
        try {
          body = JSON.parse(advancedJson || "{}");
        } catch {
          setRunError("Advanced input must be valid JSON.");
          setRunning(false);
          return;
        }
      } else if (contextSpec && contextValue.trim()) {
        body = { [contextSpec.field]: contextValue.trim() };
      }
      const res = await api.post<{ run: AgentRunResult }>(`${P}/agents/${agent.key}/run`, body);
      setResult(res.run);
      const runsRes = await api.get<{ runs: AgentRunRow[] }>(`${P}/agents/${agent.key}/runs`);
      setRuns(runsRes.runs);
    } catch (err) {
      setRunError(err instanceof ApiError ? err.message : "Could not run this agent.");
    } finally {
      setRunning(false);
    }
  }

  const lastRun = runs && runs.length > 0 ? runs[0] : null;

  return (
    <Card>
      <CardContent className="flex flex-col gap-2.5 p-4">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <strong className="text-body font-semibold text-foreground">{agent.label}</strong>
            {agent.requiresApproval ? <Badge tone="warning" className="ml-1.5">Requires approval</Badge> : null}
          </div>
          <Button size="sm" variant="ghost" onClick={onToggle}>
            {expanded ? "Hide" : "Run"}
          </Button>
        </div>
        <p className="m-0 text-body-sm text-muted-foreground">{agent.description ?? "No description available."}</p>
        {lastRun ? (
          <span className="text-caption text-subtle-foreground">
            Last run: {formatDate(lastRun.createdAt)} · {lastRun.status}
          </span>
        ) : (
          <span className="text-caption text-subtle-foreground">Never run yet.</span>
        )}

        {expanded ? (
          <div className="flex flex-col gap-2.5 border-t border-border pt-3">
            {contextSpec ? (
              <div className="flex flex-col gap-1">
                <label className="text-caption font-medium text-foreground">{contextSpec.label}</label>
                {contextSpec.source && options ? (
                  <Select value={contextValue} onValueChange={setContextValue}>
                    <SelectTrigger>
                      <SelectValue placeholder={`Select a ${contextSpec.label.toLowerCase()}...`} />
                    </SelectTrigger>
                    <SelectContent>
                      {options.length === 0 ? (
                        <div className="px-2.5 py-1.5 text-caption text-subtle-foreground">No records found yet.</div>
                      ) : (
                        options.map((o) => (
                          <SelectItem key={o.id} value={o.id}>
                            {o.name ?? o.label ?? o.id}
                          </SelectItem>
                        ))
                      )}
                    </SelectContent>
                  </Select>
                ) : (
                  <Input value={contextValue} onChange={(e) => setContextValue(e.target.value)} placeholder="UUID" />
                )}
              </div>
            ) : (
              <p className="m-0 text-caption text-subtle-foreground">
                This agent uses this project's existing data directly — no input needed.
              </p>
            )}

            <Collapsible title="Advanced: raw JSON input" description="Only needed to override the field above">
              <Textarea
                value={advancedJson}
                onChange={(e) => {
                  setAdvancedJson(e.target.value);
                  setAdvancedOpen(true);
                }}
                rows={2}
                spellCheck={false}
              />
            </Collapsible>

            <Button onClick={run} loading={running} disabled={running || !canRun} className="self-start">
              <Sparkles className="size-4" aria-hidden="true" />
              Run analysis
            </Button>
            {runError ? <ErrorState message={runError} compact /> : null}

            {running ? (
              <div className="flex items-center gap-2 text-caption text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                Running against this project's real data...
              </div>
            ) : null}

            {result ? <AgentResultView result={result} /> : null}

            {runs && runs.length > 0 ? (
              <Collapsible title="Execution history" description={`${runs.length} run(s)`}>
                <ul className="m-0 flex list-none flex-col gap-1 p-0">
                  {runs.map((r) => (
                    <li key={r.id} className="flex items-center justify-between gap-2 text-caption text-muted-foreground">
                      <span>{formatDate(r.createdAt)}</span>
                      <Badge tone={r.status === "ok" ? "success" : r.status === "error" ? "danger" : "warning"}>{r.status}</Badge>
                      <span>{r.tokensUsed} tokens</span>
                    </li>
                  ))}
                </ul>
              </Collapsible>
            ) : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

function AgentResultView({ result }: { result: AgentRunResult }) {
  if (result.status === "not_configured") {
    return (
      <div className="rounded-control border border-warning/30 bg-warning-bg px-3 py-2 text-caption text-warning-fg">
        No LLM provider is configured in this environment, so this agent can't run yet. Honest report — nothing was
        fabricated.
      </div>
    );
  }
  if (result.status === "budget_exceeded") {
    return (
      <div className="rounded-control border border-warning/30 bg-warning-bg px-3 py-2 text-caption text-warning-fg">
        This project's monthly LLM token budget is already used up this month.
      </div>
    );
  }
  if (result.status === "error") {
    return (
      <div className="rounded-control border border-danger/30 bg-danger-bg px-3 py-2 text-caption text-danger-fg">
        {result.error ?? "The agent run failed."}
      </div>
    );
  }

  const output = result.output ?? {};
  return (
    <div className="flex flex-col gap-2 rounded-control border border-success/30 bg-success-bg p-3">
      <div className="flex items-center gap-1.5 text-caption font-medium text-success-fg">
        <CheckCircle2 className="size-3.5" aria-hidden="true" />
        Completed · {result.tokensUsed} tokens used
      </div>
      {Object.entries(output).map(([key, value]) => (
        <div key={key} className="flex flex-col gap-0.5">
          <span className="text-caption font-medium text-foreground">{key}</span>
          {Array.isArray(value) ? (
            <ul className="m-0 list-disc pl-5 text-caption text-muted-foreground">
              {value.map((v, i) => (
                <li key={i}>{typeof v === "string" ? v : JSON.stringify(v)}</li>
              ))}
            </ul>
          ) : (
            <p className="m-0 text-caption text-muted-foreground">{String(value)}</p>
          )}
        </div>
      ))}
      {result.evidence && result.evidence.length > 0 ? (
        <Collapsible title="Grounding evidence">
          <ul className="m-0 list-disc pl-5 text-caption text-muted-foreground">
            {result.evidence.map((e, i) => (
              <li key={i}>{e}</li>
            ))}
          </ul>
        </Collapsible>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// D. Recommended Actions tab
// ---------------------------------------------------------------------------

interface GrowthAdvisorRecommendationLite {
  id: string;
  title: string;
  description: string;
  severity: "low" | "medium" | "high";
  status: string;
}

function ActionsTab({ P }: { P: string }) {
  const [recs, setRecs] = useState<GrowthAdvisorRecommendationLite[] | null>(null);
  const [nextActions, setNextActions] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    Promise.all([
      api.get<{ recommendations: GrowthAdvisorRecommendationLite[] }>(`${P}/growth-advisor/recommendations?status=new`),
      api.get<{ actions: string[] }>(`${P}/marketing-intelligence/next-best-actions`),
    ])
      .then(([r, a]) => {
        setRecs(r.recommendations);
        setNextActions(a.actions);
      })
      .catch((err) => setError(err instanceof ApiError ? err.message : "Could not load recommended actions."));
  }, [P]);

  if (error) return <ErrorState message={error} compact />;

  const SEVERITY_TONE: Record<string, BadgeTone> = { high: "danger", medium: "warning", low: "neutral" };

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <CardTitle>Growth Advisor recommendations</CardTitle>
          <CardDescription>
            Deterministic, rule-based recommendations from your real project data.{" "}
            <a href={`${P}/growth-advisor`} className="inline-flex items-center gap-1 text-primary-text underline">
              Open full Growth Advisor <ExternalLink className="size-3" aria-hidden="true" />
            </a>
          </CardDescription>
        </CardHeader>
        <CardContent>
          {recs === null ? (
            <p className="text-body-sm text-muted-foreground">Loading...</p>
          ) : recs.length === 0 ? (
            <EmptyState title="Nothing new right now" description="Run the Growth Advisor from its own page to re-evaluate, or check back later." />
          ) : (
            <div className="flex flex-col gap-2.5">
              {recs.map((r) => (
                <article key={r.id} className="rounded-control border border-border bg-surface-sunken p-3.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <strong className="text-body-sm font-semibold text-foreground">{r.title}</strong>
                    <Badge tone={SEVERITY_TONE[r.severity]}>{r.severity}</Badge>
                  </div>
                  <p className="m-0 mt-1 text-caption text-muted-foreground">{r.description}</p>
                  <a href={`${P}/growth-advisor`} className="mt-1.5 inline-flex items-center gap-1 text-caption text-primary-text underline">
                    Review and act <ExternalLink className="size-3" aria-hidden="true" />
                  </a>
                </article>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Next best actions</CardTitle>
          <CardDescription>From recommendNextActions — real conditions checked against your leads, sequences, and scoring rules.</CardDescription>
        </CardHeader>
        <CardContent>
          {nextActions === null ? (
            <p className="text-body-sm text-muted-foreground">Loading...</p>
          ) : nextActions.length === 0 ? (
            <EmptyState title="Nothing flagged right now" description="Recommendations appear here as soon as a real condition is actually true." />
          ) : (
            <ul className="m-0 flex list-none flex-col gap-2 p-0">
              {nextActions.map((a, i) => (
                <li key={i} className="flex items-center justify-between gap-2 rounded-control border border-border bg-surface-sunken px-3 py-2 text-body-sm text-foreground">
                  <span>{a}</span>
                  <a href={`${P}/leads`} className="shrink-0 text-caption text-primary-text underline">
                    Open Leads
                  </a>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

// ---------------------------------------------------------------------------
// E. Reports & History tab
// ---------------------------------------------------------------------------

function HistoryTab({ P, onJumpToAgents }: { P: string; onJumpToAgents: () => void }) {
  const [reports, setReports] = useState<MarketingReport[] | null>(null);
  const [generating, setGenerating] = useState<"weekly" | "monthly" | null>(null);
  const [reportError, setReportError] = useState<string | null>(null);
  const [expandedReportId, setExpandedReportId] = useState<string | null>(null);

  const loadReports = useCallback(async () => {
    try {
      const res = await api.get<{ reports: MarketingReport[] }>(`${P}/marketing-intelligence/reports`);
      setReports(res.reports);
    } catch (err) {
      setReportError(err instanceof ApiError ? err.message : "Could not load reports.");
    }
  }, [P]);

  useEffect(() => {
    loadReports();
  }, [loadReports]);

  async function generate(periodType: "weekly" | "monthly") {
    setGenerating(periodType);
    setReportError(null);
    try {
      const now = new Date();
      const start =
        periodType === "weekly"
          ? new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000)
          : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      const res = await api.post<{ report: MarketingReport }>(`${P}/marketing-intelligence/reports`, {
        periodType,
        periodStart: start.toISOString().slice(0, 10),
      });
      setExpandedReportId(res.report.id);
      await loadReports();
    } catch (err) {
      setReportError(err instanceof ApiError ? err.message : "Could not generate that report.");
    } finally {
      setGenerating(null);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <CardTitle>Weekly & monthly reports</CardTitle>
          <CardDescription>Generated from your real leads/campaigns/conversion data — see apps/api/src/lib/reportGenerator.ts.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <div className="flex gap-2">
            <Button size="sm" loading={generating === "weekly"} disabled={generating !== null} onClick={() => generate("weekly")}>
              Generate weekly report
            </Button>
            <Button size="sm" variant="secondary" loading={generating === "monthly"} disabled={generating !== null} onClick={() => generate("monthly")}>
              Generate monthly report
            </Button>
          </div>
          {reportError ? <ErrorState message={reportError} compact /> : null}
          {reports === null ? (
            <p className="text-body-sm text-muted-foreground">Loading...</p>
          ) : reports.length === 0 ? (
            <EmptyState title="No reports generated yet" description="Generate a weekly or monthly report above." />
          ) : (
            <ul className="m-0 flex list-none flex-col gap-2 p-0">
              {reports.map((report) => (
                <li key={report.id} className="flex flex-col gap-1 rounded-control border border-border bg-surface-sunken p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-body-sm font-medium text-foreground">
                      {report.period_type} report: {report.period_start} - {report.period_end}
                    </span>
                    <Button size="sm" variant="ghost" onClick={() => setExpandedReportId(expandedReportId === report.id ? null : report.id)}>
                      {expandedReportId === report.id ? "Hide" : "View"}
                    </Button>
                  </div>
                  <span className="text-caption text-subtle-foreground">Generated {formatDate(report.generated_at)}</span>
                  {expandedReportId === report.id ? (
                    <pre className="m-0 overflow-auto rounded-control bg-surface p-2.5 text-caption">{JSON.stringify(report.summary_data, null, 2)}</pre>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardContent className="flex items-center justify-between gap-2 p-4">
          <p className="m-0 text-body-sm text-muted-foreground">
            Agent execution history is shown per-agent in the Specialized AI Agents tab (each card's "Execution
            history" section) — reusing the real agent_runs records rather than duplicating them into a new store.
          </p>
          <Button size="sm" variant="secondary" onClick={onJumpToAgents}>
            Open AI Agents
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}

export default GrowthAssistantPage;
