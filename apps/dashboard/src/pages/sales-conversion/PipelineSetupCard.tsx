import { useState } from "react";
import { Settings2 } from "lucide-react";
import { Card, CardHeader, CardTitle, CardContent, CardFooter } from "../../ui/Card";
import { Button } from "../../ui/Button";
import { Checkbox } from "../../ui/Checkbox";
import { Badge } from "../../components/Badge";
import { ErrorBanner } from "../../components/ErrorBanner";
import { api, ApiError } from "../../api/client";
import type { DealStage, PipelineSetup } from "../../api/types";
import { STAGE_LABELS } from "./salesConversionShared";

// The honest default non-terminal stage set — identical to the API's own
// default (apps/api/src/routes/deals.ts's NON_TERMINAL_DEAL_STAGES, backed
// by apps/api/src/lib/salesPipeline.ts's DEAL_STAGES). Redeclared here only
// as the customization checklist's full candidate list, never as a second
// definition of what a deal's real `stage` values are.
const ALL_NON_TERMINAL_STAGES: DealStage[] = [
  "new_lead",
  "contacted",
  "interested",
  "qualified",
  "meeting_scheduled",
  "proposal_sent",
  "negotiation",
];

/**
 * Growth Journey Stage 8/9 fix, spec sections 2 + 6 + 8: the one REAL,
 * persisted "set up your sales pipeline" action — POST
 * .../deals/pipeline-setup/activate (packages/db/migrations/
 * 730_create_sales_pipeline_setup.sql). This is deliberately NOT a second
 * stage-definition UI: every checkbox below is one of the SAME real
 * DEAL_STAGES values the Kanban board (PipelineTab.tsx) already uses —
 * "customization" only toggles which of those a business wants to see,
 * never invents a new one. Won/Lost are always available on every deal
 * (every pipeline reaches one of them) and are shown, not selectable.
 *
 * Activating is what lets apps/api/src/lib/journeyStages.ts's
 * salesConversionSignal mark the Growth Journey "Sales Conversion" stage
 * complete with zero deals/conversations/tasks yet — a real "I reviewed and
 * confirmed my sales workspace" fact, distinct from merely having activity.
 */
export function PipelineSetupCard({
  tenantId,
  projectId,
  pipelineSetup,
  onActivated,
  compact = false,
}: {
  tenantId: string | undefined;
  projectId: string | undefined;
  pipelineSetup: PipelineSetup | null;
  onActivated: () => void;
  compact?: boolean;
}) {
  const [customizing, setCustomizing] = useState(false);
  const [selected, setSelected] = useState<Set<DealStage>>(
    () => new Set(pipelineSetup?.activeStageKeys ?? ALL_NON_TERMINAL_STAGES),
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeStageKeys = pipelineSetup?.activeStageKeys ?? ALL_NON_TERMINAL_STAGES;

  const activate = async (stageKeys?: DealStage[]) => {
    if (!tenantId || !projectId) return;
    setSubmitting(true);
    setError(null);
    try {
      await api.post(`/tenants/${tenantId}/projects/${projectId}/deals/pipeline-setup/activate`, stageKeys ? { stageKeys } : {});
      setCustomizing(false);
      onActivated();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not activate your sales pipeline.");
    } finally {
      setSubmitting(false);
    }
  };

  // Once activated, a compact caller (e.g. the non-empty Overview) only
  // needs a small confirmation strip, not the full setup card — "clear
  // distinction between setup completion and actual sales performance"
  // (spec section 8) without repeating the same large card everywhere.
  if (pipelineSetup?.activated && compact && !customizing) {
    return (
      <div className="flex flex-wrap items-center gap-2 rounded-control border border-border bg-surface-sunken px-3 py-2 text-xs">
        <Badge tone="success">Pipeline set up</Badge>
        <span className="muted">
          {activeStageKeys.length} active stage{activeStageKeys.length === 1 ? "" : "s"}, plus Won/Lost.
        </span>
        <Button variant="link" size="sm" onClick={() => setCustomizing(true)}>
          Reconfigure
        </Button>
      </div>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{pipelineSetup?.activated ? "Your sales pipeline" : "Set up your sales pipeline"}</CardTitle>
        <p className="muted m-0 text-xs">
          {pipelineSetup?.activated
            ? "Already active — you can still turn stages on or off below."
            : "A sensible default pipeline, ready in one click. Turn stages on or off before activating, or just use the default."}
        </p>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <ErrorBanner message={error} />
        {customizing ? (
          <div className="flex flex-wrap gap-2">
            {ALL_NON_TERMINAL_STAGES.map((key) => (
              <label
                key={key}
                className="flex items-center gap-1.5 rounded-control border border-border bg-surface px-2 py-1.5 text-xs"
              >
                <Checkbox
                  checked={selected.has(key)}
                  onCheckedChange={(checked) => {
                    setSelected((prev) => {
                      const next = new Set(prev);
                      if (checked) next.add(key);
                      else next.delete(key);
                      return next;
                    });
                  }}
                />
                {STAGE_LABELS[key]}
              </label>
            ))}
          </div>
        ) : (
          <ol className="m-0 flex flex-wrap items-center gap-1.5 p-0 text-xs" style={{ listStyle: "none" }}>
            {activeStageKeys.map((key, i) => (
              <li key={key} className="flex items-center gap-1.5">
                <Badge tone="neutral">{STAGE_LABELS[key]}</Badge>
                {i < activeStageKeys.length - 1 ? <span aria-hidden="true">&rarr;</span> : null}
              </li>
            ))}
            <li className="flex items-center gap-1.5">
              <span aria-hidden="true">&rarr;</span>
              <Badge tone="success">Won</Badge>
              <span aria-hidden="true">/</span>
              <Badge tone="danger">Lost</Badge>
            </li>
          </ol>
        )}
      </CardContent>
      <CardFooter className="justify-start gap-2">
        {customizing ? (
          <>
            <Button size="sm" onClick={() => activate(Array.from(selected))} loading={submitting} disabled={selected.size === 0}>
              Save and activate
            </Button>
            <Button size="sm" variant="secondary" onClick={() => setCustomizing(false)} disabled={submitting}>
              Cancel
            </Button>
          </>
        ) : (
          <>
            <Button size="sm" onClick={() => activate()} loading={submitting}>
              {pipelineSetup?.activated ? "Keep default pipeline" : "Activate default pipeline"}
            </Button>
            <Button size="sm" variant="secondary" onClick={() => setCustomizing(true)}>
              <Settings2 className="size-3.5" aria-hidden="true" /> Customize stages
            </Button>
          </>
        )}
      </CardFooter>
    </Card>
  );
}
