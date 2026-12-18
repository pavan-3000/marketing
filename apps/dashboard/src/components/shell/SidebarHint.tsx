import { useEffect, useState } from "react";
import { Button } from "../../ui/Button";

const SHOW_DELAY_MS = 600;

/**
 * Small, non-modal "you can collapse the sidebar" hint anchored to the
 * collapse toggle. Never traps focus and never auto-dismisses the sidebar
 * itself — only closes via "Got it", Escape, or the caller toggling collapse.
 */
export function SidebarHint({ onDismiss }: { onDismiss: () => void }) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), SHOW_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onDismiss();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onDismiss]);

  if (!visible) return null;

  return (
    <div
      data-ui
      role="status"
      className="absolute top-16 left-4 z-20 mt-2 w-[272px] rounded-card border border-[#d5dae8] bg-white p-3 text-foreground shadow-overlay"
    >
      <span aria-hidden="true" className="absolute -top-1.5 left-5 size-3 rotate-45 border-t border-l border-[#d5dae8] bg-white" />
      <p className="text-body-sm">You can collapse the sidebar to create more workspace.</p>
      <div className="mt-2 flex justify-end">
        <Button size="sm" onClick={onDismiss}>
          Got it
        </Button>
      </div>
    </div>
  );
}
