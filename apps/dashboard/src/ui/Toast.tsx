import { Toaster as SonnerToaster, toast } from "sonner";

/** Mount once near the app root. */
export function Toaster() {
  return (
    <SonnerToaster
      position="bottom-right"
      closeButton
      toastOptions={{
        classNames: {
          toast:
            "!font-sans !rounded-card !border !border-border !bg-surface !text-foreground !shadow-overlay",
          description: "!text-muted-foreground",
          success: "[&_[data-icon]]:!text-success-fg",
          error: "[&_[data-icon]]:!text-danger-fg",
        },
      }}
    />
  );
}

export { toast };
