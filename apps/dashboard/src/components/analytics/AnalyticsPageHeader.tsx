import { RefreshCw } from "lucide-react";
import { Button, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../ui";

export const DATE_RANGE_OPTIONS = [
  { value: "7", label: "Last 7 days" },
  { value: "30", label: "Last 30 days" },
  { value: "90", label: "Last 90 days" },
] as const;

/**
 * Shared header for every Analytics Center page: title + optional project
 * context, a real date-range control (only rendered when the caller passes
 * `sinceDays`/`onSinceDaysChange` — i.e. only on pages whose backing
 * endpoints actually accept `?sinceDays=`, never a decorative control with
 * nothing wired behind it), a refresh action, and a compact data-freshness
 * indicator (when last loaded).
 */
export function AnalyticsPageHeader({
  title,
  description,
  sinceDays,
  onSinceDaysChange,
  onRefresh,
  refreshing,
  lastUpdated,
}: {
  title: string;
  description?: string;
  sinceDays?: string;
  onSinceDaysChange?: (value: string) => void;
  onRefresh?: () => void;
  refreshing?: boolean;
  lastUpdated?: Date | null;
}) {
  return (
    <div className="flex flex-col gap-3 border-b border-border pb-4 sm:flex-row sm:items-start sm:justify-between">
      <div className="flex flex-col gap-1">
        <h1 className="font-heading text-title font-semibold text-foreground">{title}</h1>
        {description ? <p className="text-body-sm text-muted-foreground">{description}</p> : null}
        {lastUpdated ? (
          <span className="text-caption text-subtle-foreground">Updated {lastUpdated.toLocaleTimeString()}</span>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {sinceDays && onSinceDaysChange ? (
          <Select value={sinceDays} onValueChange={onSinceDaysChange}>
            <SelectTrigger className="w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {DATE_RANGE_OPTIONS.map((opt) => (
                <SelectItem key={opt.value} value={opt.value}>
                  {opt.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
        {onRefresh ? (
          <Button variant="secondary" size="sm" onClick={onRefresh} loading={refreshing}>
            <RefreshCw aria-hidden="true" />
            Refresh
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export default AnalyticsPageHeader;
