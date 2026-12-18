import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { copyToClipboard } from "../lib/clipboard";
import { Button } from "./Button";
import { cn } from "./cn";

function useCopy() {
  const [copied, setCopied] = useState(false);
  async function copy(value: string) {
    const ok = await copyToClipboard(value);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }
  }
  return { copied, copy };
}

/** Read-only value (API key, URL, ID) with a copy button. */
export function CopyField({ label, value, className, mask }: { label: string; value: string; className?: string; mask?: boolean }) {
  const { copied, copy } = useCopy();
  const [revealed, setRevealed] = useState(!mask);
  const shown = revealed ? value : `${value.slice(0, 6)}${"•".repeat(Math.max(4, Math.min(20, value.length - 6)))}`;
  return (
    <div data-ui className={cn("flex flex-col gap-1.5 font-sans", className)}>
      <span className="text-body-sm font-medium text-foreground">{label}</span>
      <div className="flex min-w-0 items-stretch gap-2">
        <code className="flex h-9 min-w-0 flex-1 items-center overflow-x-auto rounded-control border border-border bg-surface-muted px-3 font-mono text-body-sm whitespace-nowrap text-foreground">
          {shown}
        </code>
        {mask ? (
          <Button variant="secondary" size="md" onClick={() => setRevealed((r) => !r)} aria-pressed={revealed}>
            {revealed ? "Hide" : "Show"}
          </Button>
        ) : null}
        <Button variant="secondary" size="icon" onClick={() => copy(value)} aria-label={copied ? `${label} copied` : `Copy ${label}`}>
          {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
        </Button>
      </div>
      <span aria-live="polite" className="sr-only">
        {copied ? "Copied to clipboard" : ""}
      </span>
    </div>
  );
}

/** Multi-line code (e.g. the widget embed snippet) with a copy button. */
export function CodeBlock({ code, language, title, className }: { code: string; language?: string; title?: string; className?: string }) {
  const { copied, copy } = useCopy();
  return (
    <div data-ui className={cn("overflow-hidden rounded-card border border-sidebar bg-sidebar font-sans", className)}>
      <div className="flex items-center justify-between gap-2 border-b border-sidebar-border px-4 py-2">
        <span className="text-caption font-medium text-sidebar-muted">{title ?? language ?? "Code"}</span>
        <button
          type="button"
          onClick={() => copy(code)}
          className="focus-ring inline-flex items-center gap-1.5 rounded-[6px] px-2 py-1 text-caption font-medium text-sidebar-text hover:bg-sidebar-hover"
        >
          {copied ? <Check className="size-3.5" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="m-0 overflow-x-auto p-4 font-mono text-body-sm leading-relaxed text-sidebar-text">
        <code className="bg-transparent p-0 text-inherit">{code}</code>
      </pre>
    </div>
  );
}
