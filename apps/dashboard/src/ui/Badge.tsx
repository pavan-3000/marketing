import type { HTMLAttributes, ReactNode } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { CircleCheck, CircleDashed, FlaskConical, Hammer, PlugZap, Send, TriangleAlert } from "lucide-react";
import { cn } from "./cn";

export const badgeVariants = cva(
  "inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-0.5 font-sans text-caption font-medium whitespace-nowrap [&_svg]:size-3 [&_svg]:shrink-0",
  {
    variants: {
      tone: {
        neutral: "border-transparent bg-neutral-bg text-neutral-fg",
        info: "border-transparent bg-info-bg text-info-fg",
        success: "border-transparent bg-success-bg text-success-fg",
        warning: "border-transparent bg-warning-bg text-warning-fg",
        danger: "border-transparent bg-danger-bg text-danger-fg",
        brand: "border-transparent bg-primary-soft text-primary-text",
        outline: "border-border-strong bg-surface text-muted-foreground",
      },
    },
    defaultVariants: { tone: "neutral" },
  },
);

export type BadgeTone = NonNullable<VariantProps<typeof badgeVariants>["tone"]>;

export function Badge({
  tone,
  className,
  ...props
}: HTMLAttributes<HTMLSpanElement> & VariantProps<typeof badgeVariants>) {
  return <span className={cn(badgeVariants({ tone }), className)} {...props} />;
}

const dotColor: Record<BadgeTone, string> = {
  neutral: "bg-neutral-fg",
  info: "bg-info",
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-danger",
  brand: "bg-primary",
  outline: "bg-subtle-foreground",
};

/** Status with a colored dot AND a text label — meaning never relies on color alone. */
export function StatusPill({ tone = "neutral", children, className }: { tone?: BadgeTone; children: ReactNode; className?: string }) {
  return (
    <Badge tone={tone} className={className}>
      <span className={cn("size-1.5 rounded-full", dotColor[tone])} aria-hidden="true" />
      {children}
    </Badge>
  );
}

/* Honest-state badges. Use these instead of inventing a value. */

/** Data produced by a mock/sample source (e.g. the legacy market-research agent). */
export function SampleDataBadge({ className }: { className?: string }) {
  return (
    <Badge tone="warning" className={className} title="This came from sample data, not real research">
      <FlaskConical aria-hidden="true" />
      Sample data
    </Badge>
  );
}

/** A lead or item with a null score. */
export function NotScoredBadge({ className }: { className?: string }) {
  return (
    <Badge tone="outline" className={className}>
      <CircleDashed aria-hidden="true" />
      Not scored
    </Badge>
  );
}

/** An integration whose status from the API is not_connected. */
export function NotConnectedBadge({ className }: { className?: string }) {
  return (
    <Badge tone="neutral" className={className}>
      <PlugZap aria-hidden="true" />
      Not connected
    </Badge>
  );
}

export function ConnectedBadge({ className }: { className?: string }) {
  return (
    <Badge tone="success" className={className}>
      <CircleCheck aria-hidden="true" />
      Connected
    </Badge>
  );
}

/** A feature the backend reports as not implemented (e.g. a 501). */
export function NotBuiltBadge({ className }: { className?: string }) {
  return (
    <Badge tone="outline" className={className}>
      <Hammer aria-hidden="true" />
      Not built yet
    </Badge>
  );
}

/** Sending is disabled or its credentials are missing on the backend. */
export function SendingOffBadge({ reason = "not configured", className }: { reason?: string; className?: string }) {
  return (
    <Badge tone="warning" className={className}>
      <Send aria-hidden="true" />
      Sending is off · {reason}
    </Badge>
  );
}

export function NeedsApprovalBadge({ className }: { className?: string }) {
  return (
    <Badge tone="warning" className={className}>
      <TriangleAlert aria-hidden="true" />
      Needs approval
    </Badge>
  );
}
