// Pure helpers for the workspace overview pages. Each turns real API
// responses into a step status; `null` input means "not loaded / failed",
// which always becomes "unknown" — never a guessed "done".
import type { Campaign, IntegrationEntry } from "../../api/types";

export type StepState = "done" | "todo" | "unknown";
export interface StepStatus {
  state: StepState;
  note: string;
}

const unknown = (note = "Couldn't check yet"): StepStatus => ({ state: "unknown", note });
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/* ---------- Acquisition ---------- */

export function icpStatus(profiles: { is_primary?: boolean | null }[] | null): StepStatus {
  if (!profiles) return unknown();
  const primary = profiles.filter((p) => p.is_primary).length;
  if (primary > 0) return { state: "done", note: "Main ideal customer is set" };
  if (profiles.length > 0) return { state: "todo", note: `${plural(profiles.length, "profile")}, none marked as main` };
  return { state: "todo", note: "Not set up yet" };
}

export function discoveryStatus(sources: { enabled: boolean }[] | null): StepStatus {
  if (!sources) return unknown();
  const on = sources.filter((s) => s.enabled).length;
  if (on > 0) return { state: "done", note: `${plural(on, "search source")} switched on` };
  if (sources.length > 0) return { state: "todo", note: "Sources added but all switched off" };
  return { state: "todo", note: "No search sources yet" };
}

export function scoringStatus(rubrics: { is_active: boolean }[] | null): StepStatus {
  if (!rubrics) return unknown();
  if (rubrics.some((r) => r.is_active)) return { state: "done", note: "Scoring rules are active" };
  return { state: "todo", note: rubrics.length ? "Scoring rules exist but none is active" : "No scoring rules yet" };
}

export function queueStatus(todayCount: number | null): StepStatus {
  if (todayCount == null) return unknown();
  return todayCount > 0 ? { state: "done", note: `${plural(todayCount, "lead")} ready today` } : { state: "todo", note: "No leads in today's queue" };
}

/* ---------- Generic "has at least one" ---------- */

export function hasAny(rows: unknown[] | null, one: string, emptyNote: string, many?: string): StepStatus {
  if (!rows) return unknown();
  return rows.length > 0 ? { state: "done", note: plural(rows.length, one, many) } : { state: "todo", note: emptyNote };
}

export function publishedLandingPages(pages: { status: string }[] | null): StepStatus {
  if (!pages) return unknown();
  const live = pages.filter((p) => p.status === "published").length;
  if (live > 0) return { state: "done", note: `${plural(live, "page")} live` };
  return { state: "todo", note: pages.length ? `${plural(pages.length, "draft")}, none live yet` : "No landing pages yet" };
}

/* ---------- Engagement ---------- */

export interface DomainChecks {
  spf_status: string;
  dkim_status: string;
}

export function sendingStatus(domains: DomainChecks[] | null): StepStatus {
  if (!domains) return unknown();
  const passing = domains.filter((d) => d.spf_status === "pass" && d.dkim_status === "pass").length;
  if (passing > 0) return { state: "done", note: `${plural(passing, "domain")} passed SPF and DKIM checks` };
  if (domains.length > 0) return { state: "todo", note: "Domain added, DNS checks not passed yet" };
  return { state: "todo", note: "No sending domain yet" };
}

export const ENGAGEMENT_PROVIDERS = ["listmonk", "chatwoot", "postiz"] as const;

export function channelStatus(integrations: IntegrationEntry[] | null): StepStatus {
  if (!integrations) return unknown();
  const connected = integrations.filter((i) => (ENGAGEMENT_PROVIDERS as readonly string[]).includes(i.provider) && i.status === "connected");
  if (connected.length > 0) return { state: "done", note: `Connected: ${connected.map((i) => i.label).join(", ")}` };
  return { state: "todo", note: "Listmonk, Chatwoot and Postiz are not connected" };
}

export function campaignCounts(campaigns: Pick<Campaign, "status">[] | null) {
  if (!campaigns) return null;
  const by = (s: Campaign["status"]) => campaigns.filter((c) => c.status === s).length;
  return { total: campaigns.length, draft: by("draft"), pending: by("pending_approval"), approved: by("approved"), rejected: by("rejected") };
}

export function approvalStatus(counts: ReturnType<typeof campaignCounts>): StepStatus {
  if (!counts) return unknown();
  if (counts.approved > 0) return { state: "done", note: `${plural(counts.approved, "campaign")} approved` };
  if (counts.pending > 0) return { state: "todo", note: `${plural(counts.pending, "campaign")} waiting for approval` };
  return { state: "todo", note: "Nothing approved yet" };
}

/* ---------- Recommended next actions ---------- */

/** The first `limit` steps that still need doing, in workflow order. Unknown steps are skipped. */
export function nextActions<T extends { key: string }>(steps: T[], statuses: Record<string, StepStatus>, limit = 3): T[] {
  return steps.filter((s) => statuses[s.key]?.state === "todo").slice(0, limit);
}

/** Count for a capped list endpoint: "200+" when the list hit its cap. */
export function cappedCount(rows: unknown[] | null, cap = 200): string | null {
  if (!rows) return null;
  return rows.length >= cap ? `${cap}+` : rows.length.toLocaleString("en-US");
}
