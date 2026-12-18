// Stage 5 "Qualified Lead Queue" — Prospect Intelligence Pipeline sprint.
// Reads from the EXISTING qualified-leads/discovery-automation APIs (no new
// backend here, just the customer-facing view the spec's section 11 asks
// for): overview metrics (discovery-automation/overview), the queue itself
// (qualified-leads), and a per-company detail panel (qualified-leads/:id/detail)
// covering company overview, why-it-matches (company_icp_scores),
// decision-maker, contact details, verification evidence, and stage history —
// every number here is real, nothing is estimated or fabricated. "Promote to
// CRM" reuses the EXISTING promote-to-lead action already wired on Lead
// Discovery (POST .../discovered-organizations/:id/promote-to-lead) — there
// is no second promotion path or re-qualification logic here.
import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { CheckCircle2, ChevronDown, ChevronUp, Globe, ShieldCheck, Users, XCircle } from "lucide-react";
import { Layout } from "../components/Layout";
import { PageHeader, moduleCrumbs } from "../components/page/PageHeader";
import { WorkspaceTabs } from "../components/page/WorkspaceTabs";
import { acquisitionTabs } from "./acquisition/acquisitionTabs";
import { Badge, type BadgeTone } from "../ui/Badge";
import { Card, CardContent, CardHeader, CardTitle, StatCard, StatGrid } from "../ui/Card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/Tabs";
import { EmptyState } from "../ui/EmptyState";
import { ErrorState } from "../ui/ErrorState";
import { SkeletonCards } from "../ui/Skeleton";
import { Button } from "../ui/Button";
import { api, ApiError } from "../api/client";
import { dataOf, useSource } from "./command-center/useSource";
import type { DiscoveryAutomationOverview, IcpProfile, QualifiedLead, QualifiedLeadDetail, QualifiedLeadStatus } from "../api/types";

const STATUS_TONE: Record<string, BadgeTone> = {
  qualified: "success",
  promoted: "brand",
  disqualified: "neutral",
  pending: "warning",
};

const TABS: { key: QualifiedLeadStatus; label: string }[] = [
  { key: "qualified", label: "Qualified" },
  { key: "disqualified", label: "Disqualified" },
  { key: "promoted", label: "Promoted" },
  { key: "pending", label: "Pending" },
];

function CheckRow({ label, passed, reason }: { label: string; passed: boolean; reason: string }) {
  return (
    <div className="flex items-start gap-2 text-body-sm">
      {passed ? (
        <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success-fg" aria-hidden="true" />
      ) : (
        <XCircle className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      )}
      <span>
        <strong className="font-medium">{label}:</strong> <span className="text-muted-foreground">{reason}</span>
      </span>
    </div>
  );
}

