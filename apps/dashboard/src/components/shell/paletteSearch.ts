import type { Campaign, Company, GeneratedReport, Lead } from "../../api/types";

/**
 * Ctrl+K record search: pure filtering over lists the dashboard already
 * loads (leads, companies, campaigns, reports). Nothing is changed or sent.
 */

export type RecordCategory = "leads" | "companies" | "campaigns" | "reports";

export interface RecordHit {
  category: RecordCategory;
  id: string;
  label: string;
  detail: string;
  to: string;
}

export interface PaletteRecords {
  leads?: Lead[];
  companies?: Company[];
  campaigns?: Campaign[];
  reports?: GeneratedReport[];
}

export const RECORD_CATEGORY_LABEL: Record<RecordCategory, string> = {
  leads: "Leads",
  companies: "Companies",
  campaigns: "Campaigns",
  reports: "Reports",
};

const PER_CATEGORY = 5;

function matches(hay: (string | null | undefined)[], words: string[]): boolean {
  const text = hay.filter(Boolean).join(" ").toLowerCase();
  return words.every((w) => text.includes(w));
}

function day(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

export function humanize(value: string): string {
  const s = value.replace(/_/g, " ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Records matching every word of the query, at most 5 per category. Needs 2+ characters. */
export function searchRecords(records: PaletteRecords, query: string, projectBase: string): RecordHit[] {
  const q = query.trim().toLowerCase();
  if (q.length < 2) return [];
  const words = q.split(/\s+/);
  const hits: RecordHit[] = [];

  hits.push(
    ...(records.leads ?? [])
      .filter((l) => matches([l.name, l.email, l.company], words))
      .slice(0, PER_CATEGORY)
      .map((l) => ({
        category: "leads" as const,
        id: l.id,
        label: l.name || l.email || "Unnamed lead",
        detail: [l.company, l.name ? l.email : null].filter(Boolean).join(" · ") || humanize(l.status),
        to: `${projectBase}/leads/${l.id}`,
      })),
  );
  hits.push(
    ...(records.companies ?? [])
      .filter((c) => matches([c.name, c.domain, c.industry], words))
      .slice(0, PER_CATEGORY)
      .map((c) => ({
        category: "companies" as const,
        id: c.id,
        label: c.name,
        detail: [c.domain, c.industry].filter(Boolean).join(" · "),
        to: `${projectBase}/companies`,
      })),
  );
  hits.push(
    ...(records.campaigns ?? [])
      .filter((c) => matches([c.name, c.objective, c.channel, c.status], words))
      .slice(0, PER_CATEGORY)
      .map((c) => ({
        category: "campaigns" as const,
        id: c.id,
        label: c.name,
        detail: `${humanize(c.channel)} · ${humanize(c.status)}`,
        to: `${projectBase}/campaigns/${c.id}`,
      })),
  );
  hits.push(
    ...(records.reports ?? [])
      .map((r) => ({ r, label: `Report ${day(r.period_start)} – ${day(r.period_end)}` }))
      .filter(({ r, label }) => matches([label, "report", r.status], words))
      .slice(0, PER_CATEGORY)
      .map(({ r, label }) => ({
        category: "reports" as const,
        id: r.id,
        label,
        detail: humanize(r.status),
        to: `${projectBase}/reports`,
      })),
  );
  return hits;
}
