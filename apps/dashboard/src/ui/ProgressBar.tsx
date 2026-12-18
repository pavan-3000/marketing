import * as ProgressPrimitive from "@radix-ui/react-progress";
import { cn } from "./cn";

/** `value` and `max` must come from real data. The label is always shown as text. */
export function ProgressBar({
  value,
  max = 100,
  label,
  valueLabel,
  tone = "brand",
  className,
}: {
  value: number;
  max?: number;
  label: string;
  /** Text shown on the right, e.g. "320 of 1,000". Defaults to a percentage. */
  valueLabel?: string;
  tone?: "brand" | "success" | "warning" | "danger";
  className?: string;
}) {
  const pct = max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0;
  return (
    <div data-ui className={cn("flex flex-col gap-1.5 font-sans", className)}>
      <div className="flex items-baseline justify-between gap-2 text-body-sm">
        <span className="font-medium text-foreground">{label}</span>
        <span className="text-muted-foreground tabular-nums">{valueLabel ?? `${Math.round(pct)}%`}</span>
      </div>
      <ProgressPrimitive.Root
        value={value}
        max={max}
        aria-label={label}
        className="relative h-2 w-full overflow-hidden rounded-full bg-surface-sunken"
      >
        <ProgressPrimitive.Indicator
          className={cn(
            "h-full rounded-full transition-[width]",
            tone === "brand" && "bg-primary",
            tone === "success" && "bg-success",
            tone === "warning" && "bg-warning",
            tone === "danger" && "bg-danger",
          )}
          style={{ width: `${pct}%` }}
        />
      </ProgressPrimitive.Root>
    </div>
  );
}
