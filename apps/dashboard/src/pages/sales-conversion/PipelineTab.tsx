import { useCallback, useMemo, useState, type DragEvent } from "react";
import { Card, CardHeader, CardTitle, CardContent } from "../../ui/Card";
import { Button } from "../../ui/Button";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from "../../ui/Select";
import { ErrorBanner } from "../../components/ErrorBanner";
import { api, ApiError } from "../../api/client";
import type { Deal, DealStage } from "../../api/types";
import { STAGE_LABELS, STAGE_ORDER, TERMINAL_STAGES, dealDisplayName, formatCurrency, formatDate, isDealStalled } from "./salesConversionShared";
import type { SalesConversionData } from "./useSalesConversionData";
import { QualifiedLeadsSection } from "./QualifiedLeadsSection";

/**
 * Section 4 ("Visual sales pipeline"): a Kanban board over the real,
 * already-configured 9 deal stages (apps/api/src/lib/salesPipeline.ts's
 * DEAL_STAGES — no second, conflicting stage set is introduced here). Stage
 * changes go through the exact same PATCH .../deals/:id this app already
 * exposes; the backend now rejects moving a deal OUT of 'won'/'lost'
 * (apps/api/src/routes/deals.ts), so this UI disables that control for a
 * terminal-stage card rather than silently allowing a request that will
 * 409 anyway.
 *
 * Cards are draggable between stage columns (native HTML5 drag-and-drop —
 * no extra dependency needed) in addition to the per-card stage <Select>,
 * which stays as the keyboard/screen-reader-accessible way to do the same
 * move. Both paths call the exact same moveDeal() -> PATCH .../deals/:id,
 * so a drop is persisted and backend-validated identically to picking a
 * stage from the dropdown — dropping a card onto 'won'/'lost' opens the
 * same Mark Won/Lost dialog as the dropdown does, and dropping onto a
 * terminal card's own column, or without actually changing stage, is a
 * no-op.
 */
