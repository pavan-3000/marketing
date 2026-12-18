import type { Pool, PoolClient } from "pg";
import { getConnector, AisheDirectoryConnector, recordDirectoryEvidenceIfApplicable } from "@devlaunch/agent-sdk";
import { withTenantContext } from "../db.js";
import { logger } from "../logger.js";
import { verifyOrganizationWebsite } from "../agents/companyVerification.js";
import { extractInstitutionCandidates } from "../agents/directoryExtraction.js";
import { detectIcpEvidence } from "../agents/institutionEvidence.js";
import { classifyInstitutionVerification } from "../agents/institutionVerification.js";
import { generateIcpSearchQueries, generateIcpEvidenceTerms } from "../agents/icpQueryGeneration.js";

/**
 * weeklyDiscoveryCron: Stage 5 spec Part 5's weekly automated discovery
 * scheduler. Follows the EXACT SAME real worker-side periodic-loop pattern
 * and cross-app dynamic-import trick as apps/worker/src/cron/
 * workflowTriggerCron.ts and apps/worker/src/jobs/{sequenceSchedulerCron,
 * stalledDealCron}.ts — see workflowTriggerCron.ts's header comment for the
 * full reasoning (no BullMQ repeatable-job infra exists for this kind of
 * cross-tenant periodic scan; apps/worker has no build-time dependency on
 * apps/api, so the real, already-built discoveryRun.ts / leadQualification.ts
 * functions are loaded straight from apps/api's compiled dist output at
 * runtime). Requires apps/api to have been built before apps/worker starts
 * (already true for every deploy/build path in this repo).
 *
 * ELIGIBILITY (what this cron checks before doing anything for a project):
 *   - discovery_automation_settings.enabled = true
 *   - its icp_profile_id points at an icp_profiles row with status = 'approved'
 *     (re-checked here at RUN time, not just at settings-save time, since a
 *     profile can be archived/edited back to draft after automation was
 *     turned on — see icpProfiles.ts's PATCH/archive doc comments)
 *   - the project has at least one enabled discovery_sources row of a
 *     supported connector_type (same SUPPORTED_CONNECTOR_TYPES gate
 *     discoveryRun.ts already enforces) — otherwise there's nothing honest
 *     this cron could run.
 *   - its configured weekly slot (discovery_automation_settings.
 *     schedule_day_of_week/schedule_hour_utc, both already stored in UTC —
 *     see isScheduledSlotDue below) has actually arrived for the current ISO
 *     week. An otherwise-eligible project whose slot hasn't arrived yet this
 *     week is reconsidered on the next hourly tick, not skipped for the week.
 *
 * IDEMPOTENCY: one weekly_discovery_runs row per (project_id, week_start_date)
 * — see 719_create_weekly_discovery_automation.sql's unique index. This tick
 * INSERTs that row with ON CONFLICT (project_id, week_start_date) DO NOTHING
 * RETURNING id; a project that already has a row for this week (created by
 * an earlier tick this week, even one that then crashed mid-run) is skipped
 * entirely this tick — a retry can never create a second job for the same
 * week. A genuinely failed run stays 'failed'/'partial' for that week rather
 * than being silently retried, so a human can see exactly what happened via
 * weekly_discovery_runs — automatic retry-with-backoff is not built here.
 *
 * PARTIAL-FAILURE HANDLING: one project's discovery/qualification failure is
 * caught and recorded on ITS OWN weekly_discovery_runs row (status='failed',
 * error_message set) — it never aborts other projects' runs this tick, same
 * "never fail the whole batch" principle every cron in this codebase follows
 * (see workflowTriggerCron.ts). A provider failure during discovery is never
 * reported as if the whole job succeeded — organizations_discovered/
 * organizations_qualified reflect only what genuinely happened, and status
 * is 'partial' (not 'completed') when discovery ran but qualification
 * entirely failed, or when zero organizations were found at all despite an
 * enabled source answering (an honest zero, not an error).
 */

const DISCOVERY_RUN_MODULE_PATH = "../../../api/dist/lib/discoveryRun.js";
const LEAD_QUALIFICATION_MODULE_PATH = "../../../api/dist/lib/leadQualification.js";

/**
 * Duplicated from apps/api/src/lib/icpGeographyResolution.ts (same reason
 * every cross-app duplication in this file exists — see header comment):
 * tolerates both the singular `firmographics.geography` string shape
 * (dashboard editor / AI ICP generator) and the plural `geographies` array
 * shape (growthAnalyzer's accept-ICP flow), and expands a composite
 * descriptive string like "India (Bengaluru, Hyderabad, ... and nationwide
 * remote)" into the real, physical places named — dropping "nationwide
 * remote" (never a physical location a map-based directory search can
 * match). Keep in sync with icpGeographyResolution.ts's algorithm exactly.
 */
const GEO_GLOBAL_PLACEHOLDER_PREFIX = "Global (";
const GEO_REMOTE_RE = /\bremote\b/i;
const GEO_NATIONWIDE_RE = /\bnationwide\b/i;

function geoIsReal(candidate: string): boolean {
  return candidate.length > 0 && !candidate.startsWith(GEO_GLOBAL_PLACEHOLDER_PREFIX);
}

function geoIsRemotePlaceholder(candidate: string): boolean {
  return GEO_REMOTE_RE.test(candidate) || GEO_NATIONWIDE_RE.test(candidate);
}

function geoAsStringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  if (typeof value === "string" && value.trim().length > 0) return [value];
  return [];
}

function geoDedupe(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    const key = v.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(v);
    }
  }
  return out;
}

function extractIcpGeographyTextsLocal(
  firmographics: { geography?: unknown; geographies?: unknown } | null | undefined,
): string[] {
  const merged = [...geoAsStringList(firmographics?.geography), ...geoAsStringList(firmographics?.geographies)];
  return merged.map((g) => g.trim()).filter(geoIsReal);
}

function resolveIcpGeographyTextLocal(
  firmographics: { geography?: unknown; geographies?: unknown } | null | undefined,
): string | undefined {
  return extractIcpGeographyTextsLocal(firmographics)[0] ?? undefined;
}

function parseGeographyAreasLocal(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const parenMatch = trimmed.match(/^(.*?)\s*\(([^)]*)\)\s*$/);
  if (parenMatch) {
    const country = parenMatch[1].trim();
    const cities = parenMatch[2]
      .split(/\s*,\s*|\s+and\s+/i)
      .map((c) => c.trim())
      .filter(Boolean)
      .filter((c) => !geoIsRemotePlaceholder(c));
    if (cities.length > 0) return geoDedupe(cities);
    return country && !geoIsRemotePlaceholder(country) ? [country] : [];
  }
  if (geoIsRemotePlaceholder(trimmed)) return [];
  return [trimmed];
}

function resolveIcpGeographyAreasLocal(
  firmographics: { geography?: unknown; geographies?: unknown } | null | undefined,
): string[] {
  const texts = extractIcpGeographyTextsLocal(firmographics);
  return geoDedupe(texts.flatMap((t) => parseGeographyAreasLocal(t)));
}

/** Structurally matches apps/api/src/lib/providerWaterfall.ts's
 * WaterfallAttempt — duck-typed here (not imported) since this module loads
 * apps/api's compiled dist output at runtime rather than importing its
 * source (see this file's header comment). */
interface DiscoveryAttempt {
  provider: string;
  status: "success" | "no_result" | "error";
  error?: string;
  durationMs: number;
}

