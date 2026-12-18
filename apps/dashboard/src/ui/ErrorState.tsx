import type { ReactNode } from "react";
import { RefreshCw, TriangleAlert } from "lucide-react";
import { Button } from "./Button";
import { cn } from "./cn";

/** Shown when a request failed. Always offers Retry when a handler is given. */
export function ErrorState({
  title = "Something went wrong",
  message,
  onRetry,
  retrying,
  compact,
  className,
}: {
  title?: string;
  message?: ReactNode;
  onRetry?: () => void;
  retrying?: boolean;
  /** Inline banner instead of a full block. */
  compact?: boolean;
  className?: string;
}) {
  if (compact) {
    return (
      <div
        role="alert"
        data-ui
        className={cn(
          "flex flex-wrap items-center gap-3 rounded-control border border-danger/30 bg-danger-bg px-4 py-3 font-sans text-body text-danger-fg",
          className,
        )}
      >
        <TriangleAlert className="size-4 shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1">
          <strong className="font-semibold">{title}.</strong> {message}
        </span>
        {onRetry ? (
          <Button size="sm" variant="secondary" onClick={onRetry} loading={retrying}>
            <RefreshCw aria-hidden="true" />
            Retry
          </Button>
        ) : null}
      </div>
    );
  }
  return (
    <div
      role="alert"
      data-ui
      className={cn(
        "flex flex-col items-center justify-center gap-3 rounded-card border border-danger/25 bg-surface px-6 py-12 text-center font-sans",
        className,
      )}
    >
      <span className="flex size-11 items-center justify-center rounded-full bg-danger-bg text-danger-fg" aria-hidden="true">
        <TriangleAlert className="size-5" />
      </span>
      <div className="flex max-w-md flex-col gap-1">
        <p className="font-heading text-title-sm font-semibold text-foreground">{title}</p>
        {message ? <p className="text-body break-words text-muted-foreground">{message}</p> : null}
      </div>
      {onRetry ? (
        <Button variant="secondary" onClick={onRetry} loading={retrying}>
          <RefreshCw aria-hidden="true" />
          Retry
        </Button>
      ) : null}
    </div>
  );
}