export function PipelineTab({
  tenantId,
  projectId,
  data,
  onOpenDeal,
  onMarkWon,
  onMarkLost,
  onCreateDealForLead,
}: {
  tenantId: string | undefined;
  projectId: string | undefined;
  data: SalesConversionData;
  onOpenDeal: (deal: Deal) => void;
  onMarkWon: (deal: Deal) => void;
  onMarkLost: (deal: Deal) => void;
  onCreateDealForLead: (leadId: string) => void;
}) {
  const [movingDealId, setMovingDealId] = useState<string | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [checkingStalled, setCheckingStalled] = useState(false);
  const [stalledMessage, setStalledMessage] = useState<string | null>(null);
  const [draggingDealId, setDraggingDealId] = useState<string | null>(null);
  const [dragOverStage, setDragOverStage] = useState<DealStage | null>(null);

  const deals = data.deals ?? [];

  const dealsByStage = useMemo(() => {
    const map = new Map<DealStage, Deal[]>();
    for (const stage of STAGE_ORDER) map.set(stage, []);
    for (const deal of deals) map.get(deal.stage)?.push(deal);
    return map;
  }, [deals]);

  const moveDeal = useCallback(
    async (deal: Deal, nextStage: DealStage) => {
      if (!tenantId || !projectId || nextStage === deal.stage) return;
      setMoveError(null);
      if (nextStage === "lost") {
        onMarkLost(deal);
        return;
      }
      if (nextStage === "won") {
        onMarkWon(deal);
        return;
      }
      setMovingDealId(deal.id);
      try {
        await api.patch(`/tenants/${tenantId}/projects/${projectId}/deals/${deal.id}`, { stage: nextStage });
        await data.reload();
      } catch (err) {
        setMoveError(err instanceof ApiError ? err.message : "Could not move this deal to the new stage.");
      } finally {
        setMovingDealId(null);
      }
    },
    [tenantId, projectId, data, onMarkLost, onMarkWon],
  );

  const handleDragStart = useCallback((event: DragEvent<HTMLDivElement>, deal: Deal) => {
    setDraggingDealId(deal.id);
    event.dataTransfer.effectAllowed = "move";
    // Real browsers require data to be set for the drag to be honored by
    // some drop targets; the deal id is also read back on drop as a
    // fallback in case React state (draggingDealId) was lost — e.g. a drop
    // triggered by a test harness that dispatches synthetic drag events
    // without a full native drag session.
    event.dataTransfer.setData("text/plain", deal.id);
  }, []);

  const handleDragEnd = useCallback(() => {
    setDraggingDealId(null);
    setDragOverStage(null);
  }, []);

  const handleDragOverStage = useCallback((event: DragEvent<HTMLDivElement>, stage: DealStage) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    setDragOverStage(stage);
  }, []);

  const handleDropOnStage = useCallback(
    (event: DragEvent<HTMLDivElement>, stage: DealStage) => {
      event.preventDefault();
      const dealId = draggingDealId ?? event.dataTransfer.getData("text/plain");
      setDraggingDealId(null);
      setDragOverStage(null);
      if (!dealId) return;
      const deal = deals.find((d) => d.id === dealId);
      if (!deal) return;
      moveDeal(deal, stage);
    },
    [draggingDealId, deals, moveDeal],
  );

  const checkStalled = useCallback(async () => {
    if (!tenantId || !projectId) return;
    setCheckingStalled(true);
    setStalledMessage(null);
    try {
      const res = await api.post<{ followUpsCreated: unknown[]; thresholdDays: number }>(
        `/tenants/${tenantId}/projects/${projectId}/deals/check-stalled`,
      );
      setStalledMessage(
        res.followUpsCreated.length > 0
          ? `Created ${res.followUpsCreated.length} follow-up task(s) for deals stalled over ${res.thresholdDays} days.`
          : `No deals have been stalled for over ${res.thresholdDays} days.`,
      );
      await data.reload();
    } catch (err) {
      setStalledMessage(err instanceof ApiError ? err.message : "Could not run the stalled-deal check.");
    } finally {
      setCheckingStalled(false);
    }
  }, [tenantId, projectId, data]);

  // Growth Journey Stage 8/9 fix (spec section 8, "a useful empty-pipeline
  // preview"): previously this returned a single blank EmptyState instead
  // of the board. Falling through to the real Kanban render below instead
  // shows every real configured stage column empty ("Empty" per column,
  // the exact same render path a populated board uses) — a genuine preview
  // of the pipeline shape, not a placeholder graphic — with the qualified-
  // leads entry point still above it so creating the first deal is one
  // click away.

  return (
    <div className="flex flex-col gap-3">
      <QualifiedLeadsSection
        tenantId={tenantId}
        projectId={projectId}
        data={data}
        onCreateDealForLead={onCreateDealForLead}
      />

      <div className="flex items-center justify-between gap-2">
        <Button variant="secondary" size="sm" onClick={checkStalled} loading={checkingStalled}>
          {checkingStalled ? "Checking..." : "Check for stalled deals"}
        </Button>
        {stalledMessage ? (
          <p className="muted" role="status">
            {stalledMessage}
          </p>
        ) : null}
      </div>
      <ErrorBanner message={moveError} />

      <div
        style={{
          display: "grid",
          gridTemplateColumns: `repeat(${STAGE_ORDER.length}, minmax(220px, 1fr))`,
          gap: 12,
          overflowX: "auto",
          paddingBottom: 8,
        }}
      >
        {STAGE_ORDER.map((stage) => {
          const stageDeals = dealsByStage.get(stage) ?? [];
          const stageValue = stageDeals.reduce((sum, d) => sum + (d.value_amount ? Number(d.value_amount) : 0), 0);
          return (
            <Card
              key={stage}
              className={`min-w-[220px]${dragOverStage === stage ? " ring-2 ring-primary" : ""}`}
              onDragOver={(e) => handleDragOverStage(e, stage)}
              onDragLeave={() => setDragOverStage((current) => (current === stage ? null : current))}
              onDrop={(e) => handleDropOnStage(e, stage)}
            >
              <CardHeader>
                <CardTitle className="text-sm">{STAGE_LABELS[stage]}</CardTitle>
                <p className="muted m-0 text-xs">
                  {stageDeals.length} deal{stageDeals.length === 1 ? "" : "s"} · {formatCurrency(stageValue)}
                </p>
              </CardHeader>
              <CardContent className="flex flex-col gap-2">
                {stageDeals.length === 0 ? (
                  <p className="muted text-xs">Empty</p>
                ) : (
                  stageDeals.map((deal) => {
                    const lead = data.leadById.get(deal.lead_id);
                    const company = deal.company_id ? data.companyById.get(deal.company_id) : undefined;
                    const contact = deal.contact_id ? data.contactById.get(deal.contact_id) : undefined;
                    const owner = deal.owner_user_id ? data.memberById.get(deal.owner_user_id) : undefined;
                    const terminal = TERMINAL_STAGES.has(deal.stage);
                    return (
                      <div
                        key={deal.id}
                        draggable={!terminal}
                        onDragStart={(e) => handleDragStart(e, deal)}
                        onDragEnd={handleDragEnd}
                        className={`flex flex-col gap-1.5 rounded-control border border-border bg-surface p-2 text-xs${
                          terminal ? "" : " cursor-grab active:cursor-grabbing"
                        }${draggingDealId === deal.id ? " opacity-50" : ""}`}
                      >
                        <Button variant="link" size="sm" className="h-auto justify-start text-left" onClick={() => onOpenDeal(deal)}>
                          {dealDisplayName(deal, lead?.name ?? lead?.email)}
                        </Button>
                        <span className="muted">{company?.name ?? "No company linked"}</span>
                        {contact ? <span className="muted">Contact: {contact.name}</span> : null}
                        <strong>{formatCurrency(deal.value_amount, deal.currency)}</strong>
                        <span className="muted">{deal.expected_close_date ? `Close: ${formatDate(deal.expected_close_date)}` : "No close date"}</span>
                        <span className="muted">{owner ? (owner.full_name ?? owner.email) : "Unassigned"}</span>
                        {isDealStalled(deal) ? <span className="text-danger-fg font-medium">At risk — stalled</span> : null}
                        <label>
                          <span className="sr-only">Move to stage</span>
                          <Select
                            value={deal.stage}
                            onValueChange={(v) => moveDeal(deal, v as DealStage)}
                            disabled={movingDealId === deal.id || terminal}
                          >
                            <SelectTrigger className="h-7 text-xs">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {STAGE_ORDER.map((s) => (
                                <SelectItem key={s} value={s}>
                                  {STAGE_LABELS[s]}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </label>
                        {terminal ? <span className="muted">Terminal stage — reopen not supported.</span> : null}
                      </div>
                    );
                  })
                )}
              </CardContent>
            </Card>
          );
        })}
      </div>
    </div>
  );
}
