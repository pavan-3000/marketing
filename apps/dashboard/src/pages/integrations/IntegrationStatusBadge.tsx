// Shared status badge for the Integrations marketplace card + connection
// dialog. Derived ENTIRELY from the real `integration.real` / `.status`
// fields the API returns (apps/api/src/routes/integrations.ts) — never a
// client-side guess. `status === "connected"` can only be set by the
// backend after a real passing health-check (see that route's
// POST .../health-check handler), so it's safe to label it "Healthy"
// here; `pending_setup` means config/credential were saved but no
// health-check has ever succeeded yet, so it is deliberately never shown
// as healthy.
import { StatusPill, type BadgeTone } from "../../ui/Badge";
import type { IntegrationEntry } from "../../api/types";

export interface StatusPresentation {
  tone: BadgeTone;
  label: string;
}

export function integrationStatusPresentation(integration: Pick<IntegrationEntry, "real" | "status">): StatusPresentation {
  if (!integration.real) {
    return { tone: "outline", label: "Registry Only" };
  }
  switch (integration.status) {
    case "connected":
      return { tone: "success", label: "Connected & Healthy" };
    case "error":
      return { tone: "danger", label: "Needs Attention" };
    case "pending_setup":
      return { tone: "info", label: "Connected — Not Yet Verified" };
    default:
      return { tone: "neutral", label: "Not Connected" };
  }
}

export function IntegrationStatusBadge({ integration, className }: { integration: Pick<IntegrationEntry, "real" | "status">; className?: string }) {
  const { tone, label } = integrationStatusPresentation(integration);
  return (
    <StatusPill tone={tone} className={className}>
      {label}
    </StatusPill>
  );
}
