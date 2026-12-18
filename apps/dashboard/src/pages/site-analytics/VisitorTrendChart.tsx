import { Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { EmptyState } from "../../ui";

export interface VisitorTrendPoint {
  date: string;
  sessions: number;
  pageviews: number;
}

// Real, day-bucketed (UTC) sessions + pageviews over the selected period —
// straight from GET .../site-analytics's visitorTrends field
// (apps/api/src/lib/siteAnalytics.ts). Two series -> both get a visible
// legend (never color-alone identity) and a fixed color assignment (sessions
// first/primary, pageviews second) that never changes when data is empty.
const SESSIONS_COLOR = "#3987e5";
const PAGEVIEWS_COLOR = "#8a5cf6";

export function VisitorTrendChart({ data }: { data: VisitorTrendPoint[] }) {
  const hasData = data.some((d) => d.sessions > 0 || d.pageviews > 0);

  if (!hasData) {
    return <EmptyState title="No visitor trend data yet" description="This chart fills in once real visits start arriving." />;
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-4 text-body-sm">
        <span className="flex items-center gap-1.5 text-foreground">
          <span className="inline-block size-2.5 rounded-full" style={{ background: SESSIONS_COLOR }} aria-hidden="true" />
          Sessions
        </span>
        <span className="flex items-center gap-1.5 text-foreground">
          <span className="inline-block size-2.5 rounded-full" style={{ background: PAGEVIEWS_COLOR }} aria-hidden="true" />
          Pageviews
        </span>
      </div>
      <div style={{ height: 220 }}>
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={data} margin={{ top: 8, right: 16, bottom: 4, left: -16 }}>
            <XAxis
              dataKey="date"
              tickFormatter={(value: string) => new Date(value).toLocaleDateString(undefined, { month: "short", day: "numeric" })}
              tick={{ fill: "var(--color-muted-foreground)", fontSize: 11.5 }}
              tickLine={false}
              axisLine={false}
              minTickGap={24}
            />
            <YAxis allowDecimals={false} tick={{ fill: "var(--color-muted-foreground)", fontSize: 11.5 }} tickLine={false} axisLine={false} width={32} />
            <Tooltip
              cursor={{ stroke: "var(--color-border)" }}
              contentStyle={{
                background: "var(--color-surface)",
                border: "1px solid var(--color-border)",
                borderRadius: 8,
                fontSize: 12.5,
              }}
              labelFormatter={(value: string) => new Date(value).toLocaleDateString()}
            />
            <Line type="monotone" dataKey="sessions" name="Sessions" stroke={SESSIONS_COLOR} strokeWidth={2} dot={false} />
            <Line type="monotone" dataKey="pageviews" name="Pageviews" stroke={PAGEVIEWS_COLOR} strokeWidth={2} dot={false} />
          </LineChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}
