import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { useNavigate, useParams } from "react-router-dom";
import {
  ArrowLeft,
  ArrowRight,
  Building2,
  Target,
  Radar,
  Users,
  ListChecks,
  ExternalLink,
  Sparkles,
  Globe,
  MapPin,
  Calendar,
} from "lucide-react";
import { Layout } from "../components/Layout";
import { moduleCrumbs } from "../components/page/PageHeader";
import { Button } from "../ui/Button";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "../ui/Card";
import { Badge, type BadgeTone } from "../ui/Badge";
import { EmptyState } from "../ui/EmptyState";
import { ErrorState } from "../ui/ErrorState";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/Tabs";
import { Field } from "../ui/Field";
import { Textarea, Input } from "../ui/Input";
import { api, ApiError } from "../api/client";
import { classifyFit, FIT_LABELS } from "../lib/leadScore";
import type { IcpFitClassification, LeadIntelligenceCompanyDetail } from "../api/types";

// Detail view for one company (= one `leads` row). Reuses the EXISTING
// per-lead intelligence endpoints (apps/api/src/routes/leadIntelligence.ts)
// for rubric score / ICP matches / buying signals / enrichment, and the new
// apps/api/src/routes/leadIntelligenceOverview.ts's GET /companies/:leadId
// for the linked discovered-organization overview + decision-maker
// contacts. Nothing here recomputes a score on its own — every action
// button calls the same real POST endpoint the old Lead ID lookup page did.

interface RubricScore {
  id: string;
  total_score: string | number;
  why_summary: string;
  next_research_note: string | null;
}
interface IcpMatch {
  id: string;
  icp_profile_id: string;
  icp_profile_name?: string;
  match_score: string | number;
  match_reasons: string[];
}
interface BuyingSignal {
  id: string;
  signal_type: string;
  detail: string;
  source_url: string | null;
  confidence: "high" | "medium" | "low";
  detected_at: string;
}
interface CompanyEnrichment {
  id: string;
  domain: string | null;
  firmographics: Record<string, unknown>;
  data_sources: string[];
  enriched_at: string;
}
interface ExplainResponse {
  rubricScore: RubricScore | null;
  icpMatches: IcpMatch[];
  buyingSignals: BuyingSignal[];
  enrichment: CompanyEnrichment | null;
  summary: string;
}

const ICP_FIT_LABEL: Record<IcpFitClassification, string> = {
  strong: "Strong fit",
  potential: "Potential fit",
  weak: "Weak fit",
  poor: "Poor fit",
};
const ICP_FIT_TONE: Record<IcpFitClassification, BadgeTone> = {
  strong: "success",
  potential: "info",
  weak: "warning",
  poor: "danger",
};
const SIGNAL_CONFIDENCE_LABEL: Record<string, string> = {
  high: "Strong evidence",
  medium: "Moderate evidence",
  low: "Weak evidence",
};
const SIGNAL_CONFIDENCE_TONE: Record<string, BadgeTone> = { high: "success", medium: "info", low: "neutral" };
const VERIFICATION_TONE: Record<string, BadgeTone> = {
  verified: "success",
  unverified: "neutral",
  role_based: "info",
  risky: "warning",
  invalid: "danger",
};

function classifyIcpScore(score: number): IcpFitClassification {
  if (score >= 80) return "strong";
  if (score >= 60) return "potential";
  if (score >= 40) return "weak";
  return "poor";
}

/** Known, documented OpenStreetMap tag keys (publicDirectoryConnector.ts) — surfaced honestly when present, never guessed when absent. */
function extractOsmField(rawMetadata: Record<string, unknown> | undefined, keys: string[]): string | null {
  const tags = (rawMetadata?.tags ?? rawMetadata?.rawMetadata) as Record<string, unknown> | undefined;
  const sourceTags = (tags as { tags?: Record<string, unknown> })?.tags ?? tags;
  if (!sourceTags || typeof sourceTags !== "object") return null;
  for (const key of keys) {
    const v = (sourceTags as Record<string, unknown>)[key];
    if (typeof v === "string" && v.trim()) return v;
  }
  return null;
}

