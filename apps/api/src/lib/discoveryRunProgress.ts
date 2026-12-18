/**
 * discoveryRunProgress.ts — Live Discovery Progress Center (Prospect
 * Discovery redesign). Pure, DB-free aggregation over the real rows
 * apps/worker/src/cron/weeklyDiscoveryCron.ts's recordStage() and
 * apps/api/src/lib/discoveryRun.ts's persistDiscoverySourceAttempts()
 * already write to pipeline_stage_executions (720_create_prospect_
 * pipeline_tables.sql) for a single weekly_discovery_runs row — the route
 * handler (routes/discoveryAutomation.ts's GET /runs/:runId/progress) does
 * only the DB read; every derivation below is unit-testable without mocking
 * Postgres.
 *
 * HONESTY CONTRACT (why this is heuristic, not exact): the real pipeline
 * processes organizations ONE AT A TIME, each running through every stage
 * (company_verification -> icp_matching -> decision_maker_discovery ->
 * contact_enrichment -> contact_verification -> qualification) before the
 * next organization starts — it is not a single global "stage N of 5"
 * barrier shared across all organizations. This module maps that real,
 * per-organization architecture onto the 5 user-facing stages the UI shows
 * by aggregating counts across every organization touched so far in this
 * run, and calling a stage "completed" once a LATER stage has recorded any
 * activity (proof the pipeline has moved past it for at least one
 * organization) or the run itself reached a terminal state. This can
 * occasionally show a stage as still "running" for slightly longer than a
 * literal reading of "every org is done with stage N" would — that is the
 * honest tradeoff of representing real, concurrent-feeling per-org
 * progress as a single shared stepper, and is strictly preferred over
 * fabricating a precise-looking number this data cannot actually support.
 */

export type UiStageId =
  | "discovering_organizations"
  | "verifying_companies"
  | "identifying_decision_makers"
  | "verifying_contacts"
  | "qualifying_leads";

export type UiStageStatus = "waiting" | "running" | "completed" | "failed" | "skipped";

export interface StageExecutionRow {
  stage: string;
  status: "succeeded" | "failed" | "skipped";
  organization_id: string | null;
  detail: Record<string, unknown> | null;
  error_message: string | null;
  started_at: string | Date;
  completed_at: string | Date;
}

export interface UiStageDefinition {
  id: UiStageId;
  label: string;
  dbStages: string[];
}

export const UI_STAGES: UiStageDefinition[] = [
  { id: "discovering_organizations", label: "Discovering organizations", dbStages: ["discovery_source_attempt", "directory_extraction"] },
  { id: "verifying_companies", label: "Verifying companies", dbStages: ["company_verification"] },
  { id: "identifying_decision_makers", label: "Identifying decision-makers", dbStages: ["decision_maker_discovery"] },
  { id: "verifying_contacts", label: "Verifying business contacts", dbStages: ["contact_enrichment", "contact_verification"] },
  { id: "qualifying_leads", label: "Qualifying leads", dbStages: ["qualification"] },
];

export interface UiStageSummary {
  id: UiStageId;
  label: string;
  status: UiStageStatus;
  succeeded: number;
  failed: number;
  skipped: number;
  startedAt: string | null;
  completedAt: string | null;
}

function isTerminalRunStatus(status: string): boolean {
  return status === "completed" || status === "failed" || status === "partial" || status === "cancelled";
}

export function buildStageSummaries(rows: StageExecutionRow[], runStatus: string): UiStageSummary[] {
  const terminal = isTerminalRunStatus(runStatus);
  const raw = UI_STAGES.map((def) => {
    const matched = rows.filter((r) => def.dbStages.includes(r.stage));
    const startedMs = matched.map((r) => new Date(r.started_at).getTime()).filter((n) => !Number.isNaN(n));
    const completedMs = matched.map((r) => new Date(r.completed_at).getTime()).filter((n) => !Number.isNaN(n));
    return {
      def,
      total: matched.length,
      succeeded: matched.filter((r) => r.status === "succeeded").length,
      failed: matched.filter((r) => r.status === "failed").length,
      skipped: matched.filter((r) => r.status === "skipped").length,
      startedAt: startedMs.length > 0 ? new Date(Math.min(...startedMs)).toISOString() : null,
      completedAt: completedMs.length > 0 ? new Date(Math.max(...completedMs)).toISOString() : null,
    };
  });

  return raw.map((r, i) => {
    const laterHasActivity = raw.slice(i + 1).some((later) => later.total > 0);
    let status: UiStageStatus;
    if (r.total === 0) {
      status = terminal ? "skipped" : "waiting";
    } else if (r.failed > 0 && r.succeeded === 0 && r.skipped === 0 && !laterHasActivity) {
      status = terminal ? "failed" : "running";
    } else if (laterHasActivity || terminal) {
      status = "completed";
    } else {
      status = "running";
    }
    return {
      id: r.def.id,
      label: r.def.label,
      status,
      succeeded: r.succeeded,
      failed: r.failed,
      skipped: r.skipped,
      startedAt: r.startedAt,
      completedAt: r.completedAt,
    };
  });
}

