import { Card, CardContent, CardHeader, CardTitle, EmptyState } from "../../ui";

export interface ChannelBreakdownItem {
  label: string;
  count: number;
}

/**
 * Ranked, proportional-bar list of real traffic sources. Deliberately
 * labeled by whatever real category the backend actually returns (e.g. a
 * referrer URL or lead source) rather than bucketed into an invented
 * direct/organic/paid/social/referral/email taxonomy -- no endpoint in this
 * codebase computes that classification today, and guessing it client-side
 * from raw referrer URLs would be a fabricated metric, not a real one.
 */
export function ChannelBreakdown({
  title,
  items,
  emptyHint,
}: {
  title: string;
  items: ChannelBreakdownItem[];
  emptyHint?: string;
}) {
  const maxCount = items.length > 0 ? Math.max(...items.map((i) => i.count)) : 0;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent>
        {items.length === 0 ? (
          <EmptyState title="No data yet" description={emptyHint ?? "This will populate once real traffic is recorded."} />
        ) : (
          <div className="flex flex-col gap-2.5">
            {items.map((item) => (
              <div key={item.label} className="flex flex-col gap-1">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="truncate text-body-sm text-foreground" title={item.label}>
                    {item.label}
                  </span>
                  <span className="shrink-0 text-body-sm font-semibold tabular-nums text-foreground">
                    {item.count.toLocaleString()}
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-sunken">
                  <div
                    className="h-full rounded-full bg-primary"
                    style={{ width: `${maxCount > 0 ? Math.max(3, Math.round((item.count / maxCount) * 100)) : 0}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export default ChannelBreakdown;
