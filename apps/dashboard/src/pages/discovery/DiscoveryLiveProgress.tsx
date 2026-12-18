import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Check, X, Loader2, CircleDashed, MinusCircle, TriangleAlert, RadioTower } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle, StatGrid, StatCard } from "../../ui/Card";
import { Badge } from "../../ui/Badge";
import { Button } from "../../ui/Button";
import { cn } from "../../ui/cn";
import type { DiscoveryRunProgressResponse, DiscoveryUiStageStatus } from "../../api/types";

function formatElapsed(ms: number): string {
  if (ms < 0) ms = 0;
  const totalSeconds = Math.floor(ms / 1000);
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

/** Translates a KNOWN, machine-categorized source failure into guidance a
 * business user can actually act on. Only covers categories discoveryRun.ts's
 * categorizeAttemptError() produces with a reasonably specific, well-understood
 * cause — anything else (including "error", the generic catch-all) falls
 * through to the raw provider error text rather than guessing a gloss for a
 * failure this code doesn't actually understand. */
function friendlySourceError(errorCategory: string | null, rawMessage: string | null): string | null {
  if (!rawMessage) return null;
  switch (errorCategory) {
    case "missing_geography":
      return "This source needs a location to search. Add one to this ICP's targeting in ICP Workspace, or rely on a different configured source.";
    case "not_configured":
      return "This source isn't connected yet — add its API key in Settings to enable it.";
    case "rate_limited":
      return "This source hit its rate limit and was skipped for now — it will be retried on the next run.";
    case "auth_error":
      return "This source rejected the configured credentials — check its API key in Settings.";
    case "banned":
      return "This source is temporarily blocking requests from this environment and was skipped.";
    default:
      return rawMessage;
  }
}

function useTicker(active: boolean) {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setTick((t) => t + 1), 1000);
    return () => clearInterval(id);
  }, [active]);
}

const STAGE_ICON: Record<DiscoveryUiStageStatus, React.ReactNode> = {
  completed: <Check className="size-3.5" strokeWidth={3} aria-hidden="true" />,
  running: <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />,
  failed: <X className="size-3.5" strokeWidth={3} aria-hidden="true" />,
  skipped: <MinusCircle className="size-3.5" aria-hidden="true" />,
  waiting: <CircleDashed className="size-3.5" aria-hidden="true" />,
};

const STAGE_CIRCLE_CLASS: Record<DiscoveryUiStageStatus, string> = {
  completed: "border-primary bg-primary text-primary-foreground",
  running: "border-primary-text bg-primary-soft text-primary-text",
  failed: "border-danger bg-danger-bg text-danger-fg",
  skipped: "border-border-strong bg-surface-sunken text-muted-foreground",
  waiting: "border-border-strong bg-surface text-muted-foreground",
};

const STAGE_STATUS_LABEL: Record<DiscoveryUiStageStatus, string> = {
  completed: "Completed",
  running: "Running",
  failed: "Failed",
  skipped: "Skipped",
  waiting: "Waiting",
};

function DiscoveryStageStepper({ stages }: { stages: DiscoveryRunProgressResponse["stages"] }) {
  return (
    <ol data-ui className="flex flex-col gap-3 font-sans sm:flex-row sm:gap-0" aria-label="Discovery pipeline stages">
      {stages.map((stage, i) => (
        <li key={stage.id} className="flex flex-1 items-start gap-3 sm:flex-col sm:gap-2" aria-current={stage.status === "running" ? "step" : undefined}>
          <div className="flex items-center gap-2 sm:w-full">
            <span
              className={cn(
                "flex size-7 shrink-0 items-center justify-center rounded-full border",
                STAGE_CIRCLE_CLASS[stage.status],
              )}
            >
              {STAGE_ICON[stage.status]}
            </span>
            {i < stages.length - 1 ? (
              <span
                className={cn(
                  "hidden h-px flex-1 sm:block",
                  stage.status === "completed" || stage.status === "failed" || stage.status === "skipped"
                    ? "bg-primary"
                    : "bg-border-strong",
                )}
                aria-hidden="true"
              />
            ) : null}
          </div>
          <div className="flex flex-col sm:pr-4">
            <span className="text-body font-medium text-foreground">{stage.label}</span>
            <span className="text-caption text-muted-foreground">
              {STAGE_STATUS_LABEL[stage.status]}
              {stage.succeeded > 0 || stage.failed > 0 || stage.skipped > 0
                ? ` · ${stage.succeeded + stage.failed + stage.skipped} processed`
                : ""}
            </span>
          </div>
        </li>
      ))}
    </ol>
  );
}

const STATUS_BADGE_TONE: Record<string, "neutral" | "info" | "success" | "warning" | "danger" | "brand" | "outline"> = {
  pending: "outline",
  running: "info",
  completed: "success",
  partial: "warning",
  failed: "danger",
  cancelled: "neutral",
};