/** The stage the run is honestly "currently in" — the last one with any
 * recorded activity, or null if nothing has happened yet. Never guesses a
 * stage ahead of what's actually been recorded. */
export function currentStageId(stages: UiStageSummary[]): UiStageId | null {
  const active = stages.find((s) => s.status === "running");
  if (active) return active.id;
  const lastActive = [...stages].reverse().find((s) => s.status !== "waiting" && s.status !== "skipped");
  return lastActive?.id ?? null;
}

export interface DiscoveryRunCounters {
  organizationsDiscovered: number;
  companiesVerified: number;
  decisionMakersIdentified: number;
  contactsVerified: number;
  qualifiedLeads: number;
  disqualified: number;
  /** Phase 8 addition — purely additive, does not change any counter above.
   * Counts organizations whose MOST RECENT company_verification stage
   * execution recorded detail.status === "needs_review" (the exact field
   * verifyOrganizationWebsite's caller — weeklyDiscoveryCron.ts — writes
   * verbatim from companyVerification.ts's CompanyVerificationStatus; see
   * that module's own "needs_review" status, e.g. an inaccessible site or a
   * confirmed identity with no ICP evidence). "Most recent" matters because
   * a re-verification can change an org's outcome over the life of a run —
   * an org that was needs_review on an earlier stage execution and then
   * verified on a later one must NOT still be double-counted here, and an
   * org whose latest row is needs_review must never also appear in
   * companiesVerified (that counter only ever matches detail.status ===
   * "verified", a disjoint value). */
  companiesNeedingReview: number;
  /** Phase 8 addition — purely additive. Distinct from the existing binary
   * decisionMakersIdentified (which only checks detail.status === "found",
   * i.e. "a contact was found at all"). This counts organizations whose
   * MOST RECENT decision_maker_discovery stage execution recorded
   * detail.bestContactClassification === "decision_maker" specifically —
   * the field weeklyDiscoveryCron.ts now copies verbatim from
   * decision_maker_cache.best_contact_classification (computed by
   * decisionMakerIdentification.ts's summarizeBestClassification inside
   * discoveryRun.ts#lookupAndCacheDecisionMakers). An org whose best
   * classified contact is "influencer"/"department_contact"/
   * "unrelated_employee"/"unknown" is found (and so can still count toward
   * decisionMakersIdentified) but must NOT count here. */
  relevantDecisionMakers: number;
}

/** Picks, for each organization_id, the chronologically LAST stage
 * execution row matching the given stage name (by completed_at, falling
 * back to started_at when completed_at ties/is missing) — used so a
 * re-verification/re-attempt's outcome always wins over a stale earlier
 * one, never the reverse. */
function latestDetailByOrganization(rows: StageExecutionRow[], stage: string): Map<string, Record<string, unknown> | null> {
  const latest = new Map<string, { time: number; detail: Record<string, unknown> | null }>();
  for (const r of rows) {
    if (r.stage !== stage || !r.organization_id) continue;
    const time = new Date(r.completed_at ?? r.started_at).getTime();
    const existing = latest.get(r.organization_id);
    if (!existing || time >= existing.time) {
      latest.set(r.organization_id, { time: Number.isNaN(time) ? 0 : time, detail: r.detail });
    }
  }
  const result = new Map<string, Record<string, unknown> | null>();
  for (const [orgId, entry] of latest) result.set(orgId, entry.detail);
  return result;
}

/** Every counter here is read directly off this run's own recorded
 * detail jsonb — no external table join, and no project-wide/lifetime
 * figure ever substitutes for a real run-scoped one. */
export function computeCounters(rows: StageExecutionRow[]): DiscoveryRunCounters {
  const orgIds = new Set(rows.map((r) => r.organization_id).filter((id): id is string => !!id));

  const verifiedOrgIds = new Set(
    rows.filter((r) => r.stage === "company_verification" && r.detail?.status === "verified").map((r) => r.organization_id),
  );
  const decisionMakerOrgIds = new Set(
    rows.filter((r) => r.stage === "decision_maker_discovery" && r.detail?.status === "found").map((r) => r.organization_id),
  );
  const verifiedContactIds = new Set(
    rows
      .filter((r) => r.stage === "contact_verification" && r.status === "succeeded" && r.detail?.combinedStatus === "verified")
      .map((r) => r.detail?.contactId),
  );
  const qualifiedOrgIds = new Set(
    rows.filter((r) => r.stage === "qualification" && r.detail?.qualified === true).map((r) => r.organization_id),
  );
  const disqualifiedOrgIds = new Set(
    rows.filter((r) => r.stage === "qualification" && r.detail?.qualified === false).map((r) => r.organization_id),
  );

  const latestCompanyVerification = latestDetailByOrganization(rows, "company_verification");
  const companiesNeedingReviewOrgIds = new Set(
    [...latestCompanyVerification.entries()].filter(([, detail]) => detail?.status === "needs_review").map(([orgId]) => orgId),
  );

  const latestDecisionMakerDiscovery = latestDetailByOrganization(rows, "decision_maker_discovery");
  const relevantDecisionMakerOrgIds = new Set(
    [...latestDecisionMakerDiscovery.entries()]
      .filter(([, detail]) => detail?.bestContactClassification === "decision_maker")
      .map(([orgId]) => orgId),
  );

  return {
    organizationsDiscovered: orgIds.size,
    companiesVerified: verifiedOrgIds.size,
    decisionMakersIdentified: decisionMakerOrgIds.size,
    contactsVerified: verifiedContactIds.size,
    qualifiedLeads: qualifiedOrgIds.size,
    disqualified: disqualifiedOrgIds.size,
    companiesNeedingReview: companiesNeedingReviewOrgIds.size,
    relevantDecisionMakers: relevantDecisionMakerOrgIds.size,
  };
}

