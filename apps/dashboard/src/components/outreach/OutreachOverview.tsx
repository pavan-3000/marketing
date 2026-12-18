import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  Sparkles,
  Users,
  Send,
  Reply,
  ThumbsUp,
  CalendarCheck,
  Award,
  Rocket,
  ClipboardCheck,
  AlertCircle,
  Clock,
  History,
} from "lucide-react";
import { Card, CardContent, StatCard, StatGrid } from "../../ui/Card";
import { Badge } from "../../ui/Badge";
import { Button } from "../../ui/Button";
import { EmptyState } from "../../ui/EmptyState";
import { ErrorState } from "../../ui/ErrorState";
import { Collapsible } from "../../ui/Collapsible";
import { api, ApiError } from "../../api/client";
import type { Sequence } from "../../pages/FollowUpSequencesPage";
import { EnrollQualifiedProspectsDialog } from "./EnrollQualifiedProspectsDialog";

/**
 * Outreach & Client Acquisition — Overview (Sprint 1.5).
 *
 * Default landing view for the workspace. Reads only from real, already-
 * existing endpoints: GET .../sequences/funnel, .../needs-attention,
 * .../recent-activity (added alongside this component in
 * apps/api/src/routes/sequences.ts), plus the real Stage 5
 * GET .../qualified-leads (read-only — that file is owned by a concurrent
 * discovery workstream and is never modified here).
 *
 * Every number rendered here is either a real count from one of those
 * responses, or the literal string "Not tracked" when the backend itself
 * reports `trackable: false` for a stage — this component never invents a
 * zero or a placeholder chart.
 */

interface FunnelStage {
  key: string;
  label: string;
  count: number | null;
  conversionPct: number | null;
  trackable: boolean;
  definition: string;
  dataSource: string | null;
  partialSignal?: { label: string; count: number };
}

interface FunnelResponse {
  reportingPeriod: { since: string | null; until: string };
  countingBasis: string;
  attributionNote?: string;
  stages: FunnelStage[];
}

interface NeedsAttentionItem {
  type: string;
  title: string;
  reason: string;
  occurredAt: string | null;
  linkUrl: string;
  recordId: string;
}

interface ActivityRow {
  type: string;
  occurred_at: string;
  lead_id: string | null;
  lead_name: string | null;
  sequence_id: string | null;
  sequence_name: string | null;
  detail: string | null;
}

const ACTIVITY_LABEL: Record<string, string> = {
  enrolled: "Prospect enrolled",
  reply_received: "Reply received",
  meeting_booked: "Meeting booked",
  deal_created: "CRM deal created",
  deal_won: "CRM deal won",
  approval_decided: "Approval decided",
  task_created: "Follow-up task created",
};

function fmtDateTime(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString();
}

