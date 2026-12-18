// Compact horizontal "Discovery Pipeline Visualization" — real per-stage
// counts straight off GET .../discovery-automation/overview, nothing
// computed beyond that. Deliberately NEVER renders a conversion-rate
// percentage between stages: discovered/verified/decision-makers/contacts/
// qualified/promoted are independent counts (e.g. "qualified" isn't a strict
// subset that funneled down from "contacts verified" in lockstep), so a
// naive stage[i]/stage[i-1] ratio would misrepresent the real pipeline as
// spec Phase 3 explicitly warns against.
import { ChevronRight } from "lucide-react";
import { Card } from "../../ui/Card";
import { Badge } from "../../ui/Badge";
import { Skeleton } from "../../ui/Skeleton";
import { cn } from "../../ui/cn";
import type { DiscoveryAutomationOverview } from "../../api/types";

export function DiscoveryPipeline({ overview, loading }: { overview: DiscoveryAutomationOverview | null; loading: boolean }) {
  const stages = overview
    ? [
        { label: "Discovered", value: overview.companiesDiscovered },
        { label: "Verified", value: overview.companiesVerified },
        { label: "Decision-makers", value: overview.decisionMakersIdentified },
        { label: "Contacts verified", value: overview.contactsVerified },
        { label: "Qualified", value: overview.qualifiedLeads },
        { label: "Promoted to CRM", value: overview.promotedLeads },
      ]
    : [];

  // The single largest real count-drop between adjacent stages — shown as
  // "stage to watch", not a rate. Only computed once real numbers exist, and
  // only when there's an actual decrease to point at (an increase, e.g.
  // decision-makers counted per-organization exceeding companiesVerified,
  // is honestly not a bottleneck and isn't flagged as one).
  let watchIndex = -1;
  if (stages.length > 1) {
    let biggestDrop = 0;
    stages.forEach((s, i) => {
      if (i === 0) return;
      const drop = stages[i - 1].value - s.value;
      if (drop > biggestDrop) {
        biggestDrop = drop;
        watchIndex = i;
      }
    });
  }

  return (
    <Card className="p-4">
      {loading || !overview ? (
        <Skeleton className="h-16 w-full" />
      ) : (
        <div className="flex flex-wrap items-stretch gap-2 overflow-x-auto">
          {stages.map((s, i) => (
            <div key={s.label} className="flex items-stretch gap-2">
              <div
                className={cn(
                  "flex min-w-32 flex-col gap-1 rounded-control border border-border bg-surface-muted px-3 py-2",
                  i === watchIndex && "border-warning/50 bg-warning-bg",
                )}
              >
                <span className="font-heading text-title-sm font-semibold tabular-nums text-foreground">{s.value}</span>
                <span className="text-caption text-muted-foreground">{s.label}</span>
                {i === watchIndex ? (
                  <Badge tone="warning" className="w-fit">
                    Stage to watch
                  </Badge>
                ) : null}
              </div>
              {i < stages.length - 1 ? (
                <ChevronRight className="my-auto size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
              ) : null}
            </div>
          ))}
        </div>
      )}
      <p className="mt-3 mb-0 text-caption text-muted-foreground">
        Informational only — each stage is an independent real count, not a conversion funnel. This never replaces the
        real qualification logic in the table below.
      </p>
    </Card>
  );
}
