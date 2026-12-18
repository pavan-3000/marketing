// Discovery Pipeline Overview metrics — real COUNT(*) values from
// GET .../discovery-automation/overview (see
// apps/api/src/routes/discoveryAutomation.ts's `overview` handler). No
// percentage, trend, or historical comparison is ever shown here because the
// backend doesn't return one.
//
// Split into two tiers to avoid the "9 equally large cards" clutter the
// original layout had:
//  - 4 PRIMARY cards (the metrics a user checks first): Companies Discovered,
//    Companies Verified, Qualified Leads, Decision-Makers Identified.
//  - 5 SECONDARY metrics (Pending Verification, Needs Review, Contacts
//    Verified, Disqualified Prospects, Promoted to CRM) as compact inline
//    chips in one low-profile strip — same real values, same meanings,
//    just not full-size cards. Nothing is deleted or hidden.
//
// Click-to-filter behavior is preserved exactly as it existed before this
// pass: "Companies discovered" (onShowAll → clears every org filter) and
// "Promoted to CRM" (onShowPromoted → status=researched) are the only two
// KPIs with a real, unambiguous organization-table filter behind them. The
// other 7 have no corresponding filter field and stay informational only.
import type { ReactNode } from "react";
import {
  Building2,
  CheckCircle2,
  Clock,
  AlertTriangle,
  Users,
  UserCheck,
  ThumbsUp,
  ThumbsDown,
  ArrowUpRight,
} from "lucide-react";
import { Card } from "../../ui/Card";
import { Skeleton } from "../../ui/Skeleton";
import { cn } from "../../ui/cn";
import type { DiscoveryAutomationOverview } from "../../api/types";

export function DiscoveryKpiCards({
  overview,
  loading,
  onShowAll,
  onShowPromoted,
}: {
  overview: DiscoveryAutomationOverview | null;
  loading: boolean;
  /** "Companies discovered" is clickable → clears every org filter so the
   * full set is visible (the one KPI with an unambiguous 1:1 filter
   * mapping: "all organizations"). */
  onShowAll?: () => void;
  /** "Promoted to CRM" is clickable → status=researched, the real status
   * promote-to-lead sets on an organization (see discovery.ts's
   * promote-to-lead handler). The other metrics have no corresponding
   * organization-table filter field, so they are informational only rather
   * than wired to a filter that doesn't actually exist. */
  onShowPromoted?: () => void;
}) {
  const v = (n: number | undefined) => (overview ? (n ?? 0) : null);

  return (
    <div className="flex flex-col gap-3">
      {/* 4 primary metrics. auto-fit + minmax lets the grid pick 4/3/2/1
         columns from the content area's actual available width (this
         container already sits inside Layout's sidebar-adjusted content
         area, so no JS viewport measurement is needed) rather than forcing
         a fixed breakpoint column count. */}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(200px,1fr))] gap-3">
        <PrimaryKpiTile
          label="Companies discovered"
          value={v(overview?.companiesDiscovered)}
          loading={loading}
          icon={<Building2 />}
          help={onShowAll ? "Click to show all organizations" : undefined}
          onClick={onShowAll}
        />
        <PrimaryKpiTile
          label="Companies verified"
          value={v(overview?.companiesVerified)}
          loading={loading}
          icon={<CheckCircle2 />}
        />
        <PrimaryKpiTile
          label="Qualified leads"
          value={v(overview?.qualifiedLeads)}
          loading={loading}
          icon={<ThumbsUp />}
        />
        <PrimaryKpiTile
          label="Decision-makers identified"
          value={v(overview?.decisionMakersIdentified)}
          loading={loading}
          icon={<Users />}
        />
      </div>

      {/* 5 secondary metrics — same real fields, compact inline chips
         instead of another row of large cards. */}
      <SecondaryMetricsStrip
        loading={loading}
        items={[
          { label: "Pending verification", value: v(overview?.companiesPendingVerification), icon: <Clock /> },
          { label: "Needs review", value: v(overview?.companiesNeedingReview), icon: <AlertTriangle /> },
          { label: "Contacts verified", value: v(overview?.contactsVerified), icon: <UserCheck /> },
          { label: "Disqualified prospects", value: v(overview?.disqualifiedLeads), icon: <ThumbsDown /> },
          {
            label: "Promoted to CRM",
            value: v(overview?.promotedLeads),
            icon: <ArrowUpRight />,
            onClick: onShowPromoted,
            help: onShowPromoted ? "Click to filter the table" : undefined,
          },
        ]}
      />
    </div>
  );
}