export interface SourceActivity {
  sourceName: string;
  connectorType: string | null;
  status: "succeeded" | "failed" | "skipped";
  outcome: string | null;
  durationMs: number | null;
  errorMessage: string | null;
  /** The coarse bucket discoveryRun.ts's categorizeAttemptError() already
   * computed for this attempt (e.g. "missing_geography", "not_configured",
   * "rate_limited") — lets the UI show actionable guidance for a KNOWN
   * failure reason instead of only the raw provider error text. Null for a
   * successful attempt, or an uncategorized one. */
  errorCategory: string | null;
  startedAt: string;
  completedAt: string;
}

/** Every discovery_source_attempt row, most recent first — never fabricates
 * a "candidates found" count this data doesn't actually carry (see this
 * file's header — detail only ever has outcome/duration/error, not a raw
 * result count, so that field is deliberately omitted rather than guessed). */
export function buildSourceActivity(rows: StageExecutionRow[]): SourceActivity[] {
  return rows
    .filter((r) => r.stage === "discovery_source_attempt")
    .map((r) => ({
      sourceName: (r.detail?.sourceName as string | undefined) ?? "unknown source",
      connectorType: (r.detail?.connectorType as string | null | undefined) ?? null,
      status: r.status,
      outcome: (r.detail?.outcome as string | undefined) ?? null,
      durationMs: (r.detail?.durationMs as number | undefined) ?? null,
      errorMessage: r.error_message,
      errorCategory: (r.detail?.errorCategory as string | undefined) ?? null,
      startedAt: new Date(r.started_at).toISOString(),
      completedAt: new Date(r.completed_at).toISOString(),
    }))
    .sort((a, b) => new Date(b.completedAt).getTime() - new Date(a.completedAt).getTime());
}

export interface ActivityFeedEvent {
  message: string;
  stage: string;
  status: "succeeded" | "failed" | "skipped";
  timestamp: string;
}

const STAGE_VERBS: Record<string, string> = {
  discovery_source_attempt: "Discovery source search",
  directory_extraction: "Directory listing extraction",
  company_verification: "Company verification",
  icp_matching: "ICP fit scoring",
  decision_maker_discovery: "Decision-maker lookup",
  contact_enrichment: "Contact enrichment",
  contact_verification: "Contact verification",
  qualification: "Lead qualification",
};

const STATUS_PHRASE: Record<StageExecutionRow["status"], string> = {
  succeeded: "completed",
  failed: "failed",
  skipped: "skipped",
};

/** A compact, honest activity feed — ONLY real persisted
 * pipeline_stage_executions rows, one message each, newest first. An
 * organization's real name (when known) is included for readability;
 * run-level rows (organization_id null, e.g. source attempts) describe the
 * source instead. */
export function buildActivityFeed(rows: StageExecutionRow[], organizationNames: Map<string, string>, limit = 50): ActivityFeedEvent[] {
  return [...rows]
    .sort((a, b) => new Date(b.completed_at).getTime() - new Date(a.completed_at).getTime())
    .slice(0, limit)
    .map((r) => {
      const verb = STAGE_VERBS[r.stage] ?? r.stage;
      const subject =
        r.stage === "discovery_source_attempt"
          ? (r.detail?.sourceName as string | undefined) ?? null
          : r.organization_id
            ? organizationNames.get(r.organization_id) ?? null
            : null;
      const message = subject ? `${verb} ${STATUS_PHRASE[r.status]} — ${subject}` : `${verb} ${STATUS_PHRASE[r.status]}`;
      return {
        message,
        stage: r.stage,
        status: r.status,
        timestamp: new Date(r.completed_at).toISOString(),
      };
    });
}

/** Honest stale-run detection (spec section 8): a run still marked
 * 'running' whose last_heartbeat_at hasn't moved in staleAfterMs is
 * reported stale rather than silently assumed healthy. Never used to
 * auto-fail the run — only to inform the UI. */
export function isRunStale(
  runStatus: string,
  lastHeartbeatAt: string | Date | null,
  now: Date = new Date(),
  staleAfterMs = 3 * 60 * 1000,
): boolean {
  if (runStatus !== "running") return false;
  if (!lastHeartbeatAt) return true;
  return now.getTime() - new Date(lastHeartbeatAt).getTime() > staleAfterMs;
}
