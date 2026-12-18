// Stage 4 — Customer Profile & ICP Intelligence workspace. Talks directly to
// the real icp_profiles lifecycle (apps/api/src/routes/icpProfiles.ts):
// create, edit (PATCH — which reverts an 'approved' profile back to 'draft',
// surfaced here explicitly, not just in a tooltip), approve, archive. Cross-
// references apps/api/src/routes/discoveryAutomation.ts's settings so a
// profile card can honestly say "used by weekly discovery automation" when
// it really is the configured icp_profile_id of an *enabled* settings row.
//
// AI-Powered ICP Generator (Stage 4 sprint): this page now has its OWN
// native "Generate with AI" action (POST .../icp-profiles/generate, see
// apps/api/src/lib/icpGenerator.ts) grounded in the project's real saved
// business profile — a real LLM call via the existing getLlmProvider()
// abstraction, distinct from Market Intelligence's deterministic keyword-
// dictionary ICP suggestion (growth analysis -> "recommended_icp", no LLM
// involved there at all — see apps/api/src/lib/growthAnalyzer.ts's own
// honesty-contract comment). Both paths remain available and both land in
// the SAME icp_profiles table as ordinary 'draft' rows — this page never
// auto-approves anything it (or Market Intelligence) generates.
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { useParams } from "react-router-dom";
import { Link } from "react-router-dom";
import { Sparkles, CircleCheck, CircleAlert, TriangleAlert, Wand2 } from "lucide-react";
import { PageHeader, moduleCrumbs, revealSection } from "../components/page/PageHeader";
import { WorkspaceTabs } from "../components/page/WorkspaceTabs";
import { acquisitionTabs } from "./acquisition/acquisitionTabs";
import { Layout } from "../components/Layout";
import { EmptyState } from "../components/EmptyState";
import { ErrorBanner } from "../components/ErrorBanner";
import { Badge, icpStatusTone } from "../components/Badge";
import { api, ApiError } from "../api/client";
import type {
  DiscoveryAutomationSettings,
  IcpCheckOverlapResponse,
  IcpDiscoveryPerformance,
  IcpGapAnalysisResponse,
  IcpGenerationResponse,
  IcpOverlapResult,
  IcpProfile,
  IcpProfileStatus,
  IcpRecommendation,
  IcpRefinementResponse,
  IcpRegenerationResponse,
  Project,
} from "../api/types";

const RECOMMENDATION_LABEL: Record<IcpRecommendation["type"], string> = {
  improve_existing: "Improve existing ICP",
  create_new: "Create a new ICP",
  merge_or_archive: "Merge or archive overlap",
};
const RECOMMENDATION_TONE: Record<IcpRecommendation["type"], "info" | "warn" | "danger"> = {
  improve_existing: "warn",
  create_new: "info",
  merge_or_archive: "danger",
};

interface IcpFormState {
  name: string;
  segment: string;
  description: string;
  industry: string;
  geography: string;
  companySize: string;
  businessModel: string;
  productsServices: string;
  painPoints: string; // one per line
  decisionMakerTitles: string; // one per line
  buyingSignals: string; // one per line
  exclusions: string; // one per line
}

const EMPTY_FORM: IcpFormState = {
  name: "",
  segment: "",
  description: "",
  industry: "",
  geography: "",
  companySize: "",
  businessModel: "",
  productsServices: "",
  painPoints: "",
  decisionMakerTitles: "",
  buyingSignals: "",
  exclusions: "",
};