function PrimaryKpiTile({
  label,
  value,
  loading,
  icon,
  help,
  onClick,
}: {
  label: string;
  value: number | null;
  loading?: boolean;
  icon?: ReactNode;
  help?: string;
  onClick?: () => void;
}) {
  const content = (
    <Card
      className={cn(
        "flex min-w-0 flex-col gap-1.5 p-3.5",
        onClick && "cursor-pointer transition-colors hover:border-border-strong",
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <span className="truncate text-body-sm font-medium text-muted-foreground">{label}</span>
        {icon ? (
          <span className="shrink-0 text-subtle-foreground [&_svg]:size-4" aria-hidden="true">
            {icon}
          </span>
        ) : null}
      </div>
      {loading ? (
        <Skeleton className="h-7 w-16" />
      ) : value === null ? (
        <span className="text-body text-subtle-foreground">No data yet</span>
      ) : (
        <span className="font-heading text-title-lg font-semibold tabular-nums text-foreground">{value}</span>
      )}
      {help ? <span className="text-caption text-muted-foreground">{help}</span> : null}
    </Card>
  );

  if (!onClick) return content;
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onClick();
        }
      }}
      className="focus-ring rounded-card"
    >
      {content}
    </div>
  );
}

interface SecondaryMetricItem {
  label: string;
  value: number | null;
  icon?: ReactNode;
  onClick?: () => void;
  help?: string;
}

/** One low-profile strip for the remaining 5 metrics — compact chips (label
 * + value), wrapping naturally on narrow screens. Deliberately NOT another
 * grid of full-size cards: these are secondary numbers that should still be
 * visible and real, just not competing for attention with the 4 primary
 * metrics above.
 *
 * Uses CSS Grid (`auto-fit`/`minmax`), not a flex row: an earlier flex
 * version (each chip as a `flex-1` item with a fixed-width inner div) hit
 * the same bug a flex-wrap container always risks — `flex-1`'s 0% flex-basis
 * hides the chip's real rendered width from the wrap algorithm, so it never
 * wraps even though the rendered content is wider than the line, overflowing
 * the page at narrow widths (390px) instead of dropping to new rows. Grid's
 * `auto-fit`/`minmax(140px, 1fr)` sizes columns from each tile's own
 * minimum up front, so it always reflows to fewer columns instead of
 * overflowing. */
function SecondaryMetricsStrip({ items, loading }: { items: SecondaryMetricItem[]; loading?: boolean }) {
  return (
    <div
      className="grid grid-cols-[repeat(auto-fit,minmax(140px,1fr))] gap-2"
      aria-label="Secondary discovery metrics"
    >
      {items.map((item) => {
        const body = (
          <div
            className={cn(
              "flex min-w-0 items-center gap-2 rounded-control border border-border bg-surface-muted px-3 py-2",
              item.onClick && "cursor-pointer hover:border-border-strong hover:bg-surface-sunken",
            )}
          >
            {item.icon ? (
              <span className="shrink-0 text-subtle-foreground [&_svg]:size-3.5" aria-hidden="true">
                {item.icon}
              </span>
            ) : null}
            <div className="flex min-w-0 flex-col">
              <span className="truncate text-caption text-muted-foreground">{item.label}</span>
              {loading ? (
                <Skeleton className="mt-0.5 h-4 w-8" />
              ) : (
                <span className="text-body-sm font-semibold tabular-nums text-foreground">
                  {item.value === null ? "—" : item.value}
                </span>
              )}
            </div>
          </div>
        );
        if (!item.onClick) {
          return (
            <div key={item.label} className="min-w-0" title={item.help}>
              {body}
            </div>
          );
        }
        return (
          <div
            key={item.label}
            role="button"
            tabIndex={0}
            onClick={item.onClick}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                item.onClick?.();
              }
            }}
            title={item.help}
            className="focus-ring min-w-0 rounded-control"
          >
            {body}
          </div>
        );
      })}
    </div>
  );
}
