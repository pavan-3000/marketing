import { Line, LineChart, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { EmptyState } from "../../ui";
import type { CampaignPerformanceTimeseriesPoint } from "../../api/types";

// Visitors -> leads -> conversions, a date-bucketed real time series from
// GET .../campaigns/performance (apps/api/src/lib/campaignPerformance.ts —
// visitors are real landing_page_events(page_view) rows, leads/conversions
// are real campaign-linked `leads` rows). Same chart library (recharts) and
// visual language as LeadsTimeSeries/StatusBarChart — no new dependency.
// Three series on one shared count axis (never a dual-axis chart); a fixed,
// colorblind-safe categorical order (Okabe-Ito blue/orange/green), never
// cycled or reused for a 4th series. Renders the real EmptyState when every
// series is zero across the whole range, never a fabricated trend line.
const SERIES = [
  { key: "visitors" as const, label: "Visitors", color: "#0072B2" },
  { key: "leads" as const, label: "Leads", color: "#E69F00" },
  { key: "conversions" as const, label: "Conversions", color: "#009E73" },
];

export function CampaignPerformanceChart({ data }: { data: CampaignPerformanceTimeseriesPoint[] }) {
  const total = data.reduce((sum, d) => sum + d.visitors + d.leads + d.conversions, 0);

  if (total === 0) {
    return (
      <EmptyState
        title="No campaign activity yet"
        description="This chart will populate once a campaign-linked landing page gets real visitors."
      />
    );
  }

  return (
    <div style={{ height: 260 }}>
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={data} margin={{ top: 8, right: 16, bottom: 4, left: -16 }}>
          <XAxis
            dataKey="date"
            tickFormatter={(value: string) => new Date(value).toLocaleDateString(undefined, { month: "short", day: "numeric" })}
            tick={{ fill: "var(--muted)", fontSize: 11.5 }}
            tickLine={false}
            axisLine={false}
            minTickGap={24}
          />
          <YAxis allowDecimals={false} tick={{ fill: "var(--muted)", fontSize: 11.5 }} tickLine={false} axisLine={false} width={32} />
          <Tooltip
            cursor={{ stroke: "var(--border)" }}
            contentStyle={{
              background: "var(--bg-elevated)",
              border: "1px solid var(--border)",
              borderRadius: 8,
              color: "var(--text)",
              fontSize: 12.5,
            }}
            labelFormatter={(value: string) => new Date(value).toLocaleDateString()}
          />
          <Legend wrapperStyle={{ fontSize: 12.5, color: "var(--muted)" }} />
          {SERIES.map((s) => (
            <Line
              key={s.key}
              type="monotone"
              dataKey={s.key}
              name={s.label}
              stroke={s.color}
              strokeWidth={2}
              dot={false}
              activeDot={{ r: 4 }}
            />
          ))}
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
