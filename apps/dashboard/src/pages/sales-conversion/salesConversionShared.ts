import type { Deal, DealStage } from "../../api/types";

// Shared constants/helpers for the Sales Conversion workspace (Growth
// Journey Stage 9) — the Overview / Pipeline / Meetings / Tasks / Revenue
// tabs in SalesPipelinePage.tsx, plus DealDetailPage.tsx. Kept in one place
// so the stage list/labels and currency formatting never drift between the
// Kanban board, the deal detail page and the dashboard's own local `Deal`
// stage union (apps/dashboard/src/pages/LeadDetailPage.tsx has its own,
// pre-existing, separately-declared copy of the stage labels — not touched
// here to keep this change additive).

export const STAGE_ORDER: DealStage[] = [
  "new_lead",
  "contacted",
  "interested",
  "qualified",
  "meeting_scheduled",
  "proposal_sent",
  "negotiation",
  "won",
  "lost",
];

export const STAGE_LABELS: Record<DealStage, string> = {
  new_lead: "New Lead",
  contacted: "Contacted",
  interested: "Interested",
  qualified: "Qualified",
  meeting_scheduled: "Meeting Scheduled",
  proposal_sent: "Proposal Sent",
  negotiation: "Negotiation",
  won: "Won",
  lost: "Lost",
};

export const TERMINAL_STAGES = new Set<DealStage>(["won", "lost"]);

// Mirrors apps/api/src/lib/salesPipeline.ts's STAGE_STALL_THRESHOLD_DAYS —
// kept as a plain, documented constant here rather than fetched from the
// API, since it is only ever used client-side to decide whether to
// highlight a card/stat, never to change what the backend considers
// stalled (the real stalled-deal detection and its follow-up task remain
// entirely server-side, see POST .../deals/check-stalled).
export const STAGE_STALL_THRESHOLD_DAYS = 7;

export function isDealStalled(deal: Deal, now: Date = new Date()): boolean {
  if (TERMINAL_STAGES.has(deal.stage)) return false;
  const changedAt = new Date(deal.stage_changed_at).getTime();
  if (Number.isNaN(changedAt)) return false;
  const days = (now.getTime() - changedAt) / (1000 * 60 * 60 * 24);
  return days >= STAGE_STALL_THRESHOLD_DAYS;
}

export function daysInCurrentStage(deal: Deal, now: Date = new Date()): number {
  const changedAt = new Date(deal.stage_changed_at).getTime();
  if (Number.isNaN(changedAt)) return 0;
  return Math.max(0, Math.round((now.getTime() - changedAt) / (1000 * 60 * 60 * 24)));
}

export function formatCurrency(amount: string | number | null, currency = "USD"): string {
  if (amount === null) return "—";
  const n = typeof amount === "string" ? Number(amount) : amount;
  if (!Number.isFinite(n)) return "—";
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency, maximumFractionDigits: 2 }).format(n);
  } catch {
    // Unknown/invalid ISO currency code typed by hand — fall back to a
    // plain prefixed number rather than letting Intl throw and blank the UI.
    return `${currency} ${n.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
  }
}

export function formatDate(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleDateString();
}

export function formatDateTime(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString();
}

export function dealDisplayName(deal: Deal, leadName?: string | null): string {
  return deal.name?.trim() || leadName || "Untitled deal";
}
