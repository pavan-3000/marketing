import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { Area, AreaChart, Bar, BarChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { ArrowDownRight, ArrowRight, ArrowUpRight, Minus, RefreshCw } from "lucide-react";
import { cn } from "../../ui/cn";
import { Skeleton } from "../../ui/Skeleton";
import { formatPercent, type FunnelStage } from "./metrics";

/* ---------- Section shell ---------- */

export function Section({
  title,
  description,
  action,
  badge,
  children,
  className,
  bodyClassName,
}: {
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  badge?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <section data-ui className={cn("flex min-w-0 flex-col rounded-card border border-border bg-surface font-sans shadow-card", className)}>
      <header className="flex flex-wrap items-start justify-between gap-3 px-5 pt-5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-heading text-title-sm font-semibold text-foreground">{title}</h2>
            {badge}
          </div>
          {description ? <p className="mt-0.5 text-body-sm text-muted-foreground">{description}</p> : null}
        </div>
        {action}
      </header>
      <div className={cn("flex-1 px-5 pt-4 pb-5", bodyClassName)}>{children}</div>
    </section>
  );
}

export function SectionLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link
      to={to}
      className="focus-ring inline-flex items-center gap-1 rounded-[4px] text-body-sm font-medium whitespace-nowrap text-primary-text no-underline hover:underline"
    >
      {children}
      <ArrowRight className="size-3.5" aria-hidden="true" />
    </Link>
  );
}

/** Inline failure for one report, with retry. */
export function InlineError({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-control bg-danger-bg px-3 py-2.5 text-body-sm text-danger-fg">
      <span className="min-w-0">{message}</span>
      {onRetry ? (
        <button type="button" onClick={onRetry} className="focus-ring inline-flex items-center gap-1 rounded-[4px] font-medium">
          <RefreshCw className="size-3.5" aria-hidden="true" /> Retry
        </button>
      ) : null}
    </div>
  );
}

/** "No data yet" with a next step. */
export function Empty({ title = "No data yet", hint, action }: { title?: string; hint?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 rounded-control border border-dashed border-border-strong px-4 py-8 text-center">
      <p className="text-body font-medium text-foreground">{title}</p>
      {hint ? <p className="max-w-sm text-body-sm text-muted-foreground">{hint}</p> : null}
      {action ? <div className="mt-1">{action}</div> : null}
    </div>
  );
}

/* ---------- KPI card ---------- */

export function Change({ value, label = "vs previous period" }: { value: number | null; label?: string }) {
  if (value == null) return <span className="text-caption text-subtle-foreground">No comparison yet</span>;
  const flat = Math.abs(value) < 0.05;
  const up = value > 0;
  const Icon = flat ? Minus : up ? ArrowUpRight : ArrowDownRight;
  return (
    <span className="inline-flex items-center gap-1.5 text-caption">
      <span
        className={cn(
          "inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 font-semibold",
          flat ? "bg-neutral-bg text-neutral-fg" : up ? "bg-success-bg text-success-fg" : "bg-danger-bg text-danger-fg",
        )}
      >
        <Icon className="size-3" aria-hidden="true" />
        {formatPercent(Math.abs(value))}
      </span>
      <span className="text-subtle-foreground">{label}</span>
    </span>
  );
}