interface DiscoveryRunModule {
  runDiscoveryWaterfall: (
    sources: unknown[],
    overrides: { industry?: string; geography?: string; geographyAreas?: string[]; limit?: number },
    opts?: { tenantDb?: PoolClient },
  ) => Promise<{
    result: { organizations: { name: string }[] } | null;
    answeredBySourceId: string | null;
    attempts: DiscoveryAttempt[];
  }>;
  persistDiscoveryResult: (
    tenantDb: PoolClient,
    tenantId: string,
    projectId: string,
    discoverySourceId: string,
    discovery: unknown,
    opts?: { prospectingCampaignId?: string | null },
  ) => Promise<{ organizations: Record<string, unknown>[] }>;
  /** Persists one pipeline_stage_executions row per real source attempt
   * (discoveryRun.ts's persistDiscoverySourceAttempts) — never throws. */
  persistDiscoverySourceAttempts: (
    tenantDb: PoolClient,
    ctx: { tenantId: string; projectId: string; weeklyDiscoveryRunId: string | null },
    sources: unknown[],
    attempts: DiscoveryAttempt[],
  ) => Promise<void>;
  /** Classifies the waterfall's real attempts into an honest run-level
   * status + error_message (discoveryRun.ts's classifyDiscoveryWaterfallOutcome). */
  classifyDiscoveryWaterfallOutcome: (
    sources: unknown[],
    attempts: DiscoveryAttempt[],
  ) => { status: "completed" | "partial" | "failed"; errorMessage: string | null };
}

interface LeadQualificationModule {
  evaluateLeadQualification: (
    tenantDb: PoolClient,
    tenantId: string,
    projectId: string,
    organizationId: string,
    icpProfileId?: string | null,
  ) => Promise<{ qualified: boolean }>;
}

const COMPANY_ICP_MATCHING_MODULE_PATH = "../../../api/dist/lib/companyIcpMatching.js";
const HUNTER_CONTACT_DISCOVERY_MODULE_PATH = "../../../api/dist/lib/hunterContactDiscovery.js";
const CONTACT_CORRESPONDENCE_VERIFICATION_MODULE_PATH = "../../../api/dist/lib/contactCorrespondenceVerification.js";
const PHONE_VERIFICATION_MODULE_PATH = "../../../api/dist/lib/phoneVerification.js";

interface CompanyIcpMatchingModule {
  matchOrganizationToIcp: (
    tenantDb: PoolClient,
    tenantId: string,
    projectId: string,
    organizationId: string,
    icpProfileId: string,
  ) => Promise<{ score: string | number }>;
}

interface HunterContactDiscoveryModule {
  discoverContactsForOrganization: (
    tenantDb: PoolClient,
    input: { tenantId: string; projectId: string; organizationId: string; organizationName: string; domain: string },
  ) => Promise<{ status: string; newContactIds: string[] }>;
  verifyContactEmail: (
    tenantDb: PoolClient,
    input: { tenantId: string; projectId: string; contactId: string; email: string; organizationId?: string | null },
  ) => Promise<{ status: string; combinedStatus?: string }>;
  /** Item 7b: offers emails already extracted (and previously discarded) from
   * this org's own contact/about/departments/placement pages as an
   * additional, free discovered-contacts source. Optional — older callers
   * that haven't rebuilt apps/api's dist yet simply skip this step. */
  insertScrapedContactCandidates?: (
    tenantDb: PoolClient,
    input: {
      tenantId: string;
      projectId: string;
      organizationId: string;
      candidates: { email: string; sourceUrl: string | null }[];
    },
  ) => Promise<{ newContactIds: string[]; duplicateCount: number }>;
}

/** Duck-typed against apps/api/src/lib/contactCorrespondenceVerification.ts's
 * real exports (loaded from apps/api's compiled dist output — see this
 * file's header comment; never imported from source). */
interface ContactCorrespondenceVerificationModule {
  verifyContactCorrespondence: (
    tenantDb: PoolClient,
    input: {
      tenantId: string;
      projectId: string;
      contactId: string;
      organizationId: string;
      contactName: string | null;
      contactEmail: string | null;
      organizationDomain: string | null;
      combinedEmailStatus: string | null;
      phoneVerification: unknown | null;
    },
  ) => Promise<unknown>;
}

/** Duck-typed against apps/api/src/lib/phoneVerification.ts's real exports
 * (loaded from apps/api's compiled dist output — see this file's header
 * comment; never imported from source). Phone verification (item 3,
 * docs/PROSPECT_DISCOVERY_PRODUCTION_READINESS.md's own §6 gap) was built
 * and fully tested but had zero production call sites until this file's
 * per-contact loop below wires in the actual call. */
interface PhoneVerificationModule {
  buildPhoneVerificationWaterfallForTenant: (tenantDb: PoolClient, tenantId: string, projectId: string) => Promise<unknown[]>;
  verifyPhone: (
    input: string,
    providers?: unknown[],
  ) => Promise<{ normalized: string | null; isPlausibleE164: boolean; provider?: string }>;
}

// Exported so the manual-trigger job processor (jobs/manualDiscoveryJob.ts)
// can load the exact same compiled apps/api modules this cron tick uses,
// rather than re-implementing its own dynamic-import loading.
export async function loadDiscoveryRunModule(): Promise<DiscoveryRunModule> {
  return (await import(DISCOVERY_RUN_MODULE_PATH)) as unknown as DiscoveryRunModule;
}

export async function loadLeadQualificationModule(): Promise<LeadQualificationModule> {
  return (await import(LEAD_QUALIFICATION_MODULE_PATH)) as unknown as LeadQualificationModule;
}

export async function loadCompanyIcpMatchingModule(): Promise<CompanyIcpMatchingModule> {
  return (await import(COMPANY_ICP_MATCHING_MODULE_PATH)) as unknown as CompanyIcpMatchingModule;
}

export async function loadHunterContactDiscoveryModule(): Promise<HunterContactDiscoveryModule> {
  return (await import(HUNTER_CONTACT_DISCOVERY_MODULE_PATH)) as unknown as HunterContactDiscoveryModule;
}

export async function loadContactCorrespondenceVerificationModule(): Promise<ContactCorrespondenceVerificationModule> {
  return (await import(
    CONTACT_CORRESPONDENCE_VERIFICATION_MODULE_PATH
  )) as unknown as ContactCorrespondenceVerificationModule;
}

export async function loadPhoneVerificationModule(): Promise<PhoneVerificationModule> {
  return (await import(PHONE_VERIFICATION_MODULE_PATH)) as unknown as PhoneVerificationModule;
}

/** Records one pipeline_stage_executions row (720_create_prospect_pipeline_
 * tables.sql) — never lets a logging failure abort the stage it's
 * describing; the caller already has the real outcome in hand regardless of
 * whether this INSERT itself succeeds. */
async function recordStage(
  tenantDb: Pick<PoolClient, "query">,
  row: {
    tenantId: string;
    projectId: string;
    organizationId: string | null;
    weeklyDiscoveryRunId: string | null;
    stage: string;
    status: "succeeded" | "failed" | "skipped";
    detail?: Record<string, unknown>;
    errorMessage?: string | null;
    startedAt: Date;
  },
): Promise<void> {
  try {
    await tenantDb.query(
      `INSERT INTO pipeline_stage_executions
         (tenant_id, project_id, organization_id, weekly_discovery_run_id, stage, status, detail, error_message, started_at, completed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, now())`,
      [
        row.tenantId,
        row.projectId,
        row.organizationId,
        row.weeklyDiscoveryRunId,
        row.stage,
        row.status,
        JSON.stringify(row.detail ?? {}),
        row.errorMessage ?? null,
        row.startedAt,
      ],
    );
    // Live Discovery Progress Center heartbeat (737_add_heartbeat_to_weekly_
    // discovery_runs.sql): every successfully recorded stage execution is
    // real forward progress, so it also bumps this run's last_heartbeat_at —
    // the frontend's only honest "is the worker still alive" signal. Best
    // effort: a failure here never aborts the stage this call is recording.
    if (row.weeklyDiscoveryRunId) {
      await tenantDb
        .query(`UPDATE weekly_discovery_runs SET last_heartbeat_at = now() WHERE id = $1`, [row.weeklyDiscoveryRunId])
        .catch((err) => {
          logger.error({ err, weeklyDiscoveryRunId: row.weeklyDiscoveryRunId }, "weekly discovery cron: failed to update run heartbeat");
        });
    }
  } catch (err) {
    // Sprint 1.1 live finding: when this INSERT itself fails (e.g. the
    // tenantDb transaction was already aborted by an earlier statement in
    // the same stage, Postgres error 25P02 "current transaction is aborted"),
    // `err` here is only the SECONDARY failure (this logging insert itself),
    // not the original stage outcome this call was trying to record — before
    // this fix, `row.errorMessage` (the real, already-classified reason the
    // stage failed, e.g. a specific provider error) was silently discarded,
    // leaving only the uninformative secondary "transaction aborted" message
    // in the logs. Logging both means a cascade like this is still honestly
    // diagnosable from logs alone.
    logger.error(
      { err, stage: row.stage, organizationId: row.organizationId, originalStageErrorMessage: row.errorMessage ?? null },
      "weekly discovery cron: failed to record stage execution",
    );
  }
}

