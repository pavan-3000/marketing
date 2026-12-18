import { Check } from "lucide-react";
import { cn } from "./cn";

export interface Step {
  label: string;
  description?: string;
}

/** Numbered steps for wizards. `current` is 0-based. */
export function Stepper({ steps, current, className }: { steps: Step[]; current: number; className?: string }) {
  return (
    <ol data-ui className={cn("flex flex-col gap-3 font-sans sm:flex-row sm:gap-0", className)}>
      {steps.map((step, i) => {
        const state = i < current ? "done" : i === current ? "current" : "upcoming";
        return (
          <li key={step.label} className="flex flex-1 items-start gap-3 sm:flex-col sm:gap-2" aria-current={state === "current" ? "step" : undefined}>
            <div className="flex items-center gap-2 sm:w-full">
              <span
                className={cn(
                  "flex size-7 shrink-0 items-center justify-center rounded-full border text-caption font-semibold",
                  state === "done" && "border-primary bg-primary text-primary-foreground",
                  state === "current" && "border-primary-text bg-primary-soft text-primary-text",
                  state === "upcoming" && "border-border-strong bg-surface text-muted-foreground",
                )}
              >
                {state === "done" ? <Check className="size-3.5" strokeWidth={3} aria-hidden="true" /> : i + 1}
              </span>
              {i < steps.length - 1 ? (
                <span className={cn("hidden h-px flex-1 sm:block", i < current ? "bg-primary" : "bg-border-strong")} aria-hidden="true" />
              ) : null}
            </div>
            <div className="flex flex-col sm:pr-4">
              <span className={cn("text-body font-medium", state === "upcoming" ? "text-muted-foreground" : "text-foreground")}>
                {step.label}
                <span className="sr-only">{state === "done" ? " (completed)" : state === "current" ? " (current step)" : ""}</span>
              </span>
              {step.description ? <span className="text-caption text-muted-foreground">{step.description}</span> : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
