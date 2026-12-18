import { Card, CardContent, CardHeader, CardTitle, EmptyState } from "../../ui";

export interface CohortWeekRetention {
  weekOffset: number;
  activeVisitors: number;
  retentionRate: number;
}

export interface CohortRow {
  cohortWeekStart: string;
  cohortSize: number;
  weeks: CohortWeekRetention[];
}

/**
 * Week-over-week cohort retention heatmap. Each cell's background opacity is
 * proportional to its own real retention rate (0 = transparent, 1 = full
 * `--color-primary` tint) -- a visual aid only, the real percentage is
 * always printed in the cell too, never color-only.
 */
export function CohortRetentionTable({ title, cohorts }: { title: string; cohorts: CohortRow[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent>
        {cohorts.length === 0 ? (
          <EmptyState title="Not enough history yet" description="This table will populate once there's enough session history to track week-over-week retention." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-body-sm">
              <thead>
                <tr>
                  <th className="border-b border-border px-3 py-2 text-left font-medium text-muted-foreground">Cohort week</th>
                  <th className="border-b border-border px-3 py-2 text-right font-medium text-muted-foreground">Visitors</th>
                  {cohorts[0].weeks.map((w) => (
                    <th key={w.weekOffset} className="border-b border-border px-3 py-2 text-right font-medium text-muted-foreground">
                      Week {w.weekOffset}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {cohorts.map((cohort) => (
                  <tr key={cohort.cohortWeekStart}>
                    <td className="whitespace-nowrap border-b border-border px-3 py-2 text-foreground">
                      {new Date(cohort.cohortWeekStart).toLocaleDateString()}
                    </td>
                    <td className="border-b border-border px-3 py-2 text-right tabular-nums text-foreground">{cohort.cohortSize}</td>
                    {cohort.weeks.map((w) => (
                      <td
                        key={w.weekOffset}
                        className="border-b border-border px-3 py-2 text-right tabular-nums text-foreground"
                        style={{ backgroundColor: `color-mix(in srgb, var(--color-primary) ${Math.round(w.retentionRate * 60)}%, transparent)` }}
                      >
                        {Math.round(w.retentionRate * 1000) / 10}%
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export default CohortRetentionTable;