export interface EligibleProjectRow {
  tenant_id: string;
  project_id: string;
  icp_profile_id: string;
  weekly_target: number;
  /** Project's configured weekly slot — see
   * 719_create_weekly_discovery_automation.sql's schedule_day_of_week/
   * schedule_hour_utc columns. Both are already expressed in UTC (the
   * dashboard's Stage 5 "Discovery Settings" form literally labels them
   * "Day of week (UTC)" / "Hour (UTC)" — see DiscoveryPage.tsx), so no IANA
   * timezone conversion is needed here; `timezone` is carried through only
   * for display/audit (shown back to the user alongside the UTC values),
   * never used to shift schedule_hour_utc. */
  schedule_day_of_week: number;
  schedule_hour_utc: number;
  timezone: string;
}

/**
 * Finds every (tenant, project) with weekly discovery automation enabled AND
 * a currently-approved ICP profile — the one deliberately cross-tenant query
 * in this file (apps/worker connects as a superuser in this environment's
 * docker-compose setup, bypassing RLS for this "which projects have work"
 * scan only, same documented exception workflowTriggerCron.ts/
 * stalledDealCron.ts/sequenceSchedulerCron.ts already rely on) — every
 * subsequent read/write for a specific project still goes through
 * withTenantContext(tenantId, ...) below.
 */
export async function findEligibleProjectsForWeeklyDiscovery(pool: Pick<Pool, "query">): Promise<EligibleProjectRow[]> {
  const result = await pool.query<EligibleProjectRow>(
    `SELECT das.tenant_id, das.project_id, das.icp_profile_id, das.weekly_target,
            das.schedule_day_of_week, das.schedule_hour_utc, das.timezone
     FROM discovery_automation_settings das
     JOIN icp_profiles icp ON icp.id = das.icp_profile_id
     WHERE das.enabled = true AND icp.status = 'approved'`,
  );
  return result.rows;
}

/** The Monday (UTC) of the current ISO week, as a YYYY-MM-DD date string —
 * the week_start_date this cron's idempotency key is scoped to. */
export function currentIsoWeekStartUtc(now: Date = new Date()): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const isoDayOfWeek = d.getUTCDay() === 0 ? 7 : d.getUTCDay(); // Monday=1 ... Sunday=7
  d.setUTCDate(d.getUTCDate() - (isoDayOfWeek - 1));
  return d.toISOString().slice(0, 10);
}

/**
 * Computes this ISO week's configured run slot as a real UTC Date —
 * weekStartDate (the Monday this week_start_date already denotes) plus the
 * offset in days to reach `scheduleDayOfWeek` (JS Date.getUTCDay()
 * convention: Sunday=0 .. Saturday=6, matching discovery_automation_settings'
 * own CHECK (schedule_day_of_week BETWEEN 0 AND 6) and its DEFAULT 1 =
 * Monday), plus `scheduleHourUtc` hours.
 */
export function computeScheduledSlotUtc(
  weekStartDate: string,
  scheduleDayOfWeek: number,
  scheduleHourUtc: number,
): Date {
  const [y, m, d] = weekStartDate.split("-").map(Number);
  const monday = new Date(Date.UTC(y, (m ?? 1) - 1, d ?? 1));
  // Offset in days from this ISO week's Monday to reach scheduleDayOfWeek:
  // Monday(1)->0, Tuesday(2)->1, ..., Saturday(6)->5, Sunday(0)->6.
  const offsetDays = (scheduleDayOfWeek + 6) % 7;
  monday.setUTCDate(monday.getUTCDate() + offsetDays);
  monday.setUTCHours(scheduleHourUtc, 0, 0, 0);
  return monday;
}

/**
 * Whether this project's configured weekly slot for the ISO week starting
 * `weekStartDate` has arrived yet, as of `now`. Sprint 1.2 gap fix: the
 * scheduler previously created (and ran) a project's weekly_discovery_runs
 * row on the very first hourly tick after the ISO week began, completely
 * ignoring discovery_automation_settings.schedule_day_of_week/
 * schedule_hour_utc — the Stage 5 "Discovery Settings" UI let a user pick a
 * day/hour and told them "runs weekly on {day} at {hour}:00 ... this week's
 * run starts honestly whenever that slot is next due" (DiscoveryPage.tsx),
 * but the backend never actually read those two columns anywhere, so the
 * promised schedule had zero effect — every project ran at the same
 * Monday-00:xx UTC moment regardless of what was saved. This restores that
 * promise: a project is only attempted once `now` reaches its configured
 * slot for the current week. A project whose slot already passed this week
 * (e.g. the worker was down, or just started mid-week) is immediately due —
 * this is deliberate catch-up, not a missed run, and the existing
 * (project_id, week_start_date) unique index still guarantees it only ever
 * runs once for that week regardless of how many ticks see it as "due".
 */
export function isScheduledSlotDue(weekStartDate: string, project: Pick<EligibleProjectRow, "schedule_day_of_week" | "schedule_hour_utc">, now: Date): boolean {
  const slot = computeScheduledSlotUtc(weekStartDate, project.schedule_day_of_week, project.schedule_hour_utc);
  return now.getTime() >= slot.getTime();
}

export interface WeeklyDiscoveryCronTickResult {
  projectsEligible: number;
  jobsCreated: number;
  jobsSkippedAlreadyExists: number;
  /** Eligible (enabled + approved-ICP) projects whose configured weekly
   * day/hour slot for this ISO week simply hasn't arrived yet — distinct
   * from jobsSkippedAlreadyExists (which means a run already happened this
   * week). No weekly_discovery_runs row is created for these; they're
   * reconsidered on every subsequent hourly tick until their slot arrives. */
  projectsSkippedScheduleNotDue: number;
  organizationsDiscoveredTotal: number;
  organizationsQualifiedTotal: number;
  failures: number;
}

/**
 * Runs one tick: for every eligible project, idempotently creates this
 * week's weekly_discovery_runs row, runs the real discovery waterfall across
 * that project's enabled discovery_sources, persists whatever was genuinely
 * found (via the EXISTING persistDiscoveryResult — never a second
 * persistence path), then qualifies every newly-touched organization via the
 * EXISTING evaluateLeadQualification. Never sends/approves outreach — this
 * cron's job ends at qualification; promotion to the CRM/outreach pipeline
 * stays a separate, human-triggered step (promote-to-lead, routes/discovery.ts).
 */
