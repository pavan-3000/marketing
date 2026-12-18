import { useState } from "react";
import { Area, AreaChart, ResponsiveContainer, Tooltip as RechartsTooltip, XAxis, YAxis } from "recharts";
import { Card, CardContent, CardHeader, CardTitle, EmptyState } from "../../ui";

export interface TimeSeriesPoint {
  date: string;
  [seriesKey: string]: string | number;
}

export interface TimeSeriesSeriesDef {
  key: string;
  label: string;
}

/**
 * Same recharts library/visual approach as the existing
 * components/charts/LeadsTimeSeries.tsx and StatusBarChart.tsx (no new
 * charting dependency), restyled onto src/ui's Card and the brand-derived
 * `--color-primary` token (a tenant's own brand color, emerald green by
 * default) instead of the legacy hardcoded blue. When more than one series
 * is passed, a compact toggle lets the viewer switch between them -- never
 * rendered as a stacked/combined guess.
 */
export function TimeSeriesChart({
  title,
  data,
  series,
  emptyHint,
}: {
  title: string;
  data: TimeSeriesPoint[];
  series: TimeSeriesSeriesDef[];
  emptyHint?: string;
}) {
  const [activeKey, setActiveKey] = useState(series[0]?.key);
  const total = data.reduce((sum, d) => sum + (typeof d[activeKey] === "number" ? (d[activeKey] as number) : 0), 0);

  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between gap-2 border-b-0 pb-0">
        <CardTitle>{title}</CardTitle>
        {series.length > 1 ? (
          <div className="flex gap-1 rounded-control bg-surface-sunken p-0.5">
            {series.map((s) => (
              <button
                key={s.key}
                type="button"
                onClick={() => setActiveKey(s.key)}
                className={
                  "rounded-[6px] px-2.5 py-1 text-caption font-medium transition-colors " +
                  (activeKey === s.key ? "bg-surface text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground")
                }
                aria-pressed={activeKey === s.key}
              >
                {s.label}
              </button>
            ))}
          </div>
        ) : null}
      </CardHeader>
      <CardContent>
        {data.length === 0 || total === 0 ? (
          <EmptyState title="No data yet" description={emptyHint ?? "This chart will populate once real activity is recorded."} />
        ) : (
          <div style={{ height: 240 }}>
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={data} margin={{ top: 8, right: 16, bottom: 4, left: -16 }}>
                <defs>
                  <linearGradient id="analyticsTimeSeriesFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="var(--color-primary)" stopOpacity={0.3} />
                    <stop offset="100%" stopColor="var(--color-primary)" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <XAxis
                  dataKey="date"
                  tickFormatter={(value: string) => new Date(value).toLocaleDateString(undefined, { month: "short", day: "numeric" })}
                  tick={{ fill: "var(--color-muted-foreground)", fontSize: 11.5 }}
                  tickLine={false}
                  axisLine={false}
                  minTickGap={24}
                />
                <YAxis
                  allowDecimals={false}
                  tick={{ fill: "var(--color-muted-foreground)", fontSize: 11.5 }}
                  tickLine={false}
                  axisLine={false}
                  width={32}
                />
                <RechartsTooltip
                  cursor={{ stroke: "var(--color-border)" }}
                  contentStyle={{
                    background: "var(--color-surface)",
                    border: "1px solid var(--color-border)",
                    borderRadius: 8,
                    color: "var(--color-foreground)",
                    fontSize: 12.5,
                  }}
                  labelFormatter={(value: string) => new Date(value).toLocaleDateString()}
                  formatter={(value: number) => [`${value}`, series.find((s) => s.key === activeKey)?.label ?? activeKey]}
                />
                <Area
                  type="monotone"
                  dataKey={activeKey}
                  stroke="var(--color-primary)"
                  strokeWidth={2}
                  fill="url(#analyticsTimeSeriesFill)"
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export default TimeSeriesChart;
