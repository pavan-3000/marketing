import { cloneElement, isValidElement, useId, type ReactElement, type ReactNode } from "react";
import * as LabelPrimitive from "@radix-ui/react-label";
import { cn } from "./cn";

export function Label({ className, ...props }: LabelPrimitive.LabelProps) {
  return (
    <LabelPrimitive.Root
      className={cn("font-sans text-body-sm font-medium text-foreground", className)}
      {...props}
    />
  );
}

/**
 * Label + control + one-line help + error message, wired with
 * htmlFor / aria-describedby / aria-invalid so screen readers read them.
 * The child control keeps its own `name` (never renamed by this wrapper).
 */
export function Field({
  label,
  help,
  error,
  required,
  children,
  className,
}: {
  label: ReactNode;
  help?: ReactNode;
  error?: ReactNode;
  required?: boolean;
  children: ReactElement<Record<string, unknown>>;
  className?: string;
}) {
  const autoId = useId();
  const id = (isValidElement(children) && (children.props.id as string | undefined)) || autoId;
  const helpId = help ? `${id}-help` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [helpId, errorId].filter(Boolean).join(" ") || undefined;
  const control = isValidElement(children)
    ? cloneElement(children, {
        id,
        "aria-describedby": describedBy,
        "aria-invalid": error ? true : undefined,
        "aria-required": required || undefined,
      })
    : children;

  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      <Label htmlFor={id}>
        {label}
        {required ? (
          <span className="ml-0.5 text-danger-fg" aria-hidden="true">
            *
          </span>
        ) : null}
      </Label>
      {control}
      {help ? (
        <p id={helpId} className="text-caption text-muted-foreground">
          {help}
        </p>
      ) : null}
      {error ? (
        <p id={errorId} role="alert" className="text-caption font-medium text-danger-fg">
          {error}
        </p>
      ) : null}
    </div>
  );
}