function linesToArray(value: string): string[] {
  return value
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

function arrayToLines(value: string[] | undefined | null): string {
  return (value ?? []).join("\n");
}

function formFromProfile(profile: IcpProfile): IcpFormState {
  const f = profile.firmographics ?? {};
  return {
    name: profile.name,
    segment: profile.segment ?? "",
    description: profile.description ?? "",
    industry: typeof f.industry === "string" ? f.industry : "",
    geography: typeof f.geography === "string" ? f.geography : "",
    companySize: typeof f.companySize === "string" ? f.companySize : "",
    businessModel: typeof f.businessModel === "string" ? f.businessModel : "",
    productsServices: typeof f.productsServices === "string" ? f.productsServices : "",
    painPoints: arrayToLines(profile.pain_points),
    decisionMakerTitles: arrayToLines(profile.decision_maker_titles),
    buyingSignals: arrayToLines(profile.buying_signals),
    exclusions: arrayToLines(profile.exclusions),
  };
}

function buildRequestBody(form: IcpFormState) {
  return {
    name: form.name.trim(),
    segment: form.segment.trim() || undefined,
    description: form.description.trim() || undefined,
    painPoints: linesToArray(form.painPoints),
    firmographics: {
      industry: form.industry.trim(),
      geography: form.geography.trim(),
      companySize: form.companySize.trim(),
      businessModel: form.businessModel.trim(),
      productsServices: form.productsServices.trim(),
    },
    decisionMakerTitles: linesToArray(form.decisionMakerTitles),
    buyingSignals: linesToArray(form.buyingSignals),
    exclusions: linesToArray(form.exclusions),
  };
}

export function IcpWorkspacePage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();

  const [project, setProject] = useState<Project | null>(null);
  const [profiles, setProfiles] = useState<IcpProfile[] | null>(null);
  const [automation, setAutomation] = useState<DiscoveryAutomationSettings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<IcpFormState>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const [actionError, setActionError] = useState<string | null>(null);
  const [actionBusyId, setActionBusyId] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const [generateQuantity, setGenerateQuantity] = useState(3);
  const [generating, setGenerating] = useState(false);
  const [generateMessage, setGenerateMessage] = useState<string | null>(null);
  const [generateTone, setGenerateTone] = useState<"success" | "warn" | "danger">("success");
  const [regeneratingId, setRegeneratingId] = useState<string | null>(null);
  const [generateOverlapWarnings, setGenerateOverlapWarnings] = useState<Record<string, IcpOverlapResult[]>>({});

  // ICP Strategy & Management redesign: duplicate/overlap pre-flight check
  // (spec section 4 — "before generating a new ICP, compare it with every
  // existing ICP... warn users"). A pending save is held here until the
  // user either confirms past the warning or cancels — check-overlap never
  // silently blocks creation itself.
  const [overlapCheck, setOverlapCheck] = useState<IcpCheckOverlapResponse | null>(null);
  const [checkingOverlap, setCheckingOverlap] = useState(false);

  // AI ICP Strategy and Gap Analysis (spec section 2).
  const [gapAnalysis, setGapAnalysis] = useState<IcpGapAnalysisResponse | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [analyzeError, setAnalyzeError] = useState<string | null>(null);

  // ICP performance (spec section 6) — real linked data only, "Not tracked"
  // shown for anything without a real attribution path.
  const [discoveryPerformance, setDiscoveryPerformance] = useState<IcpDiscoveryPerformance[] | null>(null);

  const load = useCallback(async () => {
    if (!tenantId || !projectId) return;
    try {
      const [projectRes, profilesRes, automationRes, refinementRes] = await Promise.all([
        api.get<{ project: Project }>(`/tenants/${tenantId}/projects/${projectId}`),
        api.get<{ icpProfiles: IcpProfile[] }>(`/tenants/${tenantId}/projects/${projectId}/icp-profiles`),
        api
          .get<{ settings: DiscoveryAutomationSettings }>(`/tenants/${tenantId}/projects/${projectId}/discovery-automation`)
          .catch(() => null),
        api.get<IcpRefinementResponse>(`/tenants/${tenantId}/projects/${projectId}/icp-refinement`).catch(() => null),
      ]);
      setProject(projectRes.project);
      setProfiles(profilesRes.icpProfiles);
      setAutomation(automationRes?.settings ?? null);
      setDiscoveryPerformance(refinementRes?.discoveryPerformance ?? null);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load ICP profiles for this project.");
    }
  }, [tenantId, projectId]);

  useEffect(() => {
    load();
  }, [load]);

  const editingProfile = useMemo(
    () => (editingId ? (profiles ?? []).find((p) => p.id === editingId) ?? null : null),
    [editingId, profiles],
  );

  function openCreateForm() {
    setEditingId(null);
    setForm(EMPTY_FORM);
    setSaveError(null);
    setOverlapCheck(null);
    setFormOpen(true);
    revealSection("icp-form");
  }

  function openEditForm(profile: IcpProfile) {
    setEditingId(profile.id);
    setForm(formFromProfile(profile));
    setSaveError(null);
    setOverlapCheck(null);
    setFormOpen(true);
    revealSection("icp-form");
  }

  async function performSave() {
    if (!tenantId || !projectId) return;
    setSaving(true);
    setSaveError(null);
    try {
      const body = buildRequestBody(form);
      if (editingId) {
        await api.patch(`/tenants/${tenantId}/projects/${projectId}/icp-profiles/${editingId}`, body);
      } else {
        await api.post(`/tenants/${tenantId}/projects/${projectId}/icp-profiles`, body);
      }
      setFormOpen(false);
      setEditingId(null);
      setForm(EMPTY_FORM);
      setOverlapCheck(null);
      await load();
    } catch (err) {
      setSaveError(err instanceof ApiError ? err.message : "Could not save this ICP profile.");
    } finally {
      setSaving(false);
    }
  }

  /**
   * Spec section 4: "before generating a new ICP, compare it with every
   * existing ICP... warn users about overlapping profiles" — applies to
   * manual creation/editing too, not just AI generation. The first submit
   * always runs a dry-run check-overlap call; if it comes back
   * duplicate/overlapping, the form holds (shows the warning with a
   * "Create anyway" confirmation) instead of silently blocking OR silently
   * proceeding. Confirming calls performSave() directly — no page reload,
   * no synthetic re-submit.
   */
  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!tenantId || !projectId) {
      await performSave();
      return;
    }
    setSaveError(null);
    setCheckingOverlap(true);
    try {
      const body = buildRequestBody(form);
      const check = await api.post<IcpCheckOverlapResponse>(
        `/tenants/${tenantId}/projects/${projectId}/icp-profiles/check-overlap`,
        { ...body, id: editingId ?? undefined },
      );
      if (check.highestClassification !== "distinct") {
        setOverlapCheck(check);
        setCheckingOverlap(false);
        return; // hold for explicit confirmation — never save silently
      }
    } catch {
      // A check-overlap failure never blocks saving — it's a pre-flight courtesy, not a requirement.
    }
    setCheckingOverlap(false);
    await performSave();
  }

  function confirmSaveDespiteOverlap() {
    setOverlapCheck(null);
    void performSave();
  }

  async function handleAnalyzeOpportunities() {
    if (!tenantId || !projectId) return;
    setAnalyzing(true);
    setAnalyzeError(null);
    try {
      const result = await api.post<IcpGapAnalysisResponse>(
        `/tenants/${tenantId}/projects/${projectId}/icp-profiles/analyze-opportunities`,
      );
      setGapAnalysis(result);
    } catch (err) {
      setAnalyzeError(err instanceof ApiError ? err.message : "Could not run ICP opportunity analysis.");
    } finally {
      setAnalyzing(false);
    }
  }

  async function handleApprove(profileId: string) {
    if (!tenantId || !projectId) return;
    setActionError(null);
    setActionNotice(null);
    setActionBusyId(profileId);
    try {
      await api.post(`/tenants/${tenantId}/projects/${projectId}/icp-profiles/${profileId}/approve`);
      // Approving already makes this ICP available to Prospect Discovery
      // automatically (no separate Discovery Settings selection needed) —
      // say so here rather than leaving that connection invisible.
      const approvedName = (profiles ?? []).find((p) => p.id === profileId)?.name ?? "This ICP";
      setActionNotice(`${approvedName} is now connected to Prospect Discovery.`);
      await load();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "Could not approve this ICP profile.");
    } finally {
      setActionBusyId(null);
    }
  }

  async function handleArchive(profileId: string) {
    if (!tenantId || !projectId) return;
    setActionError(null);
    setActionNotice(null);
    setActionBusyId(profileId);
    try {
      await api.post(`/tenants/${tenantId}/projects/${projectId}/icp-profiles/${profileId}/archive`);
      await load();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "Could not archive this ICP profile.");
    } finally {
      setActionBusyId(null);
    }
  }

  async function handleGenerate() {
    if (!tenantId || !projectId) return;
    setGenerating(true);
    setGenerateMessage(null);
    try {
      const res = await api.post<IcpGenerationResponse>(
        `/tenants/${tenantId}/projects/${projectId}/icp-profiles/generate`,
        { quantity: generateQuantity },
      );
      if (res.status === "ok") {
        setGenerateTone("success");
        setGenerateMessage(
          res.message ?? `Generated ${res.actualQuantity ?? res.icpProfiles.length} new draft ICP profile(s) below — review and approve each one.`,
        );
        setGenerateOverlapWarnings(res.overlapWarnings ?? {});
        await load();
      } else if (res.status === "not_configured") {
        setGenerateTone("warn");
        setGenerateMessage("No AI provider is configured for this platform yet — build your ICP manually below instead.");
      } else if (res.status === "budget_exceeded") {
        setGenerateTone("warn");
        setGenerateMessage(res.message ?? "This tenant's monthly AI usage budget has been reached. Try again next month, or create one manually.");
      } else {
        setGenerateTone("danger");
        setGenerateMessage(res.message ?? "AI generation failed. Try again, or create one manually.");
      }
    } catch (err) {
      setGenerateTone("danger");
      setGenerateMessage(err instanceof ApiError ? err.message : "Could not reach the AI ICP generator.");
    } finally {
      setGenerating(false);
    }
  }

  async function handleRegenerate(profileId: string) {
    if (!tenantId || !projectId) return;
    setActionError(null);
    setRegeneratingId(profileId);
    try {
      const res = await api.post<IcpRegenerationResponse>(
        `/tenants/${tenantId}/projects/${projectId}/icp-profiles/${profileId}/regenerate`,
      );
      if (res.status !== "ok") {
        setActionError(res.message ?? "Could not regenerate this ICP profile.");
      }
      await load();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "Could not regenerate this ICP profile.");
    } finally {
      setRegeneratingId(null);
    }
  }

  const activeAutomationIcpId = automation?.enabled && automation.configured ? automation.icp_profile_id : null;

  const stats = useMemo(() => {
    const list = profiles ?? [];
    return {
      total: list.length,
      approved: list.filter((p) => p.status === "approved").length,
      draft: list.filter((p) => p.status === "draft").length,
      archived: list.filter((p) => p.status === "archived").length,
      usedByAutomation: activeAutomationIcpId ? 1 : 0,
    };
  }, [profiles, activeAutomationIcpId]);

  const discoveryPerformanceById = useMemo(
    () => new Map((discoveryPerformance ?? []).map((d) => [d.icpProfileId, d])),
    [discoveryPerformance],
  );

  return (
    <Layout
      crumbs={moduleCrumbs(tenantId, projectId, "icp-builder")}
      projectName={project?.name}
      secondaryNav={<WorkspaceTabs items={acquisitionTabs(tenantId, projectId)} activeId="icp" />}
    >
      <ErrorBanner message={loadError} />

      <PageHeader
        guideId="icp-builder"
        tenantId={tenantId}
        projectId={projectId}
        actions={
          <button type="button" className="btn btn-primary" onClick={openCreateForm}>
            New ICP profile
          </button>
        }
      />

      {/* Compact overview metrics (spec section 1) — real counts derived
          from the already-loaded profiles/automation state, no extra
          API call and no invented performance numbers. */}
      <section className="panel" style={{ display: "flex", flexWrap: "wrap", gap: 20, padding: "14px 18px" }}>
        {[
          { label: "Total ICPs", value: stats.total },
          { label: "Approved", value: stats.approved },
          { label: "Draft", value: stats.draft },
          { label: "Archived", value: stats.archived },
          { label: "Used by automation", value: stats.usedByAutomation },
        ].map((s) => (
          <div key={s.label} style={{ minWidth: 100 }}>
            <div style={{ fontSize: "1.4em", fontWeight: 600, lineHeight: 1 }}>{s.value}</div>
            <div className="muted" style={{ fontSize: "0.82em", marginTop: 4 }}>
              {s.label}
            </div>
          </div>
        ))}
      </section>

      <section
        className="panel"
        style={{
          background: "linear-gradient(135deg, rgba(16, 185, 129, 0.07) 0%, rgba(15, 118, 110, 0.04) 100%)",
          border: "1px solid rgba(16, 185, 129, 0.22)",
        }}
      >
        <div style={{ display: "flex", alignItems: "flex-start", gap: 12 }}>
          <span
            aria-hidden="true"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              width: 36,
              height: 36,
              borderRadius: 10,
              flexShrink: 0,
              background: "var(--primary-gradient)",
              color: "#fff",
              boxShadow: "0 4px 10px rgba(16, 185, 129, 0.28)",
            }}
          >
            <Sparkles size={18} />
          </span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <h2 style={{ margin: 0 }}>Generate ICPs with AI</h2>
            <p className="muted" style={{ marginTop: 4, fontSize: "0.9em" }}>
              Grounded in your saved business profile — every draft is reviewed and approved by you, never
              auto-approved.
            </p>
          </div>
        </div>

        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "flex-end",
            gap: 14,
            marginTop: 16,
            padding: "14px 16px",
            borderRadius: "calc(var(--radius) - 6px)",
            background: "var(--surface, #fff)",
            border: "1px solid var(--border)",
          }}
        >
          <label className="field" style={{ maxWidth: 160, margin: 0 }}>
            <span>How many to generate</span>
            <select value={generateQuantity} onChange={(e) => setGenerateQuantity(Number(e.target.value))}>
              {[1, 2, 3, 4, 5].map((n) => (
                <option key={n} value={n}>
                  {n} {n === 1 ? "profile" : "profiles"}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="btn btn-primary"
            disabled={generating}
            onClick={handleGenerate}
            style={{ display: "inline-flex", alignItems: "center", gap: 8 }}
          >
            <Sparkles size={16} aria-hidden="true" />
            {generating ? "Generating..." : "Generate with AI"}
          </button>
        </div>

        {generateMessage ? (
          <div
            role="status"
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: 8,
              marginTop: 14,
              padding: "10px 14px",
              borderRadius: "calc(var(--radius) - 6px)",
              background: generateTone === "success" ? "var(--success-bg)" : generateTone === "warn" ? "var(--warn-bg)" : "var(--danger-bg)",
              color: generateTone === "success" ? "var(--success-text)" : generateTone === "warn" ? "var(--warn-text)" : "var(--danger)",
              fontSize: "0.92em",
            }}
          >
            {generateTone === "success" ? (
              <CircleCheck size={16} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden="true" />
            ) : generateTone === "warn" ? (
              <TriangleAlert size={16} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden="true" />
            ) : (
              <CircleAlert size={16} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden="true" />
            )}
            <span>{generateMessage}</span>
          </div>
        ) : null}

        <p className="muted" style={{ marginTop: 10, marginBottom: 0, fontSize: "0.82em" }}>
          {tenantId && projectId ? (
            <Link to={`/tenants/${tenantId}/projects/${projectId}/market-intelligence?tab=growth-intelligence-report`}>
              Or start from a website growth analysis's suggested ICP instead
            </Link>
          ) : null}
        </p>
      </section>

      {/* AI ICP Strategy and Gap Analysis (spec section 2) — the intended
          starting point before generating/creating more profiles (spec
          section 8: "Make AI analysis the starting point, not automatic
          profile generation"). Read-only: never creates/edits/archives
          anything itself. */}
      <section className="panel">
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <div>
            <h2 style={{ margin: 0 }}>Analyse ICP opportunities</h2>
            <p className="muted" style={{ margin: "4px 0 0", fontSize: "0.88em" }}>
              Reviews your existing ICPs for duplicates, overlaps, missing segments and weak evidence — never applies
              anything automatically.
            </p>
          </div>
          <button type="button" className="btn btn-primary" disabled={analyzing} onClick={handleAnalyzeOpportunities} style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <Wand2 size={16} aria-hidden="true" />
            {analyzing ? "Analysing..." : "Analyse ICP opportunities"}
          </button>
        </div>

        <ErrorBanner message={analyzeError} />

        {gapAnalysis ? (
          <div style={{ marginTop: 14 }}>
            <Badge tone={gapAnalysis.source === "ai_generated" ? "info" : "neutral"}>
              {gapAnalysis.source === "ai_generated" ? "AI-generated" : "Deterministic findings"}
            </Badge>
            {gapAnalysis.message ? (
              <p className="muted" style={{ fontSize: "0.85em", marginTop: 6 }}>
                {gapAnalysis.message}
              </p>
            ) : null}

            {gapAnalysis.recommendations.length === 0 ? (
              <p className="muted" style={{ marginTop: 10 }}>
                No issues found — your ICP portfolio looks healthy (no real overlaps, every approved ICP has some
                supporting evidence).
              </p>
            ) : (
              <ul style={{ listStyle: "none", padding: 0, margin: "10px 0 0", display: "flex", flexDirection: "column", gap: 10 }}>
                {gapAnalysis.recommendations.map((rec, i) => (
                  <li key={i} style={{ border: "1px solid var(--border)", borderRadius: 8, padding: "10px 14px" }}>
                    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <strong>{rec.title}</strong>
                      <Badge tone={RECOMMENDATION_TONE[rec.type]}>{RECOMMENDATION_LABEL[rec.type]}</Badge>
                    </div>
                    <p style={{ margin: "6px 0 0", fontSize: "0.92em" }}>{rec.reasoning}</p>
                    {rec.evidence.length > 0 ? (
                      <p className="muted" style={{ margin: "6px 0 0", fontSize: "0.82em" }}>
                        Evidence: {rec.evidence.join(" · ")}
                      </p>
                    ) : null}
                    {rec.relatedIcpProfileIds.length > 0 ? (
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
                        {rec.relatedIcpProfileIds.map((id) => {
                          const p = (profiles ?? []).find((pr) => pr.id === id);
                          if (!p) return null;
                          return (
                            <button
                              key={id}
                              type="button"
                              className="btn btn-secondary btn-small"
                              onClick={() => openEditForm(p)}
                            >
                              Review "{p.name}"
                            </button>
                          );
                        })}
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : null}
      </section>

      <section className="panel" id="icp-profiles-list">
        <h2>ICP profiles</h2>

        <ErrorBanner message={actionError} />
        {actionNotice ? (
          <div className="mb-4 rounded-control border border-success/30 bg-success-bg px-4 py-3 text-body-sm text-success-fg">
            {actionNotice}
          </div>
        ) : null}

        {profiles === null ? (
          <p className="muted">Loading...</p>
        ) : profiles.length === 0 ? (
          <EmptyState title="No ICP profiles yet" hint="Create one below to describe the customers you want most." />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Segment</th>
                  <th>Status</th>
                  <th>Industry / Geography</th>
                  <th>Used by weekly automation</th>
                  <th>Prospects (discovered / qualified)</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {profiles.map((profile) => {
                  const f = profile.firmographics ?? {};
                  const industry = typeof f.industry === "string" && f.industry ? f.industry : "—";
                  const geography = typeof f.geography === "string" && f.geography ? f.geography : "—";
                  const isActiveAutomationIcp = activeAutomationIcpId === profile.id;
                  const perf = discoveryPerformanceById.get(profile.id);
                  const overlapsForThisRow = generateOverlapWarnings[profile.id];
                  return (
                    <tr key={profile.id}>
                      <td>
                        <strong>{profile.name}</strong>
                        {profile.generation_method === "ai_generated" ? (
                          <>
                            {" "}
                            <Badge tone="info">AI-generated</Badge>
                            {profile.generation_rationale ? (
                              <p className="muted" style={{ margin: "4px 0 0", fontSize: "0.85em" }}>
                                {profile.generation_rationale}
                              </p>
                            ) : null}
                          </>
                        ) : null}
                        {overlapsForThisRow && overlapsForThisRow.length > 0 ? (
                          <p style={{ margin: "4px 0 0", fontSize: "0.82em", color: "var(--warn-text, #b45309)" }}>
                            <TriangleAlert size={12} style={{ verticalAlign: "-1px" }} aria-hidden="true" />{" "}
                            {overlapsForThisRow[0].reason}
                          </p>
                        ) : null}
                      </td>
                      <td>{profile.segment ?? "—"}</td>
                      <td>
                        <Badge tone={icpStatusTone(profile.status)}>{profile.status}</Badge>
                      </td>
                      <td>
                        {industry} / {geography}
                      </td>
                      <td>
                        {isActiveAutomationIcp ? (
                          <Badge tone="success">Active for weekly discovery</Badge>
                        ) : profile.status === "approved" ? (
                          <span className="muted">Not selected</span>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td>
                        {/* Spec section 6: real linked data only — "Not
                            tracked" whenever no discovery/qualification
                            evidence has run yet for this ICP (never inferred
                            from unrelated project-wide totals). */}
                        {perf ? `${perf.prospectsDiscovered} / ${perf.prospectsQualified}` : <span className="muted">Not tracked</span>}
                      </td>
                      <td style={{ display: "flex", gap: 8 }}>
                        <button type="button" className="btn btn-secondary btn-small" onClick={() => openEditForm(profile)}>
                          Edit
                        </button>
                        {profile.generation_method === "ai_generated" && profile.status === "draft" ? (
                          <button
                            type="button"
                            className="btn btn-secondary btn-small"
                            disabled={regeneratingId === profile.id}
                            onClick={() => handleRegenerate(profile.id)}
                          >
                            {regeneratingId === profile.id ? "Regenerating..." : "Regenerate"}
                          </button>
                        ) : null}
                        {profile.status === "draft" ? (
                          <button
                            type="button"
                            className="btn btn-primary btn-small"
                            disabled={actionBusyId === profile.id}
                            onClick={() => handleApprove(profile.id)}
                          >
                            {actionBusyId === profile.id ? "Approving..." : "Approve"}
                          </button>
                        ) : null}
                        {profile.status !== "archived" ? (
                          <button
                            type="button"
                            className="btn btn-secondary btn-small"
                            disabled={actionBusyId === profile.id}
                            onClick={() => handleArchive(profile.id)}
                          >
                            {actionBusyId === profile.id ? "Archiving..." : "Archive"}
                          </button>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {formOpen ? (
        <section className="panel" id="icp-form">
          <h2>{editingId ? "Edit ICP profile" : "New ICP profile"}</h2>

          {editingProfile?.status === "approved" ? (
            <div
              role="alert"
              style={{
                border: "1px solid var(--warn, #b45309)",
                background: "rgba(180, 83, 9, 0.08)",
                borderRadius: 8,
                padding: "10px 14px",
                marginBottom: 12,
              }}
            >
              This profile is currently <strong>approved</strong>. Saving any change here will return it to{" "}
              <strong>draft</strong> — it will stop being usable by weekly discovery automation until someone
              reviews and re-approves the new criteria.
            </div>
          ) : null}

          {overlapCheck && overlapCheck.overlaps.length > 0 ? (
            <div
              role="alert"
              style={{
                border: `1px solid ${overlapCheck.highestClassification === "duplicate" ? "var(--danger, #b91c1c)" : "var(--warn, #b45309)"}`,
                background: overlapCheck.highestClassification === "duplicate" ? "rgba(185, 28, 28, 0.08)" : "rgba(180, 83, 9, 0.08)",
                borderRadius: 8,
                padding: "10px 14px",
                marginBottom: 12,
              }}
            >
              <p style={{ margin: 0, fontWeight: 600 }}>
                {overlapCheck.highestClassification === "duplicate" ? "This looks like a duplicate" : "This overlaps an existing ICP"}
              </p>
              <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
                {overlapCheck.overlaps.slice(0, 3).map((o, i) => (
                  <li key={i} style={{ fontSize: "0.9em" }}>
                    {o.reason}
                  </li>
                ))}
              </ul>
              <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                <button type="button" className="btn btn-primary btn-small" onClick={confirmSaveDespiteOverlap} disabled={saving}>
                  {editingId ? "Save anyway" : "Create anyway"}
                </button>
                <button type="button" className="btn btn-secondary btn-small" onClick={() => setOverlapCheck(null)}>
                  Let me edit it instead
                </button>
              </div>
            </div>
          ) : null}

          <form className="form" onSubmit={handleSubmit}>
            <ErrorBanner message={saveError} />
            <label className="field">
              <span>Name</span>
              <input required value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
            </label>
            <label className="field">
              <span>Segment</span>
              <input value={form.segment} onChange={(e) => setForm((f) => ({ ...f, segment: e.target.value }))} />
            </label>
            <label className="field">
              <span>Description</span>
              <textarea
                value={form.description}
                onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
                rows={3}
              />
            </label>
            <div className="form-inline">
              <label className="field">
                <span>Industry</span>
                <input value={form.industry} onChange={(e) => setForm((f) => ({ ...f, industry: e.target.value }))} />
              </label>
              <label className="field">
                <span>Geography</span>
                <input value={form.geography} onChange={(e) => setForm((f) => ({ ...f, geography: e.target.value }))} />
              </label>
              <label className="field">
                <span>Company size</span>
                <input
                  value={form.companySize}
                  onChange={(e) => setForm((f) => ({ ...f, companySize: e.target.value }))}
                  placeholder="e.g. 10-50 employees"
                />
              </label>
              <label className="field">
                <span>Business model</span>
                <input
                  value={form.businessModel}
                  onChange={(e) => setForm((f) => ({ ...f, businessModel: e.target.value }))}
                  placeholder="e.g. B2B SaaS"
                />
              </label>
            </div>
            <label className="field">
              <span>Products / services they need</span>
              <textarea
                value={form.productsServices}
                onChange={(e) => setForm((f) => ({ ...f, productsServices: e.target.value }))}
                rows={2}
              />
            </label>
            <label className="field">
              <span>Customer problems (one per line)</span>
              <textarea
                value={form.painPoints}
                onChange={(e) => setForm((f) => ({ ...f, painPoints: e.target.value }))}
                rows={3}
              />
            </label>
            <label className="field">
              <span>Buyer personas / job titles (one per line)</span>
              <textarea
                value={form.decisionMakerTitles}
                onChange={(e) => setForm((f) => ({ ...f, decisionMakerTitles: e.target.value }))}
                rows={3}
                placeholder={"e.g.\nVP of Operations\nHead of Growth"}
              />
            </label>
            <label className="field">
              <span>Buying signals (one per line)</span>
              <textarea
                value={form.buyingSignals}
                onChange={(e) => setForm((f) => ({ ...f, buyingSignals: e.target.value }))}
                rows={3}
              />
            </label>
            <label className="field">
              <span>Exclusions (one per line)</span>
              <textarea
                value={form.exclusions}
                onChange={(e) => setForm((f) => ({ ...f, exclusions: e.target.value }))}
                rows={3}
                placeholder={"e.g.\nCompanies under 5 employees\nNon-profits"}
              />
            </label>
            <div className="form-actions">
              <button type="submit" className="btn btn-primary" disabled={saving || checkingOverlap}>
                {checkingOverlap ? "Checking for overlap..." : saving ? "Saving..." : editingId ? "Save changes" : "Create profile"}
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  setFormOpen(false);
                  setEditingId(null);
                  setOverlapCheck(null);
                }}
              >
                Cancel
              </button>
            </div>
          </form>
        </section>
      ) : null}
    </Layout>
  );
}

export const _icpWorkspaceTestExports = { linesToArray, arrayToLines, formFromProfile, buildRequestBody };

// keep IcpProfileStatus imported for type-only reuse by callers of this module.
export type { IcpProfileStatus };