export function LeadIntelligenceDetailPage() {
  const { tenantId, projectId, leadId } = useParams<{ tenantId: string; projectId: string; leadId: string }>();
  const navigate = useNavigate();
  const P = `/tenants/${tenantId}/projects/${projectId}`;

  const [activeTab, setActiveTab] = useState("overview");
  const [detail, setDetail] = useState<LeadIntelligenceCompanyDetail | null>(null);
  const [explain, setExplain] = useState<ExplainResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [enriching, setEnriching] = useState(false);
  const [enrichError, setEnrichError] = useState<string | null>(null);
  const [matchingIcp, setMatchingIcp] = useState(false);
  const [icpMatchError, setIcpMatchError] = useState<string | null>(null);

  const [signalText, setSignalText] = useState("");
  const [signalSourceUrl, setSignalSourceUrl] = useState("");
  const [detectingSignals, setDetectingSignals] = useState(false);
  const [signalError, setSignalError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!tenantId || !projectId || !leadId) return;
    try {
      const [detailRes, explainRes] = await Promise.all([
        api.get<LeadIntelligenceCompanyDetail>(`${P}/lead-intelligence/companies/${leadId}`),
        api.get<ExplainResponse>(`${P}/leads/${leadId}/intelligence/explain`),
      ]);
      setDetail(detailRes);
      setExplain(explainRes);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load intelligence for this company.");
    }
  }, [tenantId, projectId, leadId, P]);

  useEffect(() => {
    load();
  }, [load]);

  async function handleEnrich() {
    if (!leadId) return;
    setEnrichError(null);
    setEnriching(true);
    try {
      await api.post(`${P}/leads/${leadId}/intelligence/enrich`);
      await load();
    } catch (err) {
      setEnrichError(err instanceof ApiError ? err.message : "Could not enrich this company.");
    } finally {
      setEnriching(false);
    }
  }

  async function handleIcpMatch() {
    if (!leadId) return;
    setIcpMatchError(null);
    setMatchingIcp(true);
    try {
      await api.post(`${P}/leads/${leadId}/intelligence/icp-match`);
      await load();
    } catch (err) {
      setIcpMatchError(err instanceof ApiError ? err.message : "Could not compute ICP fit for this company.");
    } finally {
      setMatchingIcp(false);
    }
  }

  async function handleDetectSignals(e: FormEvent) {
    e.preventDefault();
    if (!leadId || !signalText.trim()) return;
    setSignalError(null);
    setDetectingSignals(true);
    try {
      await api.post(`${P}/leads/${leadId}/intelligence/buying-signals`, {
        text: signalText.trim(),
        sourceUrl: signalSourceUrl.trim() || undefined,
      });
      setSignalText("");
      setSignalSourceUrl("");
      await load();
    } catch (err) {
      setSignalError(err instanceof ApiError ? err.message : "Could not scan this text for buying signals.");
    } finally {
      setDetectingSignals(false);
    }
  }

  if (loadError) {
    return (
      <Layout crumbs={moduleCrumbs(tenantId, projectId, "lead-intelligence")}>
        <div data-ui className="font-sans">
          <ErrorState message={loadError} onRetry={load} />
        </div>
      </Layout>
    );
  }

  if (!detail || !explain) {
    return (
      <Layout crumbs={moduleCrumbs(tenantId, projectId, "lead-intelligence")}>
        <div data-ui className="font-sans">
          <p className="text-body-sm text-muted-foreground">Loading...</p>
        </div>
      </Layout>
    );
  }

  const companyName = detail.lead.company || detail.organization?.name || detail.lead.name || "This company";
  const rubricFit = classifyFit(explain.rubricScore?.total_score ?? null);
  const bestIcp = explain.icpMatches[0] ?? null;
  const bestIcpClassification = bestIcp ? classifyIcpScore(Number(bestIcp.match_score)) : null;
  const rawMeta = detail.organization?.rawMetadata as Record<string, unknown> | undefined;
  const description = extractOsmField(rawMeta, ["description"]);
  const location = [
    extractOsmField(rawMeta, ["addr:city"]),
    extractOsmField(rawMeta, ["addr:state"]),
    extractOsmField(rawMeta, ["addr:country"]),
  ]
    .filter(Boolean)
    .join(", ");

  return (
    <Layout crumbs={moduleCrumbs(tenantId, projectId, "lead-intelligence")}>
      <div data-ui className="flex flex-col gap-4 font-sans">
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="sm" onClick={() => navigate(`${P}/lead-intelligence`)}>
            <ArrowLeft aria-hidden="true" />
            Back to companies
          </Button>
        </div>

        <Card>
          <CardContent className="flex flex-col gap-3 p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h1 className="m-0 font-heading text-title-lg font-semibold text-foreground">{companyName}</h1>
                <p className="mt-1 text-body-sm text-muted-foreground">
                  {detail.organization?.domain ? (
                    <a href={`https://${detail.organization.domain}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-primary-text hover:underline">
                      <Globe className="size-3.5" aria-hidden="true" />
                      {detail.organization.domain}
                    </a>
                  ) : (
                    "No website on file"
                  )}
                </p>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {rubricFit ? <Badge tone={rubricFit === "high" ? "success" : rubricFit === "medium" ? "info" : "neutral"}>{FIT_LABELS[rubricFit]} (rubric)</Badge> : null}
                {bestIcpClassification ? <Badge tone={ICP_FIT_TONE[bestIcpClassification]}>{ICP_FIT_LABEL[bestIcpClassification]} (ICP)</Badge> : null}
              </div>
            </div>
            <p className="m-0 text-body text-foreground">{explain.summary}</p>
          </CardContent>
        </Card>

        <Tabs value={activeTab} onValueChange={setActiveTab}>
          <TabsList>
            <TabsTrigger value="overview">
              <Building2 aria-hidden="true" /> Overview
            </TabsTrigger>
            <TabsTrigger value="icp">
              <Target aria-hidden="true" /> ICP Fit
            </TabsTrigger>
            <TabsTrigger value="signals">
              <Radar aria-hidden="true" /> Buying Signals
            </TabsTrigger>
            <TabsTrigger value="contacts">
              <Users aria-hidden="true" /> Decision Makers
            </TabsTrigger>
            <TabsTrigger value="actions">
              <ListChecks aria-hidden="true" /> Recommended Actions
            </TabsTrigger>
          </TabsList>

          <TabsContent value="overview" className="flex flex-col gap-4 pt-4">
            <Card>
              <CardHeader>
                <CardTitle>Company Overview</CardTitle>
                <CardDescription>Verified information is shown as-is; anything not available says so.</CardDescription>
              </CardHeader>
              <CardContent className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <OverviewField label="Industry" value={detail.organization?.discoverySource?.industry} />
                <OverviewField label="Location" value={location || detail.organization?.discoverySource?.geography} />
                <OverviewField label="Business description" value={description} />
                <OverviewField label="Employee range" value={null} unavailableNote="Not available — no provider configured for this yet." />
                <OverviewField
                  label="Original discovery source"
                  value={detail.organization?.discoverySource?.name ?? (detail.lead.source !== "discovery" ? detail.lead.source.replace(/_/g, " ") : null)}
                />
                <OverviewField
                  label="Date discovered"
                  value={detail.organization?.discoveredAt ?? detail.lead.createdAt}
                  isDate
                />
                {explain.enrichment ? (
                  <OverviewField label="Last analyzed" value={explain.enrichment.enriched_at} isDate />
                ) : (
                  <OverviewField label="Last analyzed" value={null} unavailableNote="Not analyzed yet — run enrichment below." />
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>Company Enrichment</CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-3 p-5">
                {enrichError ? <ErrorState message={enrichError} compact /> : null}
                {explain.enrichment ? (
                  <div className="flex flex-col gap-1 text-body-sm">
                    <p className="m-0">
                      <span className="font-medium">Domain: </span>
                      {explain.enrichment.domain ?? "—"}
                    </p>
                    <p className="m-0 text-caption text-muted-foreground">
                      Sources: {explain.enrichment.data_sources.join(", ") || "—"}
                    </p>
                  </div>
                ) : (
                  <EmptyState title="No enrichment yet" description="Run enrichment to pull in any matched organization data." />
                )}
                <Button variant="secondary" loading={enriching} onClick={handleEnrich} className="self-start">
                  Run enrichment
                </Button>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="icp" className="flex flex-col gap-4 pt-4">
            <Card>
              <CardHeader>
                <CardTitle>Ideal Customer Profile Fit</CardTitle>
                <CardDescription>
                  80-100 strong · 60-79 potential · 40-59 weak · 0-39 poor. Separate from the rubric score above.
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-3 p-5">
                {icpMatchError ? <ErrorState message={icpMatchError} compact /> : null}
                {explain.icpMatches.length > 0 ? (
                  <div className="flex flex-col gap-3">
                    {explain.icpMatches.map((m) => {
                      const classification = classifyIcpScore(Number(m.match_score));
                      return (
                        <div key={m.id} className="rounded-control border border-border bg-surface-sunken p-3.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <strong className="text-body">{m.icp_profile_name ?? "ICP profile"}</strong>
                            <Badge tone={ICP_FIT_TONE[classification]}>
                              {ICP_FIT_LABEL[classification]} ({m.match_score}%)
                            </Badge>
                          </div>
                          {m.match_reasons.length > 0 ? (
                            <div className="mt-2 flex flex-col gap-1">
                              <p className="m-0 text-caption font-medium text-muted-foreground">Matching criteria:</p>
                              <ul className="m-0 flex list-disc flex-col gap-0.5 pl-4 text-body-sm">
                                {m.match_reasons.map((r, i) => (
                                  <li key={i}>{r}</li>
                                ))}
                              </ul>
                            </div>
                          ) : (
                            <p className="mt-2 text-caption text-muted-foreground">No matching criteria found for this profile.</p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <EmptyState title="No ICP fit computed yet" description="Run ICP matching to score this company against your ideal customer profiles." />
                )}
                <Button variant="secondary" loading={matchingIcp} onClick={handleIcpMatch} className="self-start">
                  Run ICP matching
                </Button>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="signals" className="flex flex-col gap-4 pt-4">
            <Card>
              <CardHeader>
                <CardTitle>Buying Intent Intelligence</CardTitle>
                <CardDescription>Only real, already-collected public evidence — nothing here is guessed.</CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-3 p-5">
                {signalError ? <ErrorState message={signalError} compact /> : null}
                {explain.buyingSignals.length > 0 ? (
                  <div className="flex flex-col gap-2">
                    {explain.buyingSignals.map((s) => (
                      <div key={s.id} className="rounded-control border border-border bg-surface-sunken p-3.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge tone="outline">{s.signal_type.replace(/_/g, " ")}</Badge>
                          <Badge tone={SIGNAL_CONFIDENCE_TONE[s.confidence]}>{SIGNAL_CONFIDENCE_LABEL[s.confidence]}</Badge>
                          <span className="text-caption text-subtle-foreground">{new Date(s.detected_at).toLocaleDateString()}</span>
                        </div>
                        <p className="m-0 mt-1.5 text-body-sm">{s.detail}</p>
                        {s.source_url ? (
                          <a href={s.source_url} target="_blank" rel="noreferrer" className="mt-1 inline-flex items-center gap-1 text-caption text-primary-text hover:underline">
                            <ExternalLink className="size-3" aria-hidden="true" /> Source
                          </a>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : (
                  <EmptyState
                    title="No verified buying signals found yet"
                    description="This does not necessarily mean the company has no interest — paste text from a crawled page below to scan it."
                  />
                )}

                <form onSubmit={handleDetectSignals} className="flex flex-col gap-3 border-t border-border pt-3">
                  <Field label="Text to scan" help="Paste text already obtained from a permitted public source (e.g. a discovered organization's page text).">
                    <Textarea value={signalText} onChange={(e) => setSignalText(e.target.value)} rows={4} required />
                  </Field>
                  <Field label="Source URL" help="Optional.">
                    <Input value={signalSourceUrl} onChange={(e) => setSignalSourceUrl(e.target.value)} placeholder="https://..." />
                  </Field>
                  <Button type="submit" loading={detectingSignals} disabled={!signalText.trim()} className="self-start">
                    Detect buying signals
                  </Button>
                </form>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="contacts" className="flex flex-col gap-4 pt-4">
            <Card>
              <CardHeader>
                <CardTitle>Decision-Makers and Contacts</CardTitle>
                <CardDescription>Only real people already discovered or enriched — never invented names or emails.</CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-4 p-5">
                {detail.contacts.discovered.length === 0 && detail.contacts.crm.length === 0 ? (
                  <EmptyState
                    title="No decision-makers found yet"
                    description="No contacts have been discovered or added for this company yet."
                  />
                ) : (
                  <>
                    {detail.contacts.discovered.map((c) => (
                      <ContactRow
                        key={c.id}
                        name={c.name}
                        title={c.role_title}
                        email={c.email}
                        phone={c.phone}
                        sourceLabel="Discovered"
                        verificationStatus={c.verification_status}
                      />
                    ))}
                    {detail.contacts.crm.map((c) => (
                      <ContactRow key={c.id} name={c.name} title={c.title} email={c.email} phone={c.phone} sourceLabel="CRM contact" />
                    ))}
                  </>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="actions" className="flex flex-col gap-3 pt-4">
            <Card>
              <CardHeader>
                <CardTitle>Recommended Next Actions</CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-2 p-5">
                <ActionLink
                  icon={<Target />}
                  title="Find decision-makers"
                  description="Run enrichment or add contacts for this company."
                  onClick={() => setActiveTab("contacts")}
                />
                <ActionLink
                  icon={<ListChecks />}
                  title="Work this lead in Priority Queue"
                  description="See it ranked alongside your other scored leads."
                  onClick={() => navigate(`${P}/priority-queue`)}
                />
                <ActionLink
                  icon={<Sparkles />}
                  title="Prepare personalized outreach"
                  description="Build or enroll this lead in an outreach sequence."
                  onClick={() => navigate(`${P}/follow-ups`)}
                />
                <ActionLink
                  icon={<ExternalLink />}
                  title="Open the full lead record"
                  description="See notes, activity history, and any linked deal."
                  onClick={() => navigate(`${P}/leads/${leadId}`)}
                />
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      </div>
    </Layout>
  );
}

function OverviewField({
  label,
  value,
  isDate,
  unavailableNote,
}: {
  label: string;
  value: string | null | undefined;
  isDate?: boolean;
  unavailableNote?: string;
}) {
  const display = value ? (isDate ? new Date(value).toLocaleDateString() : value) : null;
  return (
    <div className="rounded-control bg-surface-sunken px-3.5 py-3">
      <p className="m-0 flex items-center gap-1 text-caption font-semibold tracking-wide text-muted-foreground uppercase">
        {isDate ? <Calendar className="size-3" aria-hidden="true" /> : label === "Location" ? <MapPin className="size-3" aria-hidden="true" /> : null}
        {label}
      </p>
      <p className={`mt-1 text-body-sm ${display ? "text-foreground" : "text-subtle-foreground italic"}`}>
        {display ?? unavailableNote ?? "Not available"}
      </p>
    </div>
  );
}

function ContactRow({
  name,
  title,
  email,
  phone,
  sourceLabel,
  verificationStatus,
}: {
  name: string | null;
  title: string | null;
  email: string | null;
  phone: string | null;
  sourceLabel: string;
  verificationStatus?: string;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border bg-surface-sunken p-3.5">
      <div>
        <p className="m-0 font-medium text-foreground">{name ?? "Unnamed contact"}</p>
        <p className="m-0 text-caption text-muted-foreground">
          {title ?? "No title on file"} · {email ?? phone ?? "No contact info on file"}
        </p>
      </div>
      <div className="flex gap-1.5">
        <Badge tone="outline">{sourceLabel}</Badge>
        {verificationStatus ? <Badge tone={VERIFICATION_TONE[verificationStatus] ?? "neutral"}>{verificationStatus.replace(/_/g, " ")}</Badge> : null}
      </div>
    </div>
  );
}

function ActionLink({
  icon,
  title,
  description,
  onClick,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="focus-ring flex items-center justify-between gap-3 rounded-control border border-border bg-surface-sunken p-3.5 text-left transition-colors hover:bg-surface-muted"
    >
      <div className="flex items-center gap-3">
        <span className="grid size-8 shrink-0 place-items-center rounded-control bg-primary-soft text-primary-text [&_svg]:size-4">{icon}</span>
        <div>
          <p className="m-0 font-medium text-foreground">{title}</p>
          <p className="m-0 text-caption text-muted-foreground">{description}</p>
        </div>
      </div>
      <ArrowRight className="size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
    </button>
  );
}

export default LeadIntelligenceDetailPage;