export function DiscoveryLiveProgress({
  tenantId,
  projectId,
  progress,
  loading,
  reconnectError,
  onRunAgain,
  runningAgain,
}: {
  tenantId: string | undefined;
  projectId: string | undefined;
  progress: DiscoveryRunProgressResponse | null;
  loading: boolean;
  reconnectError: string | null;
  onRunAgain: () => void;
  runningAgain: boolean;
}) {
  const run = progress?.run;
  const isRunning = run?.status === "running" || run?.status === "pending";
  useTicker(isRunning);

  if (loading && !progress) {
    return (
      <Card id="live-discovery">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <RadioTower className="size-4 text-primary-text" aria-hidden="true" />
            Live Discovery
          </CardTitle>
        </CardHeader>
        <CardContent>
          <p className="m-0 text-body-sm text-muted-foreground">Loading the latest discovery run…</p>
        </CardContent>
      </Card>
    );
  }

  if (!progress || !run) return null;

  const elapsedMs = run.startedAt ? (run.completedAt ? new Date(run.completedAt) : new Date()).getTime() - new Date(run.startedAt).getTime() : 0;
  const activeSource = progress.sources[0] ?? null;
  const terminal = run.status === "completed" || run.status === "failed" || run.status === "partial" || run.status === "cancelled";

  return (
    <Card id="live-discovery">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2">
            <RadioTower className="size-4 text-primary-text" aria-hidden="true" />
            Live Discovery
            <Badge tone={STATUS_BADGE_TONE[run.status] ?? "neutral"}>{run.status}</Badge>
          </CardTitle>
          {run.startedAt ? (
            <span className="text-caption text-muted-foreground">
              Started {new Date(run.startedAt).toLocaleTimeString()} · Elapsed {formatElapsed(elapsedMs)}
            </span>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-body-sm text-muted-foreground">
          <span>ICP: {run.icpProfileName ?? "Not specified"}</span>
          <span>
            Active source: {activeSource ? `${activeSource.sourceName} (${activeSource.status})` : "None recorded yet"}
          </span>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {progress.stale ? (
          <div className="flex items-center gap-2 rounded-control border border-warning/30 bg-warning-bg px-3 py-2 text-body-sm text-warning-fg">
            <TriangleAlert className="size-4 shrink-0" aria-hidden="true" />
            No recent progress — checking worker status. This run has not reported activity in a while.
          </div>
        ) : null}
        {reconnectError ? (
          <div className="rounded-control border border-border-strong bg-surface-sunken px-3 py-2 text-body-sm text-muted-foreground">
            Reconnecting to live progress… ({reconnectError})
          </div>
        ) : null}
        {run.errorMessage ? (
          <div className="rounded-control border border-danger/30 bg-danger-bg px-3 py-2 text-body-sm text-danger-fg">{run.errorMessage}</div>
        ) : null}

        <DiscoveryStageStepper stages={progress.stages} />

        <StatGrid className="grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          <StatCard label="Organizations discovered" value={progress.counters.organizationsDiscovered} />
          <StatCard label="Companies verified" value={progress.counters.companiesVerified} />
          <StatCard label="Companies needing review" value={progress.counters.companiesNeedingReview} />
          <StatCard label="Decision-makers identified" value={progress.counters.decisionMakersIdentified} />
          <StatCard label="Relevant decision-makers" value={progress.counters.relevantDecisionMakers} />
          <StatCard label="Contacts verified" value={progress.counters.contactsVerified} />
          <StatCard label="Qualified leads" value={progress.counters.qualifiedLeads} />
        </StatGrid>

        {progress.sources.length > 0 ? (
          <div>
            <p className="m-0 mb-1.5 text-caption font-semibold tracking-wide text-muted-foreground uppercase">Source activity</p>
            <ul className="m-0 flex flex-col gap-1.5">
              {progress.sources.map((s, i) => (
                <li key={i} className="flex flex-wrap items-center gap-2 text-body-sm text-foreground">
                  <Badge tone={s.status === "succeeded" ? "success" : s.status === "failed" ? "danger" : "neutral"}>
                    {s.status}
                  </Badge>
                  <span className="font-medium">{s.sourceName}</span>
                  {s.durationMs !== null ? <span className="text-caption text-muted-foreground">{(s.durationMs / 1000).toFixed(1)}s</span> : null}
                  {s.errorMessage ? (
                    <span className="text-caption text-danger-fg">{friendlySourceError(s.errorCategory, s.errorMessage)}</span>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {progress.activity.length > 0 ? (
          <div>
            <p className="m-0 mb-1.5 text-caption font-semibold tracking-wide text-muted-foreground uppercase">Activity</p>
            <ul className="m-0 flex max-h-56 flex-col gap-1 overflow-y-auto pr-1 text-body-sm text-foreground">
              {progress.activity.map((e, i) => (
                <li key={i} className="flex items-baseline gap-2 border-b border-border/50 py-1 last:border-0">
                  <span className="shrink-0 text-caption text-muted-foreground">{new Date(e.timestamp).toLocaleTimeString()}</span>
                  <span>{e.message}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {terminal ? (
          <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
            <span className="text-body-sm font-medium text-foreground">
              {run.status === "completed"
                ? progress.counters.organizationsDiscovered === 0
                  ? "Run completed — no organizations found this time."
                  : "Run completed."
                : run.status === "partial"
                  ? "Run partially completed."
                  : "Run failed."}
            </span>
            {tenantId && projectId ? (
              <Button variant="secondary" size="sm" asChild>
                <Link to={`/tenants/${tenantId}/projects/${projectId}/discovery`}>View discovered organizations</Link>
              </Button>
            ) : null}
            {tenantId && projectId ? (
              <Button variant="secondary" size="sm" asChild>
                <Link to={`/tenants/${tenantId}/projects/${projectId}/qualified-leads`}>View qualified leads</Link>
              </Button>
            ) : null}
            <Button size="sm" onClick={onRunAgain} loading={runningAgain}>
              Run discovery again
            </Button>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