export async function runWeeklyDiscoveryCronTick(
  pool: Pick<Pool, "query">,
  now: Date = new Date(),
): Promise<WeeklyDiscoveryCronTickResult> {
  const discoveryRun = await loadDiscoveryRunModule();
  const leadQualification = await loadLeadQualificationModule();
  const eligible = await findEligibleProjectsForWeeklyDiscovery(pool);
  const weekStartDate = currentIsoWeekStartUtc(now);

  let jobsCreated = 0;
  let jobsSkippedAlreadyExists = 0;
  let projectsSkippedScheduleNotDue = 0;
  let organizationsDiscoveredTotal = 0;
  let organizationsQualifiedTotal = 0;
  let failures = 0;

  const companyIcpMatching = await loadCompanyIcpMatchingModule();
  const hunterContactDiscovery = await loadHunterContactDiscoveryModule();
  const contactCorrespondenceVerification = await loadContactCorrespondenceVerificationModule();
  const phoneVerification = await loadPhoneVerificationModule();

  for (const project of eligible) {
    if (!isScheduledSlotDue(weekStartDate, project, now)) {
      projectsSkippedScheduleNotDue += 1;
      continue;
    }
    try {
      await withTenantContext(project.tenant_id, async (tenantDb) => {
        const created = await tenantDb.query<{ id: string }>(
          `INSERT INTO weekly_discovery_runs (tenant_id, project_id, icp_profile_id, week_start_date, status, started_at, last_heartbeat_at)
           VALUES ($1, $2, $3, $4, 'running', now(), now())
           ON CONFLICT (project_id, week_start_date) DO NOTHING
           RETURNING id`,
          [project.tenant_id, project.project_id, project.icp_profile_id, weekStartDate],
        );

        if ((created.rowCount ?? 0) === 0) {
          jobsSkippedAlreadyExists += 1;
          return;
        }
        jobsCreated += 1;
        const runId = created.rows[0].id;
        const outcome = await runDiscoveryPipelineForProject(tenantDb, project, runId, {
          discoveryRun,
          leadQualification,
          companyIcpMatching,
          hunterContactDiscovery,
          contactCorrespondenceVerification,
          phoneVerification,
        });
        organizationsDiscoveredTotal += outcome.organizationsDiscovered;
        organizationsQualifiedTotal += outcome.organizationsQualified;
        if (outcome.status === "failed") failures += 1;
      });
    } catch (err) {
      failures += 1;
      logger.error({ err, tenantId: project.tenant_id, projectId: project.project_id }, "weekly discovery cron: tick failed for this project");
    }
  }

  return {
    projectsEligible: eligible.length,
    jobsCreated,
    jobsSkippedAlreadyExists,
    projectsSkippedScheduleNotDue,
    organizationsDiscoveredTotal,
    organizationsQualifiedTotal,
    failures,
  };
}

export interface DiscoveryPipelineOutcome {
  status: "completed" | "partial" | "failed";
  organizationsDiscovered: number;
  organizationsQualified: number;
}

/**
 * The real, shared per-project pipeline body: discover -> persist ->
 * (per organization) verify website -> ICP-match -> record decision-maker
 * discovery -> enrich/verify contacts -> centralized qualification.
 * Extracted out of runWeeklyDiscoveryCronTick's loop (Sprint 1 Task 3) so
 * BOTH the weekly cron tick AND a manually-triggered single-run (the new
 * POST .../discovery-automation/trigger route in apps/api, which enqueues a
 * BullMQ job this worker processes — see jobs/manualDiscoveryJob.ts) call
 * this exact same code path. There is no second, parallel pipeline
 * implementation anywhere — a manual trigger can never bypass company
 * verification, decision-maker discovery, contact verification, or the
 * centralized qualification engine, because it is physically the same
 * function call. The caller is responsible for the idempotent
 * weekly_discovery_runs INSERT ... ON CONFLICT DO NOTHING (and for recording
 * who/why it ran via pipeline_stage_executions) — this function only runs
 * the pipeline for an already-created run row.
 */
