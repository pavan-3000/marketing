import { useId, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "./cn";

/**
 * A compact, dependency-free expand/collapse card — no `@radix-ui/react-
 * collapsible` or `@radix-ui/react-accordion` is installed in this app yet
 * (checked apps/dashboard/package.json), so this mirrors Card's exact
 * styling instead of adding a new Radix dependency for one disclosure
 * widget. Expands in place; never navigates away. Usable controlled (pass
 * `open`/`onOpenChange`) or uncontrolled (`defaultOpen` only).
 */
export function Collapsible({
  title,
  description,
  defaultOpen = false,
  open: controlledOpen,
  onOpenChange,
  headerExtra,
  children,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Extra content shown in the header row before the chevron (e.g. a count badge) — always visible, even when collapsed. */
  headerExtra?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const open = controlledOpen ?? uncontrolledOpen;
  const contentId = useId();

  function toggle() {
    const next = !open;
    if (onOpenChange) onOpenChange(next);
    else setUncontrolledOpen(next);
  }

  return (
    <div
      data-ui
      className={cn("rounded-card border border-border bg-surface font-sans text-foreground shadow-card", className)}
    >
      <div className="flex w-full items-start justify-between gap-3 px-5 py-4">
        {/* Not a <button>: headerExtra may itself contain interactive controls (e.g. a "View all" Button), and a button can't nest a button. role="button" + onKeyDown keeps this keyboard/AT accessible. */}
        <div
          role="button"
          tabIndex={0}
          onClick={toggle}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              toggle();
            }
          }}
          aria-expanded={open}
          aria-controls={contentId}
          className="focus-ring flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 rounded-control text-left"
        >
          <span className="font-heading text-title-sm font-semibold text-foreground">{title}</span>
          {description ? <span className="text-body-sm text-muted-foreground">{description}</span> : null}
        </div>
        <div className="mt-0.5 flex shrink-0 items-center gap-2">
          {headerExtra}
          <button
            type="button"
            onClick={toggle}
            aria-expanded={open}
            aria-controls={contentId}
            aria-label={open ? "Collapse section" : "Expand section"}
            className="focus-ring grid size-6 shrink-0 place-items-center rounded-control text-muted-foreground"
          >
            <ChevronDown
              className={cn("size-4 transition-transform duration-150", open ? "rotate-180" : "")}
              aria-hidden="true"
            />
          </button>
        </div>
      </div>
      {open ? (
        <div id={contentId} className="border-t border-border px-5 py-4">
          {children}
        </div>
      ) : null}
    </div>
  );
}