export function QualifiedLeadsPage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();
  const ready = Boolean(tenantId && projectId);
  const P = `/tenants/${tenantId}/projects/${projectId}`;
  const [statusFilter, setStatusFilter] = useState<QualifiedLeadStatus>("qualified");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<QualifiedLeadDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [promotingId, setPromotingId] = useState<string | null>(null);
  const [promoteError, setPromoteError] = useState<string | null>(null);
  const [promotedIds, setPromotedIds] = useState<Set<string>>(new Set());

  const [overviewSource] = useSource(
    ready ? () => api.get<DiscoveryAutomationOverview>(`${P}/discovery-automation/overview`) : null,
    [tenantId, projectId],
  );
  const [icpSource] = useSource(
    ready ? () => api.get<{ icpProfiles: IcpProfile[] }>(`${P}/icp-profiles`).then((r) => r.icpProfiles) : null,
    [tenantId, projectId],
  );
  const [queueSource, reloadQueue] = useSource(
    ready
      ? () =>
          api
            .get<{ qualifiedLeads: QualifiedLead[] }>(`${P}/qualified-leads?status=${statusFilter}`)
            .then((r) => r.qualifiedLeads)
      : null,
    [tenantId, projectId, statusFilter],
  );

  const overview = dataOf(overviewSource);
  const icpProfiles = dataOf(icpSource) ?? [];
  const queue = dataOf(queueSource);

  function icpName(icpProfileId: string | null): string {
    if (!icpProfileId) return "No ICP on record";
    return icpProfiles.find((p) => p.id === icpProfileId)?.name ?? "Unknown ICP";
  }

  async function toggleDetail(organizationId: string) {
    if (expandedId === organizationId) {
      setExpandedId(null);
      setDetail(null);
      return;
    }
    setExpandedId(organizationId);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(true);
    try {
      const res = await api.get<QualifiedLeadDetail>(`${P}/qualified-leads/${organizationId}/detail`);
      setDetail(res);
    } catch (err) {
      setDetailError(err instanceof ApiError ? err.message : "Could not load this prospect's full detail.");
    } finally {
      setDetailLoading(false);
    }
  }

  async function handlePromote(organizationId: string) {
    setPromoteError(null);
    setPromotingId(organizationId);
    try {
      await api.post(`${P}/discovered-organizations/${organizationId}/promote-to-lead`);
      setPromotedIds((prev) => new Set(prev).add(organizationId));
      await reloadQueue();
    } catch (err) {
      setPromoteError(err instanceof ApiError ? err.message : "Could not promote this qualified lead to the CRM.");
    } finally {
      setPromotingId(null);
    }
  }

  return (
    <Layout
      crumbs={moduleCrumbs(tenantId, projectId, "qualified-leads")}
      secondaryNav={<WorkspaceTabs items={acquisitionTabs(tenantId, projectId)} activeId="qualified-leads" />}
    >
      <PageHeader guideId="qualified-leads" tenantId={tenantId} projectId={projectId} />

      <div className="flex flex-col gap-6 p-6">
        {overviewSource.status === "error" ? (
          <ErrorState compact message={overviewSource.message} />
        ) : (
          <StatGrid>
            <StatCard label="Companies discovered" value={overview?.companiesDiscovered ?? null} loading={overviewSource.status === "loading"} icon={<Globe />} />
            <StatCard
              label="Companies verified"
              value={overview?.companiesVerified ?? null}
              help={overview ? `${overview.companiesPendingVerification} pending · ${overview.companiesNeedingReview} need review` : undefined}
              loading={overviewSource.status === "loading"}
              icon={<ShieldCheck />}
            />
            <StatCard label="Decision-makers identified" value={overview?.decisionMakersIdentified ?? null} loading={overviewSource.status === "loading"} icon={<Users />} />
            <StatCard
              label="Qualified leads"
              value={overview?.qualifiedLeads ?? null}
              help={overview ? `${overview.disqualifiedLeads} disqualified · ${overview.promotedLeads} promoted` : undefined}
              loading={overviewSource.status === "loading"}
              icon={<CheckCircle2 />}
            />
          </StatGrid>
        )}

        {overview ? (
          <Card>
            <CardHeader>
              <CardTitle>Provider health</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-wrap gap-3">
              {Object.entries(overview.providerHealth).map(([provider, status]) => (
                <Badge key={provider} tone={status === "configured" ? "success" : "neutral"}>
                  {provider}: {status === "configured" ? "configured" : "not configured"}
                </Badge>
              ))}
              {overview.lastRun ? (
                <span className="text-caption text-muted-foreground">
                  Last run: {overview.lastRun.status} — {overview.lastRun.organizations_discovered} discovered,{" "}
                  {overview.lastRun.organizations_qualified} qualified
                  {overview.lastRun.completed_at ? ` (${new Date(overview.lastRun.completed_at).toLocaleString()})` : ""}
                </span>
              ) : (
                <span className="text-caption text-muted-foreground">No automated run has completed yet.</span>
              )}
            </CardContent>
          </Card>
        ) : null}

        <p className="text-body-sm text-muted-foreground">
          A row only appears under "Qualified" when all three of the backend's real requirements passed: the
          company was independently verified with a real domain, a relevant decision-maker was found, and a usable
          verified contact (email or phone) exists. This is a strict pass/fail gate — a different concept from the
          separate 0–100 lead-fit score shown on Lead Discovery.
        </p>

        <Tabs value={statusFilter} onValueChange={(v) => setStatusFilter(v as QualifiedLeadStatus)}>
          <TabsList>
            {TABS.map((t) => (
              <TabsTrigger key={t.key} value={t.key}>
                {t.label}
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent value={statusFilter}>
            {promoteError ? <ErrorState compact message={promoteError} className="mb-3" /> : null}
            {queueSource.status === "loading" ? (
              <SkeletonCards count={3} />
            ) : queueSource.status === "error" ? (
              <ErrorState message={queueSource.message} onRetry={reloadQueue} />
            ) : !queue || queue.length === 0 ? (
              <EmptyState
                title={`No ${statusFilter} companies yet`}
                description="Run Prospect Discovery to find and qualify real companies against your approved ICP."
                action={
                  <Link to={`${P}/lead-generation`}>
                    <Button variant="secondary">Go to Lead Discovery</Button>
                  </Link>
                }
              />
            ) : (
              <div className="flex flex-col gap-3">
                {queue.map((row) => {
                  const isExpanded = expandedId === row.organization_id;
                  const justPromoted = promotedIds.has(row.organization_id);
                  return (
                    <Card key={row.id}>
                      <CardContent className="flex flex-col gap-3 py-4">
                        <div className="flex items-start justify-between gap-3">
                          <div>
                            <p className="font-heading text-title-sm font-semibold">{row.organization_name}</p>
                            {row.organization_domain ? (
                              <p className="text-body-sm text-muted-foreground">{row.organization_domain}</p>
                            ) : (
                              <p className="text-body-sm text-muted-foreground">No domain on file</p>
                            )}
                            <p className="text-caption text-muted-foreground">ICP: {icpName(row.icp_profile_id)}</p>
                          </div>
                          <Badge tone={STATUS_TONE[row.status] ?? "neutral"}>{row.status}</Badge>
                        </div>
                        <div className="flex flex-col gap-1.5">
                          <CheckRow label="Verified company" passed={row.company_verified} reason={row.company_reason} />
                          <CheckRow label="Decision-maker" passed={row.decision_maker_found} reason={row.decision_maker_reason} />
                          <CheckRow label="Usable contact" passed={row.contact_usable} reason={row.contact_reason} />
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                          <span className="text-caption text-muted-foreground">
                            Evaluated {new Date(row.evaluated_at).toLocaleString()}
                          </span>
                          <div className="flex items-center gap-2">
                            <Button variant="secondary" size="sm" onClick={() => toggleDetail(row.organization_id)}>
                              {isExpanded ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
                              {isExpanded ? "Hide detail" : "View detail"}
                            </Button>
                            <Button
                              size="sm"
                              disabled={row.status !== "qualified" || promotingId === row.organization_id || justPromoted}
                              loading={promotingId === row.organization_id}
                              title={row.status !== "qualified" ? "Only fully qualified leads can be promoted" : undefined}
                              onClick={() => handlePromote(row.organization_id)}
                            >
                              {justPromoted ? "Promoted" : "Promote to CRM"}
                            </Button>
                          </div>
                        </div>

                        {isExpanded ? (
                          <div className="mt-2 flex flex-col gap-4 border-t border-border pt-3">
                            {detailError ? (
                              <ErrorState compact message={detailError} />
                            ) : detailLoading ? (
                              <SkeletonCards count={1} />
                            ) : detail ? (
                              <>
                                <div>
                                  <p className="mb-1 text-caption font-semibold tracking-wide text-muted-foreground uppercase">
                                    Decision-maker(s)
                                  </p>
                                  {detail.decisionMakers && detail.decisionMakers.contacts.length > 0 ? (
                                    <ul className="list-disc pl-5 text-body-sm">
                                      {detail.decisionMakers.contacts.map((c, i) => (
                                        <li key={i}>
                                          {c.name} — {c.title ?? "no title on file"} ({c.sourceConfidence})
                                        </li>
                                      ))}
                                    </ul>
                                  ) : (
                                    <p className="text-body-sm text-muted-foreground">No decision-maker candidates on file.</p>
                                  )}
                                </div>
                                <div>
                                  <p className="mb-1 text-caption font-semibold tracking-wide text-muted-foreground uppercase">
                                    Verified business contact
                                  </p>
                                  {detail.contacts.length > 0 ? (
                                    <ul className="list-disc pl-5 text-body-sm">
                                      {detail.contacts.map((c) => (
                                        <li key={c.id}>
                                          {c.email ?? "no email on file"} {c.phone ? `/ ${c.phone}` : ""} —{" "}
                                          <Badge tone={c.verification_status === "verified" ? "success" : "neutral"}>
                                            {c.verification_status}
                                          </Badge>
                                        </li>
                                      ))}
                                    </ul>
                                  ) : (
                                    <p className="text-body-sm text-muted-foreground">No discovered contacts on file.</p>
                                  )}
                                </div>
                                <div>
                                  <p className="mb-1 text-caption font-semibold tracking-wide text-muted-foreground uppercase">
                                    Company verification evidence
                                  </p>
                                  {detail.latestVerification ? (
                                    <p className="text-body-sm">
                                      <Badge tone={detail.latestVerification.status === "verified" ? "success" : "neutral"}>
                                        {detail.latestVerification.status}
                                      </Badge>{" "}
                                      {detail.latestVerification.reason}
                                    </p>
                                  ) : (
                                    <p className="text-body-sm text-muted-foreground">No company verification attempt on file yet.</p>
                                  )}
                                </div>
                                <div>
                                  <p className="mb-1 text-caption font-semibold tracking-wide text-muted-foreground uppercase">
                                    ICP match evidence
                                  </p>
                                  {detail.icpScores.length > 0 ? (
                                    <ul className="list-disc pl-5 text-body-sm">
                                      {detail.icpScores.map((s) => (
                                        <li key={s.id}>
                                          {s.icp_profile_name}: {s.score}/100
                                        </li>
                                      ))}
                                    </ul>
                                  ) : (
                                    <p className="text-body-sm text-muted-foreground">No ICP fit score computed yet.</p>
                                  )}
                                </div>
                              </>
                            ) : null}
                          </div>
                        ) : null}
                      </CardContent>
                    </Card>
                  );
                })}
              </div>
            )}
          </TabsContent>
        </Tabs>
      </div>
    </Layout>
  );
}