export function OutreachOverview({
  P,
  sequences,
  onSwitchToSequences,
}: {
  P: string;
  sequences: Sequence[] | null;
  onSwitchToSequences: () => void;
}) {
  const navigate = useNavigate();
  const [funnel, setFunnel] = useState<FunnelResponse | null>(null);
  const [needsAttention, setNeedsAttention] = useState<NeedsAttentionItem[] | null>(null);
  const [activity, setActivity] = useState<ActivityRow[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [enrollOpen, setEnrollOpen] = useState(false);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const [funnelRes, attentionRes, activityRes] = await Promise.all([
        api.get<FunnelResponse>(`${P}/sequences/funnel`),
        api.get<{ items: NeedsAttentionItem[] }>(`${P}/sequences/needs-attention`),
        api.get<{ activity: ActivityRow[] }>(`${P}/sequences/recent-activity?limit=30`),
      ]);
      setFunnel(funnelRes);
      setNeedsAttention(attentionRes.items);
      setActivity(activityRes.activity);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load the outreach overview.");
    }
  }, [P]);

  useEffect(() => {
    load();
  }, [load]);

  const stageByKey = useMemo(() => {
    const map: Record<string, FunnelStage> = {};
    for (const s of funnel?.stages ?? []) map[s.key] = s;
    return map;
  }, [funnel]);

  const activeSequenceCount = (sequences ?? []).filter((s) => s.status === "active").length;
  const lastActivityAt = activity && activity.length > 0 ? activity[0].occurred_at : null;

  function statValue(stage: FunnelStage | undefined): string | number {
    if (!stage) return "Not tracked";
    if (!stage.trackable || stage.count === null) return "Not tracked";
    return stage.count;
  }

  if (loadError) {
    return <ErrorState message={loadError} onRetry={load} compact />;
  }

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardContent className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-col gap-1">
            <p className="text-body-sm text-muted-foreground">
              Reporting period: all time (through {new Date().toLocaleDateString()}) · {activeSequenceCount} active sequence(s)
            </p>
            <p className="text-body-sm text-muted-foreground">
              Last activity: {lastActivityAt ? fmtDateTime(lastActivityAt) : "No activity recorded yet"}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={() => setEnrollOpen(true)}>
              <Users aria-hidden="true" />
              Enroll qualified prospects
            </Button>
          </div>
        </CardContent>
      </Card>

      <StatGrid>
        <StatCard label="Qualified prospects available" value={statValue(stageByKey.qualified_prospects)} icon={<Rocket />} />
        <StatCard label="Prospects enrolled" value={statValue(stageByKey.enrolled)} icon={<Users />} />
        <StatCard
          label="Messages / contact actions"
          value={statValue(stageByKey.contacted)}
          icon={<Send />}
          help={
            stageByKey.contacted?.partialSignal
              ? `${stageByKey.contacted.partialSignal.count} via call/LinkedIn tasks — email sends are not persisted`
              : undefined
          }
        />
        <StatCard label="Messages delivered" value={statValue(stageByKey.delivered)} icon={<ClipboardCheck />} help="No delivery-event log exists in this schema" />
        <StatCard label="Replies received (engaged)" value={statValue(stageByKey.engaged)} icon={<Reply />} />
        <StatCard label="Positive replies" value={statValue(stageByKey.positive_replies)} icon={<ThumbsUp />} />
        <StatCard label="Meetings booked" value={statValue(stageByKey.meetings_booked)} icon={<CalendarCheck />} />
        <StatCard label="Customers acquired" value={statValue(stageByKey.customers_acquired)} icon={<Award />} />
      </StatGrid>

      <Card>
        <CardContent className="flex flex-col gap-4 p-5">
          <div className="flex items-center justify-between">
            <h2 className="font-heading text-title-sm font-semibold text-foreground">Acquisition funnel</h2>
            <Badge tone="neutral">Counts unique prospects, not enrollments</Badge>
          </div>
          {funnel?.attributionNote ? (
            <p className="text-caption text-muted-foreground">{funnel.attributionNote}</p>
          ) : null}
          {funnel ? (
            <div className="flex flex-col gap-2">
              {funnel.stages.map((stage) => (
                <div key={stage.key} className="flex flex-col gap-1 rounded-control border border-border bg-surface-sunken p-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0 flex-1">
                    <p className="text-body-sm font-medium text-foreground">{stage.label}</p>
                    <p className="text-caption text-muted-foreground">{stage.definition}</p>
                    {stage.partialSignal ? (
                      <p className="text-caption text-subtle-foreground">
                        {stage.partialSignal.label}: {stage.partialSignal.count}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-3 sm:w-40 sm:justify-end">
                    <span className="font-heading text-title-sm font-semibold tabular-nums text-foreground">
                      {stage.trackable && stage.count !== null ? stage.count : "Not tracked"}
                    </span>
                    {stage.conversionPct !== null ? (
                      <Badge tone="info">{stage.conversionPct}% of enrolled</Badge>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-body-sm text-muted-foreground">Loading funnel…</p>
          )}
        </CardContent>
      </Card>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <Collapsible
          title={
            <span className="flex items-center gap-2 font-heading text-title-sm font-semibold text-foreground">
              <AlertCircle aria-hidden="true" className="size-4" /> Needs attention
            </span>
          }
          headerExtra={needsAttention ? <Badge tone={needsAttention.length > 0 ? "warning" : "neutral"}>{needsAttention.length}</Badge> : null}
          defaultOpen
        >
          {needsAttention === null ? (
            <p className="text-body-sm text-muted-foreground">Loading…</p>
          ) : needsAttention.length === 0 ? (
            <EmptyState title="Nothing needs attention right now" description="Pending approvals, overdue tasks and failed deliveries will show up here." icon={<ClipboardCheck />} />
          ) : (
            <div className="flex flex-col gap-2">
              {needsAttention.map((item) => (
                <button
                  key={`${item.type}-${item.recordId}`}
                  type="button"
                  onClick={() => navigate(`${P}${item.linkUrl}`)}
                  className="flex flex-col gap-0.5 rounded-control border border-border bg-surface-sunken p-3 text-left transition-colors hover:bg-surface-muted"
                >
                  <p className="text-body-sm font-medium text-foreground">{item.title}</p>
                  <p className="text-caption text-muted-foreground">{item.reason}</p>
                </button>
              ))}
            </div>
          )}
        </Collapsible>

        <Collapsible
          title={
            <span className="flex items-center gap-2 font-heading text-title-sm font-semibold text-foreground">
              <History aria-hidden="true" className="size-4" /> Recent activity
            </span>
          }
          defaultOpen
        >
          {activity === null ? (
            <p className="text-body-sm text-muted-foreground">Loading…</p>
          ) : activity.length === 0 ? (
            <EmptyState
              title="Your outreach sequences are ready. Enroll qualified prospects to start building customer relationships."
              description="Enrollments, replies, meetings and deals will appear here as they happen."
              action={
                <Button onClick={() => setEnrollOpen(true)}>
                  <Users aria-hidden="true" />
                  Enroll qualified prospects
                </Button>
              }
              icon={<Clock />}
            />
          ) : (
            <div className="flex flex-col gap-2">
              {activity.map((row, i) => (
                <div key={i} className="flex flex-col gap-0.5 rounded-control border border-border bg-surface-sunken p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone="neutral">{ACTIVITY_LABEL[row.type] ?? row.type}</Badge>
                    <span className="text-caption text-muted-foreground">{fmtDateTime(row.occurred_at)}</span>
                  </div>
                  <p className="text-body-sm text-foreground">
                    {row.lead_name ?? "—"}
                    {row.sequence_name ? ` · ${row.sequence_name}` : ""}
                    {row.detail ? ` · ${row.detail}` : ""}
                  </p>
                </div>
              ))}
            </div>
          )}
        </Collapsible>
      </div>

      {(sequences ?? []).length === 0 ? (
        <Card>
          <CardContent className="p-5">
            <EmptyState
              title="Your outreach sequences are ready. Enroll qualified prospects to start building customer relationships."
              description="Create a sequence, then enroll qualified prospects to begin."
              action={
                <Button onClick={onSwitchToSequences}>
                  <Sparkles aria-hidden="true" />
                  Create sequence
                </Button>
              }
            />
          </CardContent>
        </Card>
      ) : null}

      <EnrollQualifiedProspectsDialog
        open={enrollOpen}
        onOpenChange={setEnrollOpen}
        P={P}
        sequences={(sequences ?? []).filter((s) => s.status === "active")}
        onEnrolled={load}
      />
    </div>
  );
}
