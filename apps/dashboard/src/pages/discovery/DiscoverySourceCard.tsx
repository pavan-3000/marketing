// One Discovery Sources card. Styling only — Run/enable-state/config all
// come from the same handlers/fields DiscoveryPage.tsx already had; no
// second implementation of source execution.
import { Globe2 } from "lucide-react";
import { Badge, type BadgeTone } from "../../ui/Badge";
import { Button } from "../../ui/Button";
import { Card } from "../../ui/Card";
import { Switch } from "../../ui/Switch";
import type { DiscoverySource } from "../../api/types";

const HEALTH_TONE: Record<NonNullable<DiscoverySource["health_status"]>, BadgeTone> = {
  healthy: "success",
  degraded: "danger",
  unknown: "outline",
};

const HEALTH_LABEL: Record<NonNullable<DiscoverySource["health_status"]>, string> = {
  healthy: "Healthy",
  degraded: "Degraded",
  unknown: "Not run yet",
};

/** Sprint 1.5: a non-admin caller's response has no health_status at all
 * (RBAC-shaped server-side — see routes/discovery.ts's
 * shapeDiscoverySourceForCaller) — falls back to the simpler
 * available/unavailable signal that IS present for every caller. */
const AVAILABILITY_TONE: Record<"available" | "unavailable", BadgeTone> = {
  available: "success",
  unavailable: "danger",
};
const AVAILABILITY_LABEL: Record<"available" | "unavailable", string> = {
  available: "Available",
  unavailable: "Unavailable",
};

export function DiscoverySourceCard({
  source,
  running,
  onRun,
  onToggleEnabled,
}: {
  source: DiscoverySource;
  running: boolean;
  onRun: () => void;
  /** Only rendered when the page actually supports toggling enable/disable
   * (PATCH .../discovery-sources/:id already exists — see discovery.ts). */
  onToggleEnabled?: (enabled: boolean) => void;
}) {
  return (
    <Card className="flex flex-col gap-3 p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2">
          <Globe2 className="mt-0.5 size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
          <div className="min-w-0">
            <p className="m-0 truncate font-heading text-body font-semibold text-foreground" title={source.name}>
              {source.name}
            </p>
            <p className="m-0 text-body-sm text-muted-foreground">
              {source.config.industry ?? "?"} in {source.config.geography ?? "?"} · {source.category}
            </p>
          </div>
        </div>
        <Badge tone={source.enabled ? "success" : "neutral"}>{source.enabled ? "Enabled" : "Disabled"}</Badge>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {source.health_status ? (
          <Badge tone={HEALTH_TONE[source.health_status]}>{HEALTH_LABEL[source.health_status]}</Badge>
        ) : source.availability ? (
          <Badge tone={AVAILABILITY_TONE[source.availability]}>{AVAILABILITY_LABEL[source.availability]}</Badge>
        ) : null}
        {source.last_health_checked_at ? (
          <span className="text-caption text-muted-foreground">
            Last checked {new Date(source.last_health_checked_at).toLocaleString()}
          </span>
        ) : null}
        {source.health_status === "degraded" && (source.consecutive_failures ?? 0) > 0 ? (
          <span className="text-caption text-muted-foreground">{source.consecutive_failures} failed attempt(s) in a row</span>
        ) : null}
      </div>

      <div className="mt-auto flex items-center justify-between gap-2 border-t border-border pt-3">
        {onToggleEnabled ? (
          <label className="flex items-center gap-2 text-body-sm text-foreground">
            <Switch checked={source.enabled} onCheckedChange={onToggleEnabled} aria-label={`${source.enabled ? "Disable" : "Enable"} ${source.name}`} />
            {source.enabled ? "Enabled" : "Disabled"}
          </label>
        ) : (
          <span />
        )}
        <Button size="sm" variant="secondary" disabled={!source.enabled || running} onClick={onRun} loading={running}>
          {running ? "Running…" : "Run"}
        </Button>
      </div>
    </Card>
  );
}
