import type { ReactNode } from "react";
import { Info, TrendingDown, TrendingUp } from "lucide-react";
import { Card, Skeleton, Tooltip } from "../../ui";

/**
 * A single KPI tile for the Analytics Center. Supersedes the legacy
 * `components/StatCard.tsx` for every Analytics Center page (not a global
 * replacement -- other pages keep using the legacy one until they migrate).
 *
 * `value` must come from a real API response; pass `null` only when the
 * backend genuinely has nothing to report (never "0" standing in for
 * "unknown"). `deltaPct` is OMITTED (not rendered as 0%/flat) when the
 * backend has no previous-period figure to compare against -- this
 * component never computes or guesses a comparison itself.
 */
export function MetricCard({
  label,
  value,
  definition,
  hint,
  deltaPct,
  deltaLabel,
  icon,
  loading,
}: {
  label: string;
  value: ReactNode | null;
  /** One short sentence explaining what this number counts -- shown in a hover tooltip. */
  definition?: string;
  /** A plain secondary caption (e.g. "67% of total leads") -- always shown as-is, never interpreted as a trend. */
  hint?: string;
  /** Percent change vs. the previous period. Only pass this when the backend actually returned a comparable prior value. */
  deltaPct?: number | null;
  deltaLabel?: string;
  icon?: ReactNode;
  loading?: boolean;
}) {
  const hasDelta = typeof deltaPct === "number" && Number.isFinite(deltaPct);
  const deltaDirection = hasDelta ? (deltaPct! > 0 ? "up" : deltaPct! < 0 ? "down" : "flat") : null;

  return (
    <Card className="flex flex-col gap-2 p-4">
      <div className="flex items-start justify-between gap-2">
        <span className="flex items-center gap-1.5 text-body-sm font-medium text-muted-foreground">
          {label}
          {definition ? (
            <Tooltip content={definition}>
              <span className="inline-flex cursor-help text-subtle-foreground" aria-label={definition}>
                <Info className="size-3.5" aria-hidden="true" />
              </span>
            </Tooltip>
          ) : null}
        </span>
        {icon ? (
          <span className="text-subtle-foreground [&_svg]:size-4" aria-hidden="true">
            {icon}
          </span>
        ) : null}
      </div>

      {loading ? (
        <Skeleton className="h-8 w-20" />
      ) : value === null || value === undefined ? (
        <span className="text-body text-subtle-foreground">Not available</span>
      ) : (
        <span className="font-heading text-page-title font-semibold tabular-nums text-foreground">{value}</span>
      )}

      {hint && !loading ? <span className="text-caption text-muted-foreground">{hint}</span> : null}

      {hasDelta && !loading ? (
        <span
          className={
            "flex items-center gap-1 text-caption font-medium " +
            (deltaDirection === "up" ? "text-success-fg" : deltaDirection === "down" ? "text-danger-fg" : "text-muted-foreground")
          }
        >
          {deltaDirection === "up" ? (
            <TrendingUp className="size-3.5" aria-hidden="true" />
          ) : deltaDirection === "down" ? (
            <TrendingDown className="size-3.5" aria-hidden="true" />
          ) : null}
          {deltaPct! > 0 ? "+" : ""}
          {deltaPct!.toFixed(1)}%{deltaLabel ? ` ${deltaLabel}` : ""}
        </span>
      ) : null}
    </Card>
  );
}

export function MetricGrid({ children }: { children: ReactNode }) {
  return <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">{children}</div>;
}

export default MetricCard;
