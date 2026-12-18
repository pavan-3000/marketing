import { useCallback, useEffect, useMemo, useState } from "react";
import { Card, CardHeader, CardTitle, CardContent } from "../../ui/Card";
import { Button } from "../../ui/Button";
import { Input } from "../../ui/Input";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from "../../ui/Select";
import { EmptyState } from "../../ui/EmptyState";
import { Badge } from "../../components/Badge";
import { ErrorBanner } from "../../components/ErrorBanner";
import { api, ApiError } from "../../api/client";
import type { PriorityQueueLead, PriorityQueueResponse } from "../../api/types";
import type { SalesConversionData } from "./useSalesConversionData";

/**
 * Growth Journey Stage 9 spec sections 4 + 7 ("Qualified leads ready for
 * sales"). This reuses the exact same real, already-scored+qualified lead
 * list CreateDealDialog already loads (GET .../priority-queue?status=
 * qualified — apps/api/src/lib/leadScore.ts's scoring + qualification,
 * not a reinvented rule), but surfaces it as its own compact, filterable
 * section near the Kanban rather than burying it inside the dialog's
 * picker — per the spec's explicit ask for a visible "reason qualified /
 * latest outreach activity / Create Deal" list.
 *
 * Duplicate-prevention: a qualified lead that already has a non-terminal
 * deal is excluded from this list (its conversion already happened; it
 * stays visible, with full history, on the Kanban/Pipeline itself) —
 * mirrors CreateDealDialog's own "existingOpenDeal" check so this section
 * and that dialog never disagree about what's still "unconverted".
 *
 * "Latest outreach activity" / "response status" are read honestly: the
 * priority-queue endpoint returns score.whySummary (a real signal: scoring
 * reasons) and source/sourceConfidence (real outreach/campaign
 * attribution signal), but does NOT return a message/reply timeline — so
 * this component says "not tracked here — open the lead for full
 * activity" rather than fabricating a reply count or classification label
 * no endpoint actually returns.
 */
export function QualifiedLeadsSection({
  tenantId,
  projectId,
  data,
  onCreateDealForLead,
}: {
  tenantId: string | undefined;
  projectId: string | undefined;
  data: SalesConversionData;
  onCreateDealForLead: (leadId: string) => void;
}) {
  const [leads, setLeads] = useState<PriorityQueueLead[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [sourceFilter, setSourceFilter] = useState<string>("all");
  const [sort, setSort] = useState<"score" | "recent">("score");

  const load = useCallback(async () => {
    if (!tenantId || !projectId) return;
    try {
      const res = await api.get<PriorityQueueResponse>(
        `/tenants/${tenantId}/projects/${projectId}/priority-queue?status=qualified&pageSize=100`,
      );
      setLeads(res.leads);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load qualified leads.");
    }
  }, [tenantId, projectId]);

  useEffect(() => {
    load();
  }, [load]);

  // Leads that already converted to an open (non-terminal) deal are
  // removed from the "ready for sales" list — their history stays on the
  // deal/Kanban card itself, this section only tracks what is still
  // unconverted (spec section 7: "after creating a deal, remove that lead
  // from the unconverted list while preserving history").
  const leadIdsWithOpenDeal = useMemo(
    () => new Set((data.deals ?? []).filter((d) => d.stage !== "won" && d.stage !== "lost").map((d) => d.lead_id)),
    [data.deals],
  );

  const sources = useMemo(() => {
    const set = new Set<string>();
    for (const l of leads ?? []) set.add(l.source);
    return Array.from(set).sort();
  }, [leads]);

  const filtered = useMemo(() => {
    let list = (leads ?? []).filter((l) => !leadIdsWithOpenDeal.has(l.id));
    if (sourceFilter !== "all") list = list.filter((l) => l.source === sourceFilter);
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      list = list.filter(
        (l) =>
          (l.name ?? "").toLowerCase().includes(q) ||
          (l.email ?? "").toLowerCase().includes(q) ||
          (l.company ?? "").toLowerCase().includes(q),
      );
    }
    list = [...list].sort((a, b) => {
      if (sort === "score") return (b.score?.totalScore ?? 0) - (a.score?.totalScore ?? 0);
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });
    return list;
  }, [leads, leadIdsWithOpenDeal, sourceFilter, search, sort]);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Qualified leads ready for sales</CardTitle>
        <p className="muted m-0 text-xs">
          Leads marked qualified or scored high enough by lead scoring, not yet converted into an open deal.
        </p>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <ErrorBanner message={loadError} />
        <div className="flex flex-wrap items-center gap-2">
          <Input
            placeholder="Search name, email, company..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="max-w-xs"
          />
          <Select value={sourceFilter} onValueChange={setSourceFilter}>
            <SelectTrigger className="w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All sources</SelectItem>
              {sources.map((s) => (
                <SelectItem key={s} value={s}>
                  {s}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={sort} onValueChange={(v) => setSort(v as "score" | "recent")}>
            <SelectTrigger className="w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="score">Sort: Highest score</SelectItem>
              <SelectItem value="recent">Sort: Most recent</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {leads === null ? (
          <p className="muted text-xs">Loading...</p>
        ) : filtered.length === 0 ? (
          <EmptyState
            title="No unconverted qualified leads"
            description="Every qualified lead already has an open deal, or none have been qualified yet."
          />
        ) : (
          <div className="flex flex-col gap-2">
            {filtered.map((lead) => (
              <div
                key={lead.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border bg-surface p-2 text-xs"
              >
                <div className="flex flex-col gap-0.5">
                  <strong>{lead.name ?? lead.email ?? "Unnamed lead"}</strong>
                  <span className="muted">
                    {lead.company ?? "No company"} · Source: {lead.source}
                    {lead.sourceConfidence ? ` (${lead.sourceConfidence})` : ""}
                  </span>
                  {lead.score ? (
                    <span className="muted">
                      Score {lead.score.totalScore}/100 — {lead.score.whySummary ?? "qualification reason not recorded"}
                    </span>
                  ) : (
                    <span className="muted">Not yet scored — qualified by status only.</span>
                  )}
                  <span className="muted">Latest outreach activity: not tracked by this endpoint — open the lead for full history.</span>
                </div>
                <div className="flex items-center gap-2">
                  <Badge tone="neutral">{lead.status}</Badge>
                  <Button size="sm" onClick={() => onCreateDealForLead(lead.id)}>
                    Create deal
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
