import { Card, CardContent, CardHeader, CardTitle, EmptyState } from "../../ui";

export interface FunnelStep {
  label: string;
  count: number;
}

/**
 * Proportional-width funnel bars + real stage-to-stage drop-off
 * percentages, computed from whatever real stage counts the caller passes
 * in -- never assumes a specific 5-stage model. Each bar's width is
 * `count / firstStep.count`, so the shape itself is honest (a step that
 * barely dropped off looks almost as wide as the one before it).
 */
export function FunnelVisualization({ title, steps, scopeNote }: { title: string; steps: FunnelStep[]; scopeNote?: string }) {
  const maxCount = steps[0]?.count ?? 0;
  const allZero = steps.every((s) => s.count === 0);

  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between gap-2">
        <CardTitle>{title}</CardTitle>
        {scopeNote ? <span className="text-caption text-subtle-foreground">{scopeNote}</span> : null}
      </CardHeader>
      <CardContent>
        {steps.length === 0 || allZero ? (
          <EmptyState title="No data yet" description="This funnel will populate once real activity is recorded for this project." />
        ) : (
          <div className="flex flex-col gap-3">
            {steps.map((step, i) => {
              const prev = i > 0 ? steps[i - 1] : null;
              const widthPct = maxCount > 0 ? Math.max(4, Math.round((step.count / maxCount) * 100)) : 0;
              const dropoffPct = prev && prev.count > 0 ? Math.round(((prev.count - step.count) / prev.count) * 1000) / 10 : null;
              return (
                <div key={step.label} className="flex flex-col gap-1">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-body-sm font-medium text-foreground">{step.label}</span>
                    <span className="flex items-baseline gap-2 text-body-sm">
                      <span className="font-semibold tabular-nums text-foreground">{step.count.toLocaleString()}</span>
                      {dropoffPct !== null ? (
                        <span className="text-caption text-danger-fg">-{dropoffPct}%</span>
                      ) : null}
                    </span>
                  </div>
                  <div className="h-2.5 w-full overflow-hidden rounded-full bg-surface-sunken">
                    <div className="h-full rounded-full bg-primary" style={{ width: `${widthPct}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export default FunnelVisualization;