export async function runDiscoveryPipelineForProject(
  tenantDb: PoolClient,
  project: EligibleProjectRow,
  runId: string,
  modules: {
    discoveryRun: DiscoveryRunModule;
    leadQualification: LeadQualificationModule;
    companyIcpMatching: CompanyIcpMatchingModule;
    hunterContactDiscovery: HunterContactDiscoveryModule;
    contactCorrespondenceVerification?: ContactCorrespondenceVerificationModule;
    phoneVerification?: PhoneVerificationModule;
  },
): Promise<DiscoveryPipelineOutcome> {
  const {
    discoveryRun,
    leadQualification,
    companyIcpMatching,
    hunterContactDiscovery,
    contactCorrespondenceVerification,
    phoneVerification,
  } = modules;
  {
    {
      try {
          const sourcesResult = await tenantDb.query(
            `SELECT * FROM discovery_sources WHERE tenant_id = $1 AND project_id = $2 AND enabled = true ORDER BY created_at ASC`,
            [project.tenant_id, project.project_id],
          );

          if (sourcesResult.rowCount === 0) {
            await tenantDb.query(
              `UPDATE weekly_discovery_runs SET status = 'failed', error_message = $1, completed_at = now() WHERE id = $2`,
              ["No enabled discovery_sources configured for this project.", runId],
            );
            return { status: "failed", organizationsDiscovered: 0, organizationsQualified: 0 };
          }

          // Sprint 1.6 Workstream 1 — ICP-aware query reconciliation.
          // A licensed_api (Tavily) source with no CURATED config.query (an
          // operator-written one is never overridden) is given one
          // generated from THIS PROJECT'S OWN saved ICP name + geography —
          // fixes the live-confirmed root cause of a source whose stored
          // config.industry ("college training and placement departments")
          // had no ICP-specific term at all and matched MBA colleges.
          // Derived only from the real icp_profiles row, never a hardcoded
          // vertical — the same code path applies to any saved ICP.
          let icpEvidenceTerms: string[] = [];
          const icpRow = await tenantDb.query<{
            name: string;
            firmographics: { geography?: string; geographies?: string[] } | null;
          }>(`SELECT name, firmographics FROM icp_profiles WHERE id = $1 AND tenant_id = $2`, [
            project.icp_profile_id,
            project.tenant_id,
          ]);
          const icp = icpRow.rows[0];
          // Geography resolution (Stage 5 fix: "geography is required for a
          // public directory search") — resolved fresh from the project's
          // own live ICP on EVERY run, same as the manual-discovery paths
          // (routes/discovery.ts, lib/prospectingCampaigns.ts), rather than
          // relying solely on whatever was persisted into discovery_sources.
          // config at setup time (which may predate this fix, or may be
          // stale if the ICP was edited since). See
          // apps/api/src/lib/icpGeographyResolution.ts for the authoritative
          // version of this same small pure logic (duplicated here, not
          // imported — apps/worker has no build dependency on apps/api; see
          // this file's own header comment).
          const geography = icp ? resolveIcpGeographyTextLocal(icp.firmographics) : undefined;
          const geographyAreas = icp ? resolveIcpGeographyAreasLocal(icp.firmographics) : [];
          if (icp) {
            icpEvidenceTerms = generateIcpEvidenceTerms(icp);
            const sourcesNeedingQuery = sourcesResult.rows.filter(
              (s: Record<string, unknown>) => s.connector_type === "licensed_api" && !(s.config as Record<string, unknown> | null)?.query,
            );
            if (sourcesNeedingQuery.length > 0) {
              const generatedQueries = generateIcpSearchQueries(icp, sourcesNeedingQuery.length);
              for (let i = 0; i < sourcesNeedingQuery.length; i++) {
                const source = sourcesNeedingQuery[i] as Record<string, unknown>;
                const query = generatedQueries[i % generatedQueries.length];
                const newConfig = { ...(source.config as Record<string, unknown>), query };
                await tenantDb.query(`UPDATE discovery_sources SET config = $1::jsonb WHERE id = $2 AND tenant_id = $3`, [
                  JSON.stringify(newConfig),
                  source.id,
                  project.tenant_id,
                ]);
                source.config = newConfig; // reflected immediately in this run's in-memory sourcesResult.rows
              }
            }
          }

          const outcome = await discoveryRun.runDiscoveryWaterfall(
            sourcesResult.rows,
            {
              limit: project.weekly_target,
              geography,
              geographyAreas: geographyAreas.length > 0 ? geographyAreas : undefined,
            },
            { tenantDb },
          );

          // Real per-source outcome detail (which provider, succeeded /
          // failed / skipped, a safe error summary) persisted regardless of
          // whether the overall run found anything — previously discarded
          // the moment `outcome.result` was null (see this function's own
          // header comment / the sprint's live diagnosis of project
          // 01c6d4da-5097-4e7f-ae30-d55225210b58's zero-discovery run).
          await discoveryRun.persistDiscoverySourceAttempts(
            tenantDb,
            { tenantId: project.tenant_id, projectId: project.project_id, weeklyDiscoveryRunId: runId },
            sourcesResult.rows,
            outcome.attempts ?? [],
          );

          if (!outcome.result || !outcome.answeredBySourceId) {
            // Every configured source was tried and none produced a result
            // — classify honestly: every source genuinely erroring is
            // 'failed' (with the real reasons in error_message), a mix of
            // clean-empty and erroring sources is 'partial', and every
            // source executing cleanly with zero matches is 'completed'
            // (an honest zero, not a hidden failure). Fixes the bug this
            // branch previously had: unconditionally 'completed', 0/0, no
            // error_message, regardless of whether every source actually
            // failed underneath.
            const classified = discoveryRun.classifyDiscoveryWaterfallOutcome(sourcesResult.rows, outcome.attempts ?? []);
            await tenantDb.query(
              `UPDATE weekly_discovery_runs SET status = $1, organizations_discovered = 0, organizations_qualified = 0, error_message = $2, completed_at = now() WHERE id = $3`,
              [classified.status, classified.errorMessage, runId],
            );
            return { status: classified.status, organizationsDiscovered: 0, organizationsQualified: 0 };
          }

          // At least one source answered — still worth recording as a
          // warning (not a hard failure, since we have real organizations)
          // if any OTHER configured source errored along the way.
          const sourceClassification = discoveryRun.classifyDiscoveryWaterfallOutcome(sourcesResult.rows, outcome.attempts ?? []);

          const persisted = await discoveryRun.persistDiscoveryResult(
            tenantDb,
            project.tenant_id,
            project.project_id,
            outcome.answeredBySourceId,
            outcome.result,
          );

          // Sprint 1.5 — directory-to-institution extraction. A
          // 'directory_listing' organization (Sprint 1.4's needs_review
          // disposition — a real directory/ranking page, correctly never
          // itself promoted to a prospect) may genuinely list dozens of
          // real institutions. Each one is extracted, independently
          // resolved to an official website (reusing the SAME Tavily
          // connector + sourceClassification.ts official-site resolution
          // Sprint 1.4 already proved — no second search implementation),
          // crawled for identity + engineering-education evidence, and only
          // a candidate that clears ALL THREE gates
          // (classifyInstitutionVerification) is appended into THIS SAME
          // persisted.organizations array so it goes through the identical
          // company-verification/ICP-matching/decision-maker/qualification
          // pipeline every other organization gets — never a second,
          // parallel discovery engine. One malformed directory page is
          // caught and recorded, never aborts the run.
          const crawl4aiBaseUrl = process.env.CRAWL4AI_BASE_URL;
          for (const directoryOrg of [...persisted.organizations]) {
            if (directoryOrg.website_source_classification !== "directory_listing") continue;
            const directoryStart = new Date();
            try {
              const extraction = await extractInstitutionCandidates(crawl4aiBaseUrl ?? "", directoryOrg.source_url as string, {
                icpTerms: icpEvidenceTerms,
              });
              for (const candidate of extraction.candidates) {
                const tavily = getConnector("tavily-search");
                let officialDomain: string | null = null;
                if (tavily) {
                  try {
                    const searchResult = await tavily.discover(
                      { query: `${candidate.name} official website`, limit: 5 },
                      { rateLimitPerMinute: 10, enabled: true, termsNote: tavily.termsNote },
                    );
                    officialDomain = searchResult.organizations.find((o) => o.domain)?.domain ?? null;
                  } catch (err) {
                    logger.warn(
                      { err, candidate: candidate.name },
                      "weekly discovery cron: official-website resolution failed for an extracted institution candidate",
                    );
                  }
                }

                const candidatePersisted = await discoveryRun.persistDiscoveryResult(
                  tenantDb,
                  project.tenant_id,
                  project.project_id,
                  directoryOrg.discovery_source_id as string,
                  {
                    organizations: [
                      {
                        name: candidate.name,
                        domain: officialDomain ?? undefined,
                        sourceUrl: candidate.listingUrl,
                        discoveredAt: new Date().toISOString(),
                        rawMetadata: {
                          source: "directory-extraction",
                          extractedFromOrganizationId: directoryOrg.id,
                          matchedTrigger: candidate.matchedTrigger,
                          location: candidate.location,
                          evidenceSnippet: candidate.evidenceSnippet,
                          extractedAt: candidate.extractedAt,
                          ...(officialDomain
                            ? {}
                            : {
                                candidateDisposition: "needs_review",
                                sourceUrlClassificationReason: "No official website could be independently identified for this institution name.",
                              }),
                        },
                      },
                    ],
                    contacts: {},
                  },
                );

                for (const newOrg of candidatePersisted.organizations) {
                  const newOrgId = newOrg.id as string;
                  const newOrgDomain = (newOrg.domain as string | null) ?? null;
                  let identityVerified = false;
                  let engineeringEvidence: string[] = [];
                  if (newOrgDomain) {
                    const verifyOutcome = await verifyOrganizationWebsite(
                      tenantDb,
                      {
                        tenantId: project.tenant_id,
                        projectId: project.project_id,
                        organizationId: newOrgId,
                        organizationName: candidate.name,
                        domain: newOrgDomain,
                      },
                      crawl4aiBaseUrl,
                    );
                    identityVerified = verifyOutcome.status === "verified";
                    engineeringEvidence = detectIcpEvidence(verifyOutcome.evidenceText, icpEvidenceTerms).matchedTerms;
                  }
                  const classified = classifyInstitutionVerification({ officialDomain: newOrgDomain, identityVerified, engineeringEvidence });
                  // Sprint 1.7 Workstream 2 — structured, timestamped evidence
                  // (source URL + evidence type), merged into raw_metadata
                  // alongside the existing human-readable rejection_reason —
                  // a directory listing alone is never treated as official-
                  // site evidence here (officialDomain only ever comes from
                  // the independent Tavily resolution above, never from
                  // candidate.listingUrl itself).
                  const verificationEvidence = {
                    officialDomain: newOrgDomain,
                    officialDomainSourceUrl: newOrgDomain ? `tavily-search:${candidate.name} official website` : null,
                    identityVerified,
                    evidenceType: newOrgDomain ? "official_site_content_crawl" : "no_official_site_found",
                    icpEvidenceTermsMatched: engineeringEvidence,
                    verifiedAt: new Date().toISOString(),
                  };
                  if (classified.status !== "verified_match") {
                    await tenantDb.query(
                      `UPDATE discovered_organizations
                       SET status = 'needs_review', rejection_reason = $1,
                           raw_metadata = raw_metadata || jsonb_build_object('verificationEvidence', $2::jsonb)
                       WHERE id = $3 AND tenant_id = $4`,
                      [classified.reason, JSON.stringify(verificationEvidence), newOrgId, project.tenant_id],
                    );
                    // Cron downgrade auditing: the parent "directory_extraction"
                    // stage below is recorded against directoryOrg.id (the
                    // directory listing page), not this specific candidate
                    // org, so without this call pipeline_stage_executions has
                    // zero rows explaining why THIS org was marked
                    // needs_review — leaving the Progress Center's
                    // companiesNeedingReview counter (which reads the latest
                    // company_verification stage detail per org) with nothing
                    // to read for it.
                    await recordStage(tenantDb, {
                      tenantId: project.tenant_id,
                      projectId: project.project_id,
                      organizationId: newOrgId,
                      weeklyDiscoveryRunId: runId,
                      stage: "company_verification",
                      status: "succeeded",
                      detail: { status: "needs_review", reason: classified.reason },
                      startedAt: directoryStart,
                    });
                  } else {
                    await tenantDb.query(
                      `UPDATE discovered_organizations
                       SET raw_metadata = raw_metadata || jsonb_build_object('verificationEvidence', $1::jsonb)
                       WHERE id = $2 AND tenant_id = $3`,
                      [JSON.stringify(verificationEvidence), newOrgId, project.tenant_id],
                    );
                    persisted.organizations.push({ ...newOrg, status: "new" });
                  }
                }
              }
              await recordStage(tenantDb, {
                tenantId: project.tenant_id,
                projectId: project.project_id,
                organizationId: directoryOrg.id as string,
                weeklyDiscoveryRunId: runId,
                stage: "directory_extraction",
                status: "succeeded",
                detail: { candidatesExtracted: extraction.candidates.length, skipped: extraction.skipped.length },
                startedAt: directoryStart,
              });
            } catch (err) {
              await recordStage(tenantDb, {
                tenantId: project.tenant_id,
                projectId: project.project_id,
                organizationId: directoryOrg.id as string,
                weeklyDiscoveryRunId: runId,
                stage: "directory_extraction",
                status: "failed",
                errorMessage: err instanceof Error ? err.message : String(err),
                startedAt: directoryStart,
              });
            }
          }

          // Multi-ICP attribution (Prospect Discovery auto-connect spec,
          // part 2/3): this project may have MORE than one currently-
          // approved icp_profiles row (approving an ICP makes it available
          // to discovery immediately, alongside any other already-approved
          // ICP — see routes/icpProfiles.ts's approve endpoint and
          // routes/discoveryAutomation.ts's trigger-time resolution, which
          // both now treat "approved ICPs for this project" as a live,
          // derived set rather than a single synced value). Every
          // organization this run discovers is scored against EVERY
          // currently-approved ICP (not just project.icp_profile_id, which
          // remains only the "driving"/primary ICP used for query
          // generation and decision-maker role targeting above) so a
          // company that fits two approved segments gets two
          // company_icp_scores rows (preserving per-ICP attribution and
          // "which criteria matched" — see companyIcpMatching.ts) while the
          // discovered_organizations row itself is never duplicated
          // (existing (tenant_id, project_id, normalized_domain) dedup in
          // discoveryRun.ts's persistDiscoveryResult is untouched). Falls
          // back to just project.icp_profile_id if, for any reason, that
          // query comes back empty OR fails outright (e.g. a race where the
          // driving ICP was archived between gating and this point) — this
          // extra attribution lookup is additive/supplementary and must
          // never itself abort an otherwise-healthy discovery/qualification
          // run; never scores against zero ICPs when we already know at
          // least one was approved.
          let approvedIcpIds: string[] = [project.icp_profile_id];
          try {
            const approvedIcpIdsResult = await tenantDb.query<{ id: string }>(
              `SELECT id FROM icp_profiles WHERE tenant_id = $1 AND project_id = $2 AND status = 'approved'`,
              [project.tenant_id, project.project_id],
            );
            if (approvedIcpIdsResult.rows.length > 0) {
              approvedIcpIds = approvedIcpIdsResult.rows.map((r) => r.id);
            }
          } catch (err) {
            logger.warn(
              { err, tenantId: project.tenant_id, projectId: project.project_id },
              "weekly discovery cron: could not enumerate all approved ICPs for multi-ICP attribution; scoring only against the driving ICP",
            );
          }

          let qualifiedCount = 0;
          let qualificationFailures = 0;
          for (const org of persisted.organizations) {
            const orgId = org.id as string;
            const orgName = org.name as string;
            const orgDomain = (org.domain as string | null) ?? null;
            const decisionMakerLookup = org.decisionMakerLookup as
              | { status: string; best_contact_classification?: string | null; best_contact_classification_reason?: string | null }
              | undefined;

            // Stage: company verification (crawls the org's own domain via
            // the existing SSRF-guarded crawler — see companyVerification.ts).
            const verifyStart = new Date();
            try {
              const verification = await verifyOrganizationWebsite(
                tenantDb,
                { tenantId: project.tenant_id, projectId: project.project_id, organizationId: orgId, organizationName: orgName, domain: orgDomain },
                process.env.CRAWL4AI_BASE_URL,
                { apiToken: process.env.CRAWL4AI_API_TOKEN },
              );
              await recordStage(tenantDb, {
                tenantId: project.tenant_id,
                projectId: project.project_id,
                organizationId: orgId,
                weeklyDiscoveryRunId: runId,
                stage: "company_verification",
                status: verification.status === "not_configured" ? "skipped" : "succeeded",
                detail: { status: verification.status, reason: verification.reason },
                startedAt: verifyStart,
              });

              // Sprint 1.5 gap fix (found live: "MBA Colleges in Bangalore"
              // and other non-engineering institutions were reaching
              // status='new' because this engineering-evidence check was
              // originally wired ONLY into the directory-extraction path,
              // never into a normally-discovered organization's own
              // verification — exactly the kind of false positive the ICP
              // fit requirement (spec section 5) exists to catch). Applies
              // to every organization this run touches, not just
              // directory-extracted candidates, and never promotes on an
              // unconfirmed/unavailable crawl — only a CONFIRMED identity
              // with zero engineering-education evidence is downgraded.
              if (verification.status === "verified") {
                // Item 7b: contact/about/departments/placement pages are
                // already crawled for identity verification above — offer
                // any real emails found on them as an additional,
                // low-confidence discovered-contacts source instead of
                // discarding them. Never fails the main verification flow.
                if (hunterContactDiscovery.insertScrapedContactCandidates) {
                  const scrapedCandidates = verification.pagesCrawled
                    .filter((p) => p.pageType === "contact" || p.pageType === "about" || p.pageType === "departments" || p.pageType === "placement")
                    .flatMap((p) => p.extractedEmails.map((email) => ({ email, sourceUrl: p.url })));
                  if (scrapedCandidates.length > 0) {
                    try {
                      await hunterContactDiscovery.insertScrapedContactCandidates(tenantDb, {
                        tenantId: project.tenant_id,
                        projectId: project.project_id,
                        organizationId: orgId,
                        candidates: scrapedCandidates,
                      });
                    } catch (err) {
                      logger.warn(
                        { err, tenantId: project.tenant_id, organizationId: orgId },
                        "weekly discovery cron: inserting scraped contact-page candidates failed — continuing without them",
                      );
                    }
                  }
                }

                const engineeringEvidence = detectIcpEvidence(verification.evidenceText, icpEvidenceTerms).matchedTerms;
                // Sprint 1.7 Workstream 2 — same structured, timestamped
                // evidence record as the directory-candidate path, so every
                // organization this run touches (not just directory-
                // extracted ones) carries an auditable
                // raw_metadata.verificationEvidence regardless of outcome.
                const verificationEvidence = {
                  officialDomain: orgDomain,
                  identityVerified: true,
                  evidenceType: "official_site_content_crawl",
                  icpEvidenceTermsMatched: engineeringEvidence,
                  verifiedAt: new Date().toISOString(),
                };
                if (engineeringEvidence.length === 0) {
                  const needsReviewReason = `${orgDomain ?? "This organization"}'s identity was confirmed, but no engineering/technical-education evidence was found on the crawled pages.`;
                  await tenantDb.query(
                    `UPDATE discovered_organizations
                     SET status = 'needs_review', rejection_reason = $1,
                         raw_metadata = raw_metadata || jsonb_build_object('verificationEvidence', $2::jsonb)
                     WHERE id = $3 AND tenant_id = $4 AND status != 'needs_review'`,
                    [needsReviewReason, JSON.stringify(verificationEvidence), orgId, project.tenant_id],
                  );
                  // Cron downgrade auditing: the "company_verification" stage
                  // was already recorded above with this org's PRE-downgrade
                  // verification.status — re-record it so the latest stage
                  // detail (what the Progress Center and any audit trail
                  // actually reads) reflects the real post-downgrade outcome,
                  // not a stale "verified" snapshot.
                  await recordStage(tenantDb, {
                    tenantId: project.tenant_id,
                    projectId: project.project_id,
                    organizationId: orgId,
                    weeklyDiscoveryRunId: runId,
                    stage: "company_verification",
                    status: "succeeded",
                    detail: { status: "needs_review", reason: needsReviewReason },
                    startedAt: verifyStart,
                  });
                } else {
                  await tenantDb.query(
                    `UPDATE discovered_organizations
                     SET raw_metadata = raw_metadata || jsonb_build_object('verificationEvidence', $1::jsonb)
                     WHERE id = $2 AND tenant_id = $3`,
                    [JSON.stringify(verificationEvidence), orgId, project.tenant_id],
                  );
                  // Stage 5 Phase 6 (education directory discovery): an
                  // ADDITIONAL evidence source, never a replacement for the
                  // crawl-based check above — only called once real
                  // engineering/technical-education evidence already exists
                  // on this org's own crawled pages, so this never runs
                  // against every random discovered organization, only ones
                  // already plausibly in-ICP. Honestly no-ops (writes
                  // nothing) when AISHE_DIRECTORY_SNAPSHOT_PATH isn't set in
                  // this environment — see AisheDirectoryConnector's own doc
                  // comment. Never allowed to fail the main verification
                  // flow: wrapped in its own try/catch.
                  try {
                    await recordDirectoryEvidenceIfApplicable(
                      tenantDb,
                      { tenantId: project.tenant_id, projectId: project.project_id, organizationId: orgId },
                      new AisheDirectoryConnector(),
                      orgName,
                    );
                  } catch (err) {
                    logger.warn(
                      { err, tenantId: project.tenant_id, organizationId: orgId },
                      "weekly discovery cron: official-directory evidence lookup failed — continuing without it",
                    );
                  }
                }
              }
            } catch (err) {
              await recordStage(tenantDb, {
                tenantId: project.tenant_id,
                projectId: project.project_id,
                organizationId: orgId,
                weeklyDiscoveryRunId: runId,
                stage: "company_verification",
                status: "failed",
                errorMessage: err instanceof Error ? err.message : String(err),
                startedAt: verifyStart,
              });
            }

            // Stage: structured company-ICP fit scoring (industry/geography/
            // product-service relevance/exclusions — see companyIcpMatching.ts).
            for (const scoringIcpId of approvedIcpIds) {
              const icpStart = new Date();
              try {
                const icpScore = await companyIcpMatching.matchOrganizationToIcp(
                  tenantDb,
                  project.tenant_id,
                  project.project_id,
                  orgId,
                  scoringIcpId,
                );
                await recordStage(tenantDb, {
                  tenantId: project.tenant_id,
                  projectId: project.project_id,
                  organizationId: orgId,
                  weeklyDiscoveryRunId: runId,
                  stage: "icp_matching",
                  status: "succeeded",
                  detail: { score: icpScore.score, icpProfileId: scoringIcpId },
                  startedAt: icpStart,
                });
              } catch (err) {
                await recordStage(tenantDb, {
                  tenantId: project.tenant_id,
                  projectId: project.project_id,
                  organizationId: orgId,
                  weeklyDiscoveryRunId: runId,
                  stage: "icp_matching",
                  status: "failed",
                  errorMessage: err instanceof Error ? err.message : String(err),
                  detail: { icpProfileId: scoringIcpId },
                  startedAt: icpStart,
                });
              }
            }

            // Stage: decision-maker discovery — already run inside
            // persistDiscoveryResult (decisionMakerLookup on this org); this
            // just records that outcome as its own stage execution rather
            // than letting it go unrecorded.
            await recordStage(tenantDb, {
              tenantId: project.tenant_id,
              projectId: project.project_id,
              organizationId: orgId,
              weeklyDiscoveryRunId: runId,
              stage: "decision_maker_discovery",
              status: decisionMakerLookup?.status === "not_configured" ? "skipped" : "succeeded",
              detail: {
                status: decisionMakerLookup?.status ?? "unknown",
                // Phase 8 Progress Center fix: decision_maker_cache's own
                // best_contact_classification/_reason columns (computed by
                // decisionMakerIdentification.ts's summarizeBestClassification
                // inside discoveryRun.ts#lookupAndCacheDecisionMakers — see
                // that file's RETURNING * on the decision_maker_cache
                // upsert) were being computed and persisted but never
                // surfaced into this stage's own detail jsonb, so nothing
                // reading pipeline_stage_executions (e.g. the Progress
                // Center) could tell a "found a decision_maker" org apart
                // from a "found only an influencer/department_contact" org.
                // camelCase here matches this file's other detail field
                // naming (e.g. combinedStatus, newContactCount).
                bestContactClassification: decisionMakerLookup?.best_contact_classification ?? null,
                bestContactClassificationReason: decisionMakerLookup?.best_contact_classification_reason ?? null,
              },
              startedAt: verifyStart,
            });

            // Stage: contact enrichment + verification (Hunter) — automatic,
            // not just the existing manual-trigger route (routes/
            // hunterContacts.ts). Only attempted when the org has a domain;
            // newly-discovered contacts are immediately run through real
            // (free DNS + optional Hunter) email verification so
            // leadQualification's "usable VERIFIED contact" check has a
            // chance to actually pass, not just an unverified email sitting
            // in discovered_contacts.
            const enrichStart = new Date();
            if (orgDomain) {
              try {
                const enrichOutcome = await hunterContactDiscovery.discoverContactsForOrganization(tenantDb, {
                  tenantId: project.tenant_id,
                  projectId: project.project_id,
                  organizationId: orgId,
                  organizationName: orgName,
                  domain: orgDomain,
                });
                await recordStage(tenantDb, {
                  tenantId: project.tenant_id,
                  projectId: project.project_id,
                  organizationId: orgId,
                  weeklyDiscoveryRunId: runId,
                  stage: "contact_enrichment",
                  status: enrichOutcome.status === "not_configured" ? "skipped" : "succeeded",
                  detail: { status: enrichOutcome.status, newContactCount: enrichOutcome.newContactIds.length },
                  startedAt: enrichStart,
                });

                for (const contactId of enrichOutcome.newContactIds) {
                  const verifyStageStart = new Date();
                  try {
                    const contactRow = await tenantDb.query<{ email: string | null; name: string | null; phone: string | null }>(
                      `SELECT email, name, phone FROM discovered_contacts WHERE id = $1 AND tenant_id = $2`,
                      [contactId, project.tenant_id],
                    );
                    const email = contactRow.rows[0]?.email ?? null;
                    const contactName = contactRow.rows[0]?.name ?? null;
                    const contactPhone = contactRow.rows[0]?.phone ?? null;
                    if (!email) continue;
                    const verifyOutcome = await hunterContactDiscovery.verifyContactEmail(tenantDb, {
                      tenantId: project.tenant_id,
                      projectId: project.project_id,
                      contactId,
                      email,
                      organizationId: orgId,
                    });
                    await recordStage(tenantDb, {
                      tenantId: project.tenant_id,
                      projectId: project.project_id,
                      organizationId: orgId,
                      weeklyDiscoveryRunId: runId,
                      stage: "contact_verification",
                      status: verifyOutcome.status === "not_configured" ? "skipped" : "succeeded",
                      detail: { contactId, combinedStatus: verifyOutcome.combinedStatus ?? null },
                      startedAt: verifyStageStart,
                    });

                    // Contact correspondence check (identity/domain/employment
                    // — contactCorrespondenceVerification.ts). Runs right after
                    // email verification succeeds, using the same org/contact
                    // context already in scope. This is a strictly additive
                    // evidence layer: a failure here (module not loaded in an
                    // older caller, a DB hiccup, an unexpected shape) must
                    // NEVER fail or skip the contact/email verification outcome
                    // already recorded above — it is wrapped in its own
                    // try/catch and simply logs a warning on error, leaving no
                    // contact_correspondence_evidence row rather than aborting
                    // anything (the module's own internal checks already
                    // degrade individual dimensions to "unknown" defensively;
                    // this outer try/catch covers the rarer case of the whole
                    // call failing, e.g. a DB error).
                    if (
                      verifyOutcome.status !== "not_configured" &&
                      contactCorrespondenceVerification
                    ) {
                      // Phone verification (item 3): built and fully tested
                      // (phoneVerification.ts) but, before this wiring, had
                      // zero production call sites — phoneVerification was
                      // unconditionally passed as `null` below regardless of
                      // whether this contact actually had a phone number on
                      // file. Only runs when a phone exists; never allowed
                      // to fail the correspondence check it feeds into.
                      let phoneVerificationResult: { normalized: string | null; isPlausibleE164: boolean; provider?: string } | null = null;
                      if (contactPhone && phoneVerification) {
                        try {
                          const providers = await phoneVerification.buildPhoneVerificationWaterfallForTenant(
                            tenantDb,
                            project.tenant_id,
                            project.project_id,
                          );
                          phoneVerificationResult = await phoneVerification.verifyPhone(contactPhone, providers);
                        } catch (phoneErr) {
                          logger.warn(
                            { err: phoneErr, tenantId: project.tenant_id, projectId: project.project_id, orgId, contactId },
                            "weekly discovery cron: phone verification failed — continuing with phoneVerification: null",
                          );
                        }
                      }
                      try {
                        await contactCorrespondenceVerification.verifyContactCorrespondence(tenantDb, {
                          tenantId: project.tenant_id,
                          projectId: project.project_id,
                          contactId,
                          organizationId: orgId,
                          contactName,
                          contactEmail: email,
                          organizationDomain: orgDomain,
                          combinedEmailStatus: verifyOutcome.combinedStatus ?? null,
                          phoneVerification: phoneVerificationResult,
                        });
                      } catch (correspondenceErr) {
                        logger.warn(
                          { err: correspondenceErr, tenantId: project.tenant_id, projectId: project.project_id, orgId, contactId },
                          "weekly discovery cron: contact correspondence check failed — degrading to no evidence row, never aborting contact verification",
                        );
                      }
                    }
                  } catch (err) {
                    await recordStage(tenantDb, {
                      tenantId: project.tenant_id,
                      projectId: project.project_id,
                      organizationId: orgId,
                      weeklyDiscoveryRunId: runId,
                      stage: "contact_verification",
                      status: "failed",
                      errorMessage: err instanceof Error ? err.message : String(err),
                      startedAt: verifyStageStart,
                    });
                  }
                }
              } catch (err) {
                await recordStage(tenantDb, {
                  tenantId: project.tenant_id,
                  projectId: project.project_id,
                  organizationId: orgId,
                  weeklyDiscoveryRunId: runId,
                  stage: "contact_enrichment",
                  status: "failed",
                  errorMessage: err instanceof Error ? err.message : String(err),
                  startedAt: enrichStart,
                });
              }
            } else {
              await recordStage(tenantDb, {
                tenantId: project.tenant_id,
                projectId: project.project_id,
                organizationId: orgId,
                weeklyDiscoveryRunId: runId,
                stage: "contact_enrichment",
                status: "skipped",
                detail: { reason: "organization has no domain on file" },
                startedAt: enrichStart,
              });
            }

            // Stage: centralized qualification (existing leadQualification.ts
            // 3-check gate — unchanged, reused as-is).
            const qualifyStart = new Date();
            try {
              const result = await leadQualification.evaluateLeadQualification(
                tenantDb,
                project.tenant_id,
                project.project_id,
                orgId,
                project.icp_profile_id,
              );
              if (result.qualified) qualifiedCount += 1;
              await recordStage(tenantDb, {
                tenantId: project.tenant_id,
                projectId: project.project_id,
                organizationId: orgId,
                weeklyDiscoveryRunId: runId,
                stage: "qualification",
                status: "succeeded",
                detail: { qualified: result.qualified },
                startedAt: qualifyStart,
              });
            } catch (err) {
              qualificationFailures += 1;
              await recordStage(tenantDb, {
                tenantId: project.tenant_id,
                projectId: project.project_id,
                organizationId: orgId,
                weeklyDiscoveryRunId: runId,
                stage: "qualification",
                status: "failed",
                errorMessage: err instanceof Error ? err.message : String(err),
                startedAt: qualifyStart,
              });
              logger.error(
                { err, tenantId: project.tenant_id, projectId: project.project_id, organizationId: org.id },
                "weekly discovery cron: qualification failed for one organization",
              );
            }
          }

          // Final status is 'partial' if EITHER some configured source
          // failed while another answered (sourceClassification, computed
          // above) OR qualification itself failed for some organizations —
          // never silently drop one warning in favor of the other.
          const status = sourceClassification.status === "partial" || qualificationFailures > 0 ? "partial" : "completed";
          const errorMessage =
            [
              sourceClassification.errorMessage,
              qualificationFailures > 0 ? `${qualificationFailures} organization(s) failed qualification.` : null,
            ]
              .filter((m): m is string => Boolean(m))
              .join(" ") || null;
          await tenantDb.query(
            `UPDATE weekly_discovery_runs
             SET status = $1, organizations_discovered = $2, organizations_qualified = $3,
                 error_message = $4, completed_at = now()
             WHERE id = $5`,
            [status, persisted.organizations.length, qualifiedCount, errorMessage, runId],
          );
          return { status, organizationsDiscovered: persisted.organizations.length, organizationsQualified: qualifiedCount };
        } catch (err) {
          const message = err instanceof Error ? err.message : "Unknown error";
          await tenantDb.query(
            `UPDATE weekly_discovery_runs SET status = 'failed', error_message = $1, completed_at = now() WHERE id = $2`,
            [message, runId],
          );
          logger.error({ err, tenantId: project.tenant_id, projectId: project.project_id }, "weekly discovery cron: run failed");
          return { status: "failed", organizationsDiscovered: 0, organizationsQualified: 0 };
        }
    }
  }
}

const DEFAULT_INTERVAL_MS = Number(process.env.WEEKLY_DISCOVERY_CRON_INTERVAL_MS ?? 60 * 60 * 1000); // hourly tick; idempotency key is the week, so an hourly tick just notices a newly-due week promptly without ever double-running one

/**
 * Starts the real recurring loop: ticks once immediately, then every
 * WEEKLY_DISCOVERY_CRON_INTERVAL_MS (default hourly). Returns the interval
 * handle so apps/worker/src/index.ts can clearInterval it on shutdown,
 * exactly like startWorkflowTriggerCron/startStalledDealCron's return values
 * are used there already.
 */
export function startWeeklyDiscoveryCron(pool: Pick<Pool, "query">): ReturnType<typeof setInterval> {
  const run = (): void => {
    runWeeklyDiscoveryCronTick(pool)
      .then((stats) => {
        if (stats.jobsCreated > 0 || stats.failures > 0) {
          logger.info(stats, "weekly discovery cron tick finished");
        }
      })
      .catch((err) => logger.error({ err }, "weekly discovery cron tick failed"));
  };

  run();
  return setInterval(run, DEFAULT_INTERVAL_MS);
}
