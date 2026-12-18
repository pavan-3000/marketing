import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "./cn";
import { Skeleton } from "./Skeleton";

export function Card({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-ui
      className={cn("rounded-card border border-border bg-surface font-sans text-foreground shadow-card", className)}
      {...props}
    />
  );
}

export function CardHeader({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("flex flex-col gap-1 border-b border-border px-5 py-4", className)} {...props} />;
}

export function CardTitle({ className, ...props }: HTMLAttributes<HTMLHeadingElement>) {
  return <h3 className={cn("m-0 font-heading text-title-sm font-semibold", className)} {...props} />;
}

export function CardDescription({ className, ...props }: HTMLAttributes<HTMLParagraphElement>) {
  return <p className={cn("m-0 text-body-sm text-muted-foreground", className)} {...props} />;
}

export function CardContent({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("px-5 py-4", className)} {...props} />;
}

export function CardFooter({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={cn("flex items-center justify-end gap-2 border-t border-border px-5 py-3", className)} {...props} />
  );
}

/**
 * A single metric. `value` must come from the API. Pass `null` when there is
 * no value yet — the card then shows "No data yet" instead of a number.
 */
export function StatCard({
  label,
  value,
  help,
  icon,
  badge,
  loading,
  className,
}: {
  label: string;
  value: ReactNode | null;
  help?: string;
  icon?: ReactNode;
  badge?: ReactNode;
  loading?: boolean;
  className?: string;
}) {
  return (
    <Card className={cn("flex flex-col gap-2 p-4", className)}>
      <div className="flex items-start justify-between gap-2">
        <span className="text-body-sm font-medium text-muted-foreground">{label}</span>
        {icon ? <span className="text-subtle-foreground [&_svg]:size-4" aria-hidden="true">{icon}</span> : null}
      </div>
      {loading ? (
        <Skeleton className="h-8 w-20" />
      ) : value === null || value === undefined ? (
        <span className="text-body text-subtle-foreground">No data yet</span>
      ) : (
        <span className="font-heading text-page-title font-semibold tabular-nums">{value}</span>
      )}
      {badge || help ? (
        <div className="flex flex-wrap items-center gap-2">
          {badge}
          {help ? <span className="text-caption text-muted-foreground">{help}</span> : null}
        </div>
      ) : null}
    </Card>
  );
}

export function StatGrid({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4", className)} {...props} />;
}
