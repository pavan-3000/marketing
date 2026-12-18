import { useState, type ReactNode } from "react";
import { CircleCheck, CircleX, ShieldAlert } from "lucide-react";
import { Button } from "./Button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./Dialog";
import { Input } from "./Input";
import { Label } from "./Field";
import { cn } from "./cn";

export interface ConfirmDetail {
  /** e.g. "Recipients", "Channel", "Sender", "Content" */
  label: string;
  value: ReactNode;
}

export interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** One sentence: what will happen when the user confirms. */
  description: ReactNode;
  /**
   * "high" = sends, publishes, exports, connects or approves something.
   * High-risk dialogs always show the details list and the credentials line,
   * and their confirm button never has default focus.
   */
  risk?: "normal" | "high";
  /** Exactly what will happen — content, recipients or channel, sender… */
  details?: ConfirmDetail[];
  /**
   * Whether the backend reports the needed credentials as configured.
   * `false` disables Confirm and explains why. `null` = the API did not say.
   * Omit for actions that need no credentials.
   */
  credentialsConfigured?: boolean | null;
  /** Name of the integration / sender the credentials belong to. */
  credentialsLabel?: string;
  /** If set, the user must type this exact text before confirming. */
  typeToConfirm?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  /**
   * Runs the action. The dialog shows a spinner until it resolves, closes on
   * success and shows the error inline on failure. No optimistic updates.
   */
  onConfirm: () => Promise<void> | void;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  return "The request failed. Nothing was changed.";
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  risk = "normal",
  details,
  credentialsConfigured,
  credentialsLabel,
  typeToConfirm,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  destructive,
  onConfirm,
}: ConfirmDialogProps) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [typed, setTyped] = useState("");

  const blockedByCredentials = credentialsConfigured === false;
  const typedOk = !typeToConfirm || typed.trim() === typeToConfirm;
  const canConfirm = !pending && !blockedByCredentials && typedOk;

  function handleOpenChange(next: boolean) {
    if (pending) return; // don't close mid-request
    if (!next) {
      setError(null);
      setTyped("");
    }
    onOpenChange(next);
  }

  async function handleConfirm() {
    if (!canConfirm) return;
    setPending(true);
    setError(null);
    try {
      await onConfirm();
      setTyped("");
      onOpenChange(false);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        role="alertdialog"
        className="max-w-xl"
        onOpenAutoFocus={(e) => {
          // High-risk: focus lands on Cancel, never on Confirm.
          if (risk === "high") {
            e.preventDefault();
            const cancel = (e.currentTarget as HTMLElement | null)?.querySelector<HTMLButtonElement>("[data-confirm-cancel]");
            cancel?.focus();
          }
        }}
      >
        <DialogHeader>
          <div className="flex items-center gap-2">
            {risk === "high" ? (
              <span className="flex size-8 items-center justify-center rounded-full bg-warning-bg text-warning-fg" aria-hidden="true">
                <ShieldAlert className="size-4" />
              </span>
            ) : null}
            <DialogTitle>{title}</DialogTitle>
          </div>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        {risk === "high" || (details && details.length > 0) ? (
          <section aria-label="What will happen" className="rounded-control border border-border bg-surface-muted">
            <h4 className="m-0 border-b border-border px-4 py-2 text-caption font-semibold tracking-wide text-muted-foreground uppercase">
              What will happen
            </h4>
            {details && details.length > 0 ? (
              <dl className="m-0 divide-y divide-border">
                {details.map((d) => (
                  <div key={d.label} className="grid grid-cols-1 gap-1 px-4 py-2.5 sm:grid-cols-[9rem_1fr] sm:gap-3">
                    <dt className="text-body-sm font-medium text-muted-foreground">{d.label}</dt>
                    <dd className="m-0 min-w-0 text-body break-words text-foreground">{d.value}</dd>
                  </div>
                ))}
              </dl>
            ) : (
              <p className="m-0 px-4 py-2.5 text-body text-muted-foreground">No further details were provided.</p>
            )}
          </section>
        ) : null}

        {credentialsConfigured !== undefined ? (
          <div
            className={cn(
              "flex items-start gap-2 rounded-control px-3 py-2.5 text-body",
              credentialsConfigured === true && "bg-success-bg text-success-fg",
              credentialsConfigured === false && "bg-danger-bg text-danger-fg",
              credentialsConfigured === null && "bg-warning-bg text-warning-fg",
            )}
          >
            {credentialsConfigured ? (
              <CircleCheck className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            ) : (
              <CircleX className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            )}
            <span>
              {credentialsConfigured === true
                ? `Credentials are configured${credentialsLabel ? ` for ${credentialsLabel}` : ""}.`
                : credentialsConfigured === false
                  ? `Credentials are not configured${credentialsLabel ? ` for ${credentialsLabel}` : ""}. Nothing can be sent until they are set up.`
                  : `The server did not say whether credentials are configured${credentialsLabel ? ` for ${credentialsLabel}` : ""}.`}
            </span>
          </div>
        ) : null}

        {typeToConfirm ? (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="confirm-type">
              Type <span className="font-mono font-semibold">{typeToConfirm}</span> to confirm
            </Label>
            <Input id="confirm-type" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
          </div>
        ) : null}

        {error ? (
          <p role="alert" className="m-0 rounded-control bg-danger-bg px-3 py-2.5 text-body text-danger-fg">
            {error}
          </p>
        ) : null}

        <DialogFooter>
          <Button variant="secondary" data-confirm-cancel onClick={() => handleOpenChange(false)} disabled={pending}>
            {cancelLabel}
          </Button>
          <Button variant={destructive ? "danger" : "primary"} onClick={handleConfirm} disabled={!canConfirm} loading={pending}>
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
