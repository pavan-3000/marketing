import type { ReactNode } from "react";
import { Inbox } from "lucide-react";
import { cn } from "./cn";

/**
 * Shown when the API returned nothing. Always says "No data yet" by default
 * and should offer the next useful step as `action`.
 */
export function EmptyState({
  title = "No data yet",
  description,
  action,
  icon,
  className,
}: {
  title?: string;
  description?: ReactNode;
  action?: ReactNode;
  icon?: ReactNode;
  className?: string;
}) {
  return (
    <div
      data-ui
      className={cn(
        "flex flex-col items-center justify-center gap-3 rounded-card border border-dashed border-border-strong bg-surface px-6 py-12 text-center font-sans",
        className,
      )}
    >
      <span className="flex size-11 items-center justify-center rounded-full bg-surface-sunken text-muted-foreground [&_svg]:size-5" aria-hidden="true">
        {icon ?? <Inbox />}
      </span>
      <div className="flex max-w-sm flex-col gap-1">
        <p className="font-heading text-title-sm font-semibold text-foreground">{title}</p>
        {description ? <p className="text-body text-muted-foreground">{description}</p> : null}
      </div>
      {action ? <div className="mt-1 flex flex-wrap justify-center gap-2">{action}</div> : null}
    </div>
  );
}