export function Sparkline({ data, id }: { data: number[]; id: string }) {
  const points = data.map((v, i) => ({ i, v }));
  return (
    <div className="hidden h-10 w-24 shrink-0 sm:block" aria-hidden="true">
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={points} margin={{ top: 2, right: 0, bottom: 2, left: 0 }}>
          <defs>
            <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--primary)" stopOpacity={0.35} />
              <stop offset="100%" stopColor="var(--primary)" stopOpacity={0} />
            </linearGradient>
          </defs>
          <Area type="monotone" dataKey="v" stroke="var(--primary)" strokeWidth={1.75} fill={`url(#${id})`} isAnimationActive={false} />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

export function KpiCard({
  label,
  icon,
  value,
  change,
  series,
  help,
  to,
  loading,
  error,
}: {
  label: string;
  icon: ReactNode;
  value: string | null;
  change?: number | null;
  series?: number[] | null;
  help?: ReactNode;
  to?: string;
  loading?: boolean;
  error?: boolean;
}) {
  const hasSeries = series && series.some((v) => v > 0);
  const body = (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-2 text-body-sm font-medium text-muted-foreground">
          <span className="grid size-7 place-items-center rounded-[6px] bg-primary-soft text-primary-text [&_svg]:size-3.5" aria-hidden="true">
            {icon}
          </span>
          {label}
        </span>
        {to ? <ArrowUpRight className="size-4 text-subtle-foreground opacity-0 transition-opacity group-hover:opacity-100" aria-hidden="true" /> : null}
      </div>
      <div className="mt-3 flex items-end justify-between gap-3">
        {loading ? (
          <Skeleton className="h-8 w-24" />
        ) : error ? (
          <span className="text-body text-danger-fg">Couldn't load</span>
        ) : value == null ? (
          <span className="text-body text-subtle-foreground">No data yet</span>
        ) : (
          <span className="font-heading text-[1.5rem] leading-none font-semibold tracking-tight text-foreground tabular-nums sm:text-[1.75rem]">{value}</span>
        )}
        {!loading && hasSeries ? <Sparkline data={series!} id={`spark-${label.replace(/\W/g, "")}`} /> : null}
      </div>
      <div className="mt-3 flex min-h-5 flex-wrap items-center gap-2">
        {loading || error || value == null ? (help ? <span className="text-caption text-subtle-foreground">{help}</span> : null) : (
          <>
            {change !== undefined ? <Change value={change} /> : null}
            {help ? <span className="text-caption text-subtle-foreground">{help}</span> : null}
          </>
        )}
      </div>
    </>
  );
  const cls =
    "group flex min-w-0 flex-col rounded-card border border-border bg-surface p-4 font-sans shadow-card transition-[border-color,box-shadow] no-underline";
  return to ? (
    <Link data-ui to={to} className={cn(cls, "focus-ring hover:border-border-strong hover:shadow-overlay")}>
      {body}
    </Link>
  ) : (
    <div data-ui className={cls}>
      {body}
    </div>
  );
}

/* ---------- Funnel ---------- */

export function Funnel({ stages, formatValue }: { stages: FunnelStage[]; formatValue: (s: FunnelStage) => string }) {
  return (
    <ol className="flex flex-col gap-2.5">
      {stages.map((s, i) => (
        <li key={s.key} className="grid grid-cols-[5.5rem_1fr_5.5rem] items-center gap-2 sm:grid-cols-[9rem_1fr_7rem] sm:gap-3">
          <span className="truncate text-body-sm font-medium text-foreground">{s.label}</span>
          <div className="relative h-9 overflow-hidden rounded-control bg-surface-sunken">
            {s.value != null ? (
              <div
                className="flex h-full items-center rounded-control px-3 text-body-sm font-semibold text-primary-foreground tabular-nums"
                style={{
                  width: `${s.width}%`,
                  minWidth: "3.25rem",
                  background: `color-mix(in srgb, var(--primary) ${100 - i * 11}%, var(--ui-chart-blue))`,
                }}
              >
                {formatValue(s)}
              </div>
            ) : (
              <span className="flex h-full items-center px-3 text-body-sm text-subtle-foreground">Not measured yet</span>
            )}
          </div>
          <span className="text-right text-caption text-muted-foreground tabular-nums">
            {i === 0 ? (
              "Start"
            ) : s.conversion == null ? (
              "—"
            ) : (
              <>
                <span className="font-semibold text-foreground">{formatPercent(s.conversion)}</span> converted
                {s.dropOff ? <span className="block text-subtle-foreground">−{s.dropOff.toLocaleString("en-US")} dropped</span> : null}
              </>
            )}
          </span>
        </li>
      ))}
    </ol>
  );
}

/* ---------- Charts ---------- */

export function RevenueBars({ data, format }: { data: { label: string; value: number }[]; format: (n: number) => string }) {
  return (
    <div className="h-36">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 4, right: 0, bottom: 0, left: 0 }}>
          <XAxis dataKey="label" tick={{ fill: "var(--ui-text-subtle)", fontSize: 11 }} tickLine={false} axisLine={false} interval="preserveStartEnd" minTickGap={12} />
          <YAxis hide />
          <Tooltip
            cursor={{ fill: "var(--ui-surface-sunken)" }}
            contentStyle={{ background: "var(--ui-surface)", border: "1px solid var(--ui-border)", borderRadius: 8, fontSize: 12 }}
            formatter={(v: number) => [format(v), "Revenue won"]}
          />
          <Bar dataKey="value" fill="var(--primary)" radius={[4, 4, 0, 0]} maxBarSize={28} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

/** Horizontal share bar list, e.g. pipeline by stage. */
export function BarList({ rows }: { rows: { key: string; label: string; value: number; display: string; sub?: string }[] }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <ul className="flex flex-col gap-2.5">
      {rows.map((r) => (
        <li key={r.key}>
          <div className="mb-1 flex items-baseline justify-between gap-2 text-body-sm">
            <span className="truncate font-medium text-foreground capitalize">{r.label}</span>
            <span className="text-muted-foreground tabular-nums">
              {r.display}
              {r.sub ? <span className="ml-1.5 text-subtle-foreground">{r.sub}</span> : null}
            </span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-surface-sunken">
            <div className="h-full rounded-full bg-primary" style={{ width: `${Math.max(2, (r.value / max) * 100)}%` }} />
          </div>
        </li>
      ))}
    </ul>
  );
}

/* ---------- Small stat ---------- */

export function MiniStat({ label, value, tone, to }: { label: string; value: string | null; tone?: "danger" | "warning" | "success"; to?: string }) {
  const inner = (
    <>
      <span className="text-caption text-muted-foreground">{label}</span>
      <span
        className={cn(
          "font-heading text-title font-semibold text-foreground tabular-nums",
          value == null && "text-body font-normal text-subtle-foreground",
          tone === "danger" && value && value !== "0" && "text-danger-fg",
          tone === "warning" && value && value !== "0" && "text-warning-fg",
          tone === "success" && value && value !== "0" && "text-success-fg",
        )}
      >
        {value ?? "No data yet"}
      </span>
    </>
  );
  const cls = "flex min-w-0 flex-col gap-0.5 rounded-control bg-surface-muted px-3 py-2.5 no-underline";
  return to ? (
    <Link to={to} className={cn(cls, "focus-ring hover:bg-surface-sunken")}>
      {inner}
    </Link>
  ) : (
    <div className={cls}>{inner}</div>
  );
}
