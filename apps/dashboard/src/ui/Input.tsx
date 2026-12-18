import { forwardRef, type InputHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { cn } from "./cn";

const fieldBase =
  "w-full rounded-control border border-border-strong bg-surface px-3 font-sans text-body text-foreground shadow-xs outline-none transition-colors placeholder:text-subtle-foreground focus-visible:border-primary-text focus-visible:ring-3 focus-visible:ring-ring disabled:cursor-not-allowed disabled:bg-surface-sunken disabled:text-muted-foreground aria-[invalid=true]:border-danger-fg aria-[invalid=true]:focus-visible:ring-danger/30";

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input(
  { className, type = "text", ...props },
  ref,
) {
  return <input ref={ref} type={type} className={cn(fieldBase, "h-9 py-0", className)} {...props} />;
});

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(
  function Textarea({ className, rows = 4, ...props }, ref) {
    return <textarea ref={ref} rows={rows} className={cn(fieldBase, "min-h-20 py-2 leading-relaxed", className)} {...props} />;
  },
);
