/**
 * Shared discovery-run machinery: building a waterfall of configured
 * discovery_sources (public_directory/Overpass today — see
 * SUPPORTED_CONNECTOR_TYPES below, kept identical to routes/discovery.ts's
 * own allowlist) and persisting whatever a connector genuinely found into
 * discovered_organizations/discovered_contacts.
 *
 * This is the generalization Milestone 3 Phase 2 asked for: previously
 * routes/discovery.ts's POST /discovery-sources/:id/run only ever invoked
 * ONE connector (whatever that one source's connector_type said), with no
 * fallback. This module reuses the EXISTING generic
 * providerWaterfall.ts#runProviderWaterfall (the same orchestrator
 * decisionMakerProvider.ts already uses for decision-maker lookups) to try
 * several configured discovery_sources, in priority order, and record which
 * one actually answered — rather than building a second, parallel waterfall
 * implementation.
 *
 * Both the single-source POST /:id/run endpoint (routes/discovery.ts,
 * unchanged call shape/tests) and the new multi-source POST
 * /discovery-sources/run endpoint, plus prospectingCampaigns.ts's "start
 * run" action, all funnel through persistDiscoveryResult below, so there is
 * exactly one place that decides how a connector's raw
 * ConnectorDiscoveryResult becomes real discovered_organizations /
 * discovered_contacts / decision_maker_cache rows.
 */

import type pg from "pg";
import { logger } from "./logger.js";
import {
  getConnector,
  UnsupportedIndustryError,
  isKnownListingHost,
  type ConnectorConfig,
  type ConnectorDiscoveryResult,
  type DiscoveredContact as ConnectorDiscoveredContact,
} from "@devlaunch/agent-sdk";
import { runProviderWaterfall, type WaterfallProvider, type WaterfallAttempt } from "./providerWaterfall.js";
import { verifyEmail, getLocalPartAndDomain } from "./emailVerification.js";
import { normalizePhone } from "./phoneVerification.js";
import {
  findDuplicateOrganization,
  findDuplicateContact,
  findPossibleDuplicateOrganization,
  normalizeDomain,
  normalizeOrgName,
  normalizeEmail,
  orgNameSimilarity,
} from "./dedup.js";
import { findDecisionMakers, buildDecisionMakerWaterfallForTenant } from "./decisionMakerProvider.js";
import type { ApolloDecisionMakerFilters } from "./apolloDecisionMakerProvider.js";
import {
  classifyDecisionMakerCandidates,
  summarizeBestClassification,
  DEFAULT_ICP_DECISION_MAKER_TITLES,
} from "./decisionMakerIdentification.js";

/**
 * 'public_directory' (PublicDirectoryConnector / Overpass) and 'licensed_api'
 * (Apollo.io company search, Google Programmable Search — see
 * resolveLicensedApiConnectorId below) are approved to actually run today —
 * kept identical to routes/discovery.ts's own SUPPORTED_CONNECTOR_TYPES so
 * both single- and multi-source runs reject the same unsupported connector
 * types the same way. 'csv_upload' has a real, working connector
 * (packages/agent-sdk/src/connectors/csvConnector.ts) but takes a
 * fundamentally different input shape (an uploaded CSV file, not an
 * industry/geography search) and has no upload UI/route wiring yet — not
 * folded into this waterfall to avoid silently treating "no CSV supplied" as
 * an honest "no result" when it's actually a caller error. See
 * docs/FEATURE_STATUS.md's punch list item 1.
 */
export const SUPPORTED_CONNECTOR_TYPES = ["public_directory", "licensed_api", "self_hosted_search"] as const;

/**
 * A 'licensed_api' discovery_sources row is a thin per-tenant config shell —
 * it must say WHICH licensed API it drives via `config.provider`, since more
 * than one real connector shares that one connector_type (Apollo company
 * search, Google Programmable Search). Caller-supplied, never guessed: an
 * unrecognized or missing provider is an unavailable source (handled by
 * buildDiscoveryWaterfallProviders below), never silently defaulted to one
 * specific API.
 */
export const LICENSED_API_PROVIDERS = ["apollo", "google_search", "tavily", "exa", "serpapi", "serper"] as const;
export type LicensedApiProvider = (typeof LICENSED_API_PROVIDERS)[number];

const LICENSED_API_CONNECTOR_ID: Record<LicensedApiProvider, string> = {
  apollo: "apollo-company-search",
  google_search: "google-search",
  // Sprint 1.1 ("Restore Reliable Live Company Discovery") task 5 — see
  // packages/agent-sdk/src/connectors/tavilySearchConnector.ts's doc comment
  // for why this provider was added: live-confirmed working in this
  // environment while Overpass/google_search were both confirmed broken.
  tavily: "tavily-search",
  // Reuses the real adapter contracts already proven live/working for
  // Competitor Discovery / Buying-Intent Signals (searchProviderManager.ts's
  // ExaSearchAdapter/SerpApiSearchAdapter, webSearchProvider.ts's
  // SerperSearchProvider) — see exaSearchConnector.ts/serpApiSearchConnector.ts/
  // serperSearchConnector.ts's own doc comments for why they're
  // self-contained connectors rather than imports of those apps/api classes.
  exa: "exa-search",
  serpapi: "serpapi-search",
  serper: "serper-search",
};

function isLicensedApiProvider(value: unknown): value is LicensedApiProvider {
  return typeof value === "string" && (LICENSED_API_PROVIDERS as readonly string[]).includes(value);
}

/** Resolves which registered SourceConnector id a source should invoke.
 * 'public_directory' is a 1:1 mapping; 'licensed_api' depends on the
 * source's own stored `config.provider`. Returns undefined (never throws)
 * when nothing matches — callers turn that into a descriptive
 * DiscoverySourceUnavailableError. */
function resolveConnectorId(source: DiscoverySourceRow): string | undefined {
  if (source.connector_type === "public_directory") return "public-directory";
  if (source.connector_type === "licensed_api") {
    const provider = (source.config ?? {}).provider;
    return isLicensedApiProvider(provider) ? LICENSED_API_CONNECTOR_ID[provider] : undefined;
  }
  // 'self_hosted_search' (SearXNG) has exactly one real connector — no
  // config.provider disambiguation needed, unlike 'licensed_api' which
  // shares its connector_type across several distinct providers.
  if (source.connector_type === "self_hosted_search") return "searxng-search";
  return undefined;
}

/**
 * Builds the input shape each connector actually expects. public_directory
 * takes {industry, geography, limit}; the licensed_api connectors
 * (ApolloConnector, GoogleSearchConnector) both require a non-empty `query`
 * string instead (see packages/agent-sdk/src/connectors/{apollo,
 * googleSearch}Connector.ts's parseInput) — built honestly from whatever
 * industry/geography this run actually has, never a fabricated placeholder.
 * Apollo additionally takes structured `industries`/`locations` filters,
 * which this also derives from the same resolved industry/geography rather
 * than introducing a second input shape for callers to supply.
 */
function buildConnectorInput(
  source: DiscoverySourceRow,
  resolved: DiscoveryRunInput,
): DiscoveryRunInput | Record<string, unknown> {
  if (source.connector_type !== "licensed_api" && source.connector_type !== "self_hosted_search") return resolved;
  const provider = (source.config ?? {}).provider;
  // Sprint 1.4: a source's stored config MAY carry an explicit free-text
  // `query` — lets an operator (or ICP-aware source generation) target a
  // specific search intent ("private engineering colleges in India") rather
  // than always falling back to a generic `${industry} ${geography}`
  // concatenation, which is exactly what produced generic "school India" /
  // "college India" searches for an Engineering Colleges & Placement
  // Offices ICP instead of ICP-specific terms. Falls back to the existing
  // industry+geography join when no explicit query is configured — no
  // behavior change for any source that doesn't set one.
  const configuredQuery = (source.config ?? {}).query;
  const queryParts = [resolved.industry, resolved.geography].filter(
    (part): part is string => typeof part === "string" && part.length > 0,
  );
  const query =
    typeof configuredQuery === "string" && configuredQuery.trim()
      ? configuredQuery.trim()
      : queryParts.length > 0
        ? queryParts.join(" ")
        : (resolved.industry ?? resolved.geography ?? "");
  if (provider === "apollo") {
    return {
      query,
      limit: resolved.limit,
      industries: resolved.industry ? [resolved.industry] : undefined,
      locations: resolved.geography ? [resolved.geography] : undefined,
    };
  }
  // provider === "google_search" | "tavily" | "exa" | "serpapi" | "serper" —
  // all take the identical { query, limit } shape (GoogleSearchConnectorInput /
  // TavilySearchConnectorInput / ExaSearchConnectorInput / SerpApiSearchConnectorInput /
  // SerperSearchConnectorInput). 'self_hosted_search' (SearXNG, no
  // config.provider) takes the same { query, limit } shape too
  // (SearxngSearchConnectorInput).
  return { query, limit: resolved.limit };
}

export interface DiscoverySourceRow {
  id: string;
  connector_type: string;
  name: string;
  enabled: boolean;
  rate_limit_per_minute: number;
  terms_note: string | null;
  config: Record<string, unknown> | null;
  /** Provider resilience (Sprint 1.1 task 5) — see migration
   * 722_add_discovery_source_health.sql. Optional on the type because older
   * in-memory test fixtures/callers may not populate it; treated as
   * 'unknown'/0/null (never checked) when absent, same as a fresh row. */
  health_status?: "unknown" | "healthy" | "degraded";
  consecutive_failures?: number;
  last_health_checked_at?: string | Date | null;
}

/**
 * A source is only put into cooldown (skipped without a real network call)
 * once it has failed this many REAL attempts in a row — one isolated
 * failure never triggers it, since transient blips are expected and the
 * waterfall already tolerates a single error attempt per run. Mirrors the
 * Overpass diagnosis this sprint did live: a single 406/timeout is not
 * enough to call a provider "dead", but repeated failures across multiple
 * runs are.
 */
export const DEGRADE_AFTER_CONSECUTIVE_FAILURES = 2;

/**
 * Once a source is degraded, it is skipped (no network call) for this long
 * after its last real attempt — long enough to stop hammering a confirmed-
 * dead provider on every discovery run (this sprint's Overpass mirrors are
 * tried at most once per cooldown window instead of once per run), short
 * enough that a provider which comes back up is retried the same day rather
 * than needing a manual re-enable.
 */
export const DEGRADED_COOLDOWN_MS = 15 * 60 * 1000;

function isInCooldown(source: DiscoverySourceRow, now: () => number): boolean {
  if (source.health_status !== "degraded") return false;
  if ((source.consecutive_failures ?? 0) < DEGRADE_AFTER_CONSECUTIVE_FAILURES) return false;
  if (!source.last_health_checked_at) return false;
  const lastChecked = new Date(source.last_health_checked_at).getTime();
  if (Number.isNaN(lastChecked)) return false;
  return now() - lastChecked < DEGRADED_COOLDOWN_MS;
}

/**
 * Persists the real outcome of one waterfall attempt against `source` into
 * discovery_sources' health columns (migration
 * 722_add_discovery_source_health.sql) — the only place these columns are
 * written. A success resets the source straight back to 'healthy' with
 * consecutive_failures = 0; a real failure increments consecutive_failures
 * and marks the source 'degraded' once it crosses
 * DEGRADE_AFTER_CONSECUTIVE_FAILURES. Deliberately NEVER called for the
 * cooldown-skip path itself (no real request was made, so it would be
 * dishonest to record it as another failed "attempt") — only for an attempt
 * that actually invoked connector.discover().
 */
async function recordDiscoverySourceHealth(
  tenantDb: pg.PoolClient,
  sourceId: string,
  outcome: "success" | "error",
): Promise<void> {
  if (outcome === "success") {
    await tenantDb.query(
      `UPDATE discovery_sources SET health_status = 'healthy', consecutive_failures = 0, last_health_checked_at = now() WHERE id = $1`,
      [sourceId],
    );
    return;
  }
  await tenantDb.query(
    `UPDATE discovery_sources
     SET consecutive_failures = consecutive_failures + 1,
         health_status = CASE WHEN consecutive_failures + 1 >= $2 THEN 'degraded' ELSE health_status END,
         last_health_checked_at = now()
     WHERE id = $1`,
    [sourceId, DEGRADE_AFTER_CONSECUTIVE_FAILURES],
  );
}

export interface DiscoveryRunInput {
  industry?: string;
  geography?: string;
  /** Real, physical area name(s) a public_directory (OpenStreetMap/Overpass)
   * search should target individually — e.g. an ICP geography of "India
   * (Bengaluru, Hyderabad, ... and nationwide remote)" expands to
   * ["Bengaluru", "Hyderabad", ...] (see
   * apps/api/src/lib/icpGeographyResolution.ts). Only consulted by
   * public_directory; licensed_api/self_hosted_search connectors keep using
   * `geography`/`industry` exactly as before — unaffected by this field. */
  geographyAreas?: string[];
  limit?: number;
}

/** Thrown by a source's provider.run() when the source itself can't be used
 * (disabled, unsupported connector_type, connector not registered) — the
 * waterfall records this as an "error" attempt and moves on to the next
 * configured source rather than aborting the whole run. */
export class DiscoverySourceUnavailableError extends Error {}

export interface SourceDiscoveryResult extends ConnectorDiscoveryResult {
  /** Which discovery_sources row actually produced this result — the
   * waterfall's `answeredBy` is the human-readable source name; this is the
   * stable id persistDiscoveryResult needs to tag created rows with. */
  sourceId: string;
}

/**
 * Builds one WaterfallProvider per configured discovery_sources row, each
 * invoking its real registered SourceConnector with `overrides` merged over
 * the source's own stored config (overrides win — same precedence the
 * existing single-source /:id/run endpoint already uses). A source that's
 * disabled, has an unsupported connector_type, or has no registered
 * connector throws DiscoverySourceUnavailableError, which the waterfall
 * records as an error attempt rather than letting it abort the whole run —
 * exactly the "a provider that throws doesn't take down the whole lookup"
 * contract runProviderWaterfall already documents.
 */
export function buildDiscoveryWaterfallProviders(
  sources: DiscoverySourceRow[],
  overrides: DiscoveryRunInput,
  opts?: { tenantDb?: pg.PoolClient; now?: () => number },
): WaterfallProvider<DiscoveryRunInput, SourceDiscoveryResult>[] {
  const tenantDb = opts?.tenantDb;
  const now = opts?.now ?? (() => Date.now());

  return sources.map((source) => ({
    name: source.name,
    async run(_input: DiscoveryRunInput): Promise<SourceDiscoveryResult> {
      if (!source.enabled) {
        throw new DiscoverySourceUnavailableError(`Discovery source "${source.name}" is disabled`);
      }
      if (!(SUPPORTED_CONNECTOR_TYPES as readonly string[]).includes(source.connector_type)) {
        throw new DiscoverySourceUnavailableError(
          `connector_type "${source.connector_type}" is not available to run yet — only ` +
            `${SUPPORTED_CONNECTOR_TYPES.join(", ")} is approved for use right now.`,
        );
      }
      const connectorId = resolveConnectorId(source);
      const connector = connectorId ? getConnector(connectorId) : undefined;
      if (!connector) {
        const providerNote =
          source.connector_type === "licensed_api"
            ? ` Discovery source "${source.name}" has config.provider = ` +
              `${JSON.stringify((source.config ?? {}).provider ?? null)} — must be one of ` +
              `${LICENSED_API_PROVIDERS.join(", ")}.`
            : "";
        throw new DiscoverySourceUnavailableError(
          `Connector for "${source.connector_type}" is not registered.${providerNote}`,
        );
      }

      // Circuit breaker (Sprint 1.1 task 5): a source confirmed repeatedly
      // dead across real attempts is skipped — NO network call at all — for
      // DEGRADED_COOLDOWN_MS after its last real attempt, so a known-down
      // provider (e.g. every Overpass mirror failing) isn't hammered again on
      // every single discovery run. This is never the only configured
      // source's only chance in a run: it just means this run falls straight
      // through to the next configured provider, same as any other
      // DiscoverySourceUnavailableError.
      if (isInCooldown(source, now)) {
        throw new DiscoverySourceUnavailableError(
          `Discovery source "${source.name}" is in cooldown after ${source.consecutive_failures} consecutive ` +
            `real failures (most recently at ${new Date(source.last_health_checked_at as string).toISOString()}) — ` +
            `skipping without a network call to avoid hammering a confirmed-degraded provider. It will be retried ` +
            `again after the cooldown window.`,
        );
      }

      const storedConfig = source.config ?? {};
      const resolvedInput = {
        industry: overrides.industry ?? (storedConfig.industry as string | undefined),
        geography: overrides.geography ?? (storedConfig.geography as string | undefined),
        geographyAreas: overrides.geographyAreas ?? (storedConfig.geographyAreas as string[] | undefined),
        limit: overrides.limit ?? (storedConfig.limit as number | undefined),
      };
      const connectorInput = buildConnectorInput(source, resolvedInput);
      const connectorConfig: ConnectorConfig = {
        rateLimitPerMinute: source.rate_limit_per_minute,
        enabled: source.enabled,
        termsNote: source.terms_note ?? connector.termsNote,
      };

      try {
        const discovery = await connector.discover(connectorInput, connectorConfig);
        if (tenantDb) await recordDiscoverySourceHealth(tenantDb, source.id, "success");
        return { ...discovery, sourceId: source.id };
      } catch (err) {
        if (err instanceof UnsupportedIndustryError) {
          // A caller/config error (bad industry string), not a real
          // provider-health signal — never counted against the source.
          throw err;
        }
        if (tenantDb) await recordDiscoverySourceHealth(tenantDb, source.id, "error");
        throw err;
      }
    },
  }));
}

/** A SourceDiscoveryResult with zero organizations counts as "no result" for
 * waterfall purposes (same semantics as the default isEmpty, made explicit
 * here since SourceDiscoveryResult is an object, not an array). */
function isEmptyDiscoveryResult(result: SourceDiscoveryResult): boolean {
  return result.organizations.length === 0;
}

export interface DiscoveryWaterfallOutcome {
  result: SourceDiscoveryResult | null;
  /** The discovery_sources.id that actually answered, or null if every
   * configured source was tried (or errored/disabled) without a result. */
  answeredBySourceId: string | null;
  /** Human-readable name of the source that answered, for display/audit. */
  answeredBySourceName: string | null;
  attempts: WaterfallAttempt[];
}

/**
 * Runs the real generic waterfall (providerWaterfall.ts#runProviderWaterfall
 * — not a second implementation) across `sources`, in the order given (the
 * caller is responsible for ordering them, e.g. by
 * prospecting_campaign_sources.priority). Never throws for a bad-practice
 * reason like one source being disabled or unsupported — those are errors
 * recorded per-attempt (see buildDiscoveryWaterfallProviders), so a single
 * misconfigured source can't take down an otherwise-working multi-source
 * run.
 */
export async function runDiscoveryWaterfall(
  sources: DiscoverySourceRow[],
  overrides: DiscoveryRunInput,
  opts?: { tenantDb?: pg.PoolClient },
): Promise<DiscoveryWaterfallOutcome> {
  const providers = buildDiscoveryWaterfallProviders(sources, overrides, opts);
  const outcome = await runProviderWaterfall(providers, overrides, { isEmpty: isEmptyDiscoveryResult });
  return {
    result: outcome.result,
    answeredBySourceId: outcome.result?.sourceId ?? null,
    answeredBySourceName: outcome.answeredBy,
    attempts: outcome.attempts,
  };
}

/**
 * Defensive redaction applied to every provider error message before it is
 * persisted (pipeline_stage_executions.error_message / .detail,
 * weekly_discovery_runs.error_message). Every connector in this codebase is
 * already confirmed to never embed a raw secret in a thrown error message
 * (OverpassDirectoryApiClient's failures are a URL + HTTP status + a short
 * response-body snippet; TavilySearchConnector's failures never interpolate
 * `this.apiKey`) — this is cheap insurance against a future connector (or a
 * redirected response body echoing a request header) doing so, not evidence
 * that a leak was ever observed. Strips `Bearer <token>` and any bare
 * 24+ char alphanumeric run that looks key-shaped; ordinary hostnames/paths
 * survive because `.`/`/` break the word-boundary match into short pieces.
 */
export function redactSecrets(message: string): string {
  return message
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]")
    .replace(/\b(?=[A-Za-z0-9_-]{24,}\b)(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{24,}\b/g, "[redacted]");
}

const MAX_ATTEMPT_ERROR_CHARS = 220;

function safeAttemptSummary(attempt: WaterfallAttempt): string {
  const reason = attempt.error ? redactSecrets(attempt.error).slice(0, MAX_ATTEMPT_ERROR_CHARS) : "no result";
  return `${attempt.provider}: ${reason}`;
}

export type DiscoveryRunStatus = "completed" | "partial" | "failed";

export interface ClassifiedDiscoveryWaterfallOutcome {
  status: DiscoveryRunStatus;
  errorMessage: string | null;
}

/**
 * Classifies what a discovery waterfall's `attempts` actually show into an
 * honest run-level status + error_message. Fixes the bug this sprint's
 * diagnosis confirmed live: `runDiscoveryPipelineForProject`
 * (weeklyDiscoveryCron.ts) previously treated "no source produced a result"
 * as always `completed, 0/0, no error_message` — indistinguishable from a
 * genuine zero-match search. This restores that distinction using the exact
 * same `attempts` data `runDiscoveryWaterfall` already computed (previously
 * discarded entirely once `outcome.result` was null).
 */
export function classifyDiscoveryWaterfallOutcome(
  sources: DiscoverySourceRow[],
  attempts: WaterfallAttempt[],
): ClassifiedDiscoveryWaterfallOutcome {
  if (sources.length === 0) {
    return { status: "failed", errorMessage: "No enabled discovery_sources configured for this project." };
  }
  if (attempts.length === 0) {
    // Defensive only — the waterfall always attempts at least the first
    // configured provider when sources.length > 0; never fabricate a status
    // if this is somehow reached anyway.
    return { status: "failed", errorMessage: "No discovery source was attempted." };
  }

  const successAttempt = attempts.find((a) => a.status === "success");
  const errorAttempts = attempts.filter((a) => a.status === "error");

  if (successAttempt) {
    if (errorAttempts.length === 0) return { status: "completed", errorMessage: null };
    return {
      status: "partial",
      errorMessage:
        `Found organizations via "${successAttempt.provider}", but ${errorAttempts.length} of ${attempts.length} ` +
        `discovery source(s) failed: ${errorAttempts.map(safeAttemptSummary).join("; ")}`,
    };
  }

  if (errorAttempts.length === attempts.length) {
    return {
      status: "failed",
      errorMessage: `All ${attempts.length} discovery source(s) failed. ${errorAttempts.map(safeAttemptSummary).join("; ")}`,
    };
  }

  if (errorAttempts.length > 0) {
    return {
      status: "partial",
      errorMessage:
        `No organizations found; ${errorAttempts.length} of ${attempts.length} discovery source(s) failed to ` +
        `execute: ${errorAttempts.map(safeAttemptSummary).join("; ")}`,
    };
  }

  // Every attempted source executed cleanly (status "no_result") and
  // genuinely found nothing — an honest zero, not a hidden failure.
  return { status: "completed", errorMessage: null };
}

/** Coarse, display-friendly bucket for one failed attempt's error message —
 * NOT exhaustive, just enough for the UI/audit trail to show "timeout" vs.
 * "not configured" vs. "rate limited" instead of only a raw message string.
 * Never changes behavior (retry/cooldown logic already happened inside the
 * connector before this runs) — purely descriptive. */
export function categorizeAttemptError(message: string | undefined): string {
  if (!message) return "none";
  const m = message.toLowerCase();
  if (m.includes("not configured") || m.includes("notconfigurederror")) return "not_configured";
  if (m.includes("geography is required")) return "missing_geography";
  if (m.includes("is disabled")) return "disabled";
  if (m.includes("cooldown")) return "cooldown_skip";
  if (m.includes("timeout") || m.includes("aborted") || m.includes("timed out")) return "timeout";
  if (m.includes("429") || m.includes("rate")) return "rate_limited";
  if (m.includes("406")) return "banned";
  if (m.includes("401") || m.includes("403") || m.includes("authentication")) return "auth_error";
  if (m.includes("not registered") || m.includes("not available")) return "unavailable";
  return "error";
}

export type DiscoverySourceAttemptStatus = "succeeded" | "failed" | "skipped";

/**
 * Persists one pipeline_stage_executions row per source attempt the
 * waterfall actually made (stage = 'discovery_source_attempt' — see
 * 727_add_discovery_source_attempt_stage.sql) so the per-source outcome
 * (which provider, succeeded/failed/skipped, a safe redacted error summary,
 * timing, error category) survives past the single run-level error_message
 * string — previously `outcome.attempts` was computed and then discarded
 * entirely. `attempts[i]` corresponds to `sources[i]` because
 * runProviderWaterfall tries providers strictly in the order
 * buildDiscoveryWaterfallProviders built them from `sources`, and only ever
 * stops early (fewer attempts than sources) on a genuine success. Never
 * throws — a logging failure here must not take down the pipeline run it is
 * describing (same contract as weeklyDiscoveryCron.ts's own recordStage).
 */
export async function persistDiscoverySourceAttempts(
  tenantDb: pg.PoolClient,
  ctx: { tenantId: string; projectId: string; weeklyDiscoveryRunId: string | null },
  sources: DiscoverySourceRow[],
  attempts: WaterfallAttempt[],
): Promise<void> {
  for (let i = 0; i < attempts.length; i++) {
    const attempt = attempts[i];
    const source = sources[i] as DiscoverySourceRow | undefined;
    const errorCategory = attempt.status === "error" ? categorizeAttemptError(attempt.error) : null;
    const status: DiscoverySourceAttemptStatus =
      attempt.status !== "error"
        ? "succeeded"
        : errorCategory === "cooldown_skip" || errorCategory === "disabled" || errorCategory === "unavailable"
          ? "skipped"
          : "failed";
    const completedAt = new Date();
    const startedAt = new Date(completedAt.getTime() - attempt.durationMs);
    const errorMessage = attempt.error ? redactSecrets(attempt.error).slice(0, 1000) : null;

    try {
      await tenantDb.query(
        `INSERT INTO pipeline_stage_executions
           (tenant_id, project_id, organization_id, weekly_discovery_run_id, stage, status, detail, error_message, started_at, completed_at)
         VALUES ($1, $2, NULL, $3, 'discovery_source_attempt', $4, $5::jsonb, $6, $7, $8)`,
        [
          ctx.tenantId,
          ctx.projectId,
          ctx.weeklyDiscoveryRunId,
          status,
          JSON.stringify({
            sourceId: source?.id ?? null,
            sourceName: attempt.provider,
            connectorType: source?.connector_type ?? null,
            outcome: attempt.status,
            errorCategory,
            durationMs: attempt.durationMs,
          }),
          errorMessage,
          startedAt,
          completedAt,
        ],
      );
      // Live Discovery Progress Center heartbeat (737_add_heartbeat_to_
      // weekly_discovery_runs.sql) — same convention as weeklyDiscoveryCron.ts's
      // recordStage(): any real stage activity bumps the run's liveness
      // signal. Best effort, never aborts the attempt it's recording.
      if (ctx.weeklyDiscoveryRunId) {
        await tenantDb
          .query(`UPDATE weekly_discovery_runs SET last_heartbeat_at = now() WHERE id = $1`, [ctx.weeklyDiscoveryRunId])
          .catch((err) => {
            logger.error({ err, weeklyDiscoveryRunId: ctx.weeklyDiscoveryRunId }, "persistDiscoverySourceAttempts: failed to update run heartbeat");
          });
      }
    } catch (err) {
      logger.error(
        { err, tenantId: ctx.tenantId, projectId: ctx.projectId, sourceId: source?.id },
        "persistDiscoverySourceAttempts: failed to record a source attempt",
      );
    }
  }
}

/**
 * Resolves which buyer-persona job titles a decision-maker lookup for this
 * tenant/project should be filtered against (see decisionMakerIdentification.ts's
 * withRelevanceFilter, applied inside buildDecisionMakerWaterfallForTenant):
 *   1. A caller-supplied `apolloFilters.jobTitles` always wins (the existing
 *      on-demand "POST /:id/decision-makers" route — routes/discovery.ts —
 *      already lets a user pick explicit titleGroups/jobTitles for one
 *      manual lookup; that explicit choice must never be silently
 *      overridden by the project's standing ICP).
 *   2. Otherwise, the project's currently-APPROVED icp_profiles row's own
 *      `decision_maker_titles` (717_add_icp_approval_workflow.sql) — "the
 *      approved ICP's buyer personas" the spec requires targeting — when
 *      one exists and actually lists titles.
 *   3. Otherwise `undefined`, letting buildDecisionMakerWaterfallForTenant
 *      fall back to its own built-in DEFAULT_ICP_DECISION_MAKER_TITLES
 *      (never an unfiltered/unscoped search).
 */
/**
 * decisionMakerIdentification.ts#classifyDecisionMakerRole's free-text
 * 'department_contact' context: the currently-approved ICP's own `segment`/
 * `description` (007_create_icp_profiles.sql — tenant-entered, never
 * fabricated here). [] (not undefined) means "no department context
 * available", which classifyDecisionMakerRole treats as "a title with no
 * target-role match honestly falls to 'unrelated_employee'", never a
 * fabricated department match.
 */
async function resolveTargetDecisionMakerRoles(
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
  apolloFilters?: ApolloDecisionMakerFilters,
): Promise<{ targetRoles: string[] | undefined; departmentContext: string[] }> {
  // An explicit non-empty jobTitles filter always wins AND skips the
  // icp_profiles query entirely (pre-existing, test-documented contract —
  // see discovery.test.ts's "threads a named titleGroups selection..." case)
  // — so department context is honestly [] here (no ICP row was ever
  // consulted for this call), not fabricated from nothing.
  if (apolloFilters?.jobTitles && apolloFilters.jobTitles.length > 0) {
    return { targetRoles: apolloFilters.jobTitles, departmentContext: [] };
  }
  // Single query serves both this function's pre-existing job
  // (decision_maker_titles) and the newer department-context lookup below —
  // deliberately NOT two separate round-trips to the same approved
  // icp_profiles row.
  const icp = await tenantDb.query<{
    decision_maker_titles: string[] | null;
    segment: string | null;
    description: string | null;
  }>(
    `SELECT decision_maker_titles, segment, description FROM icp_profiles
     WHERE tenant_id = $1 AND project_id = $2 AND status = 'approved'
     ORDER BY is_primary DESC, updated_at DESC
     LIMIT 1`,
    [tenantId, projectId],
  );
  const row = icp.rows[0];
  const departmentContext = row
    ? [row.segment, row.description].filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    : [];
  const titles = row?.decision_maker_titles;
  return { targetRoles: titles && titles.length > 0 ? titles : undefined, departmentContext };
}

/**
 * Runs the decision-maker provider waterfall (decisionMakerProvider.ts) for
 * one organization and upserts the outcome into decision_maker_cache (one
 * row per organization). `findDecisionMakers` itself never throws, so this
 * never aborts a caller's larger persistence loop over a decision-maker
 * lookup.
 *
 * NEVER-DOWNGRADE GUARD (Sprint 1.2 gap fix): persistDiscoveryResult below
 * calls this for EVERY organization a discovery run touches, including
 * organizations that already existed from an earlier run (duplicates are
 * still re-looked-up, since a provider that previously errored/was
 * unconfigured might answer now). Before this fix, a transient provider
 * failure or a temporary empty result on a LATER run would unconditionally
 * overwrite an earlier genuine 'found' cache row with 'no_result' —
 * silently erasing the real decision-maker evidence leadQualification.ts's
 * checkDecisionMakerFound depends on, flipping an already-qualified lead to
 * disqualified for a reason that has nothing to do with that organization
 * actually losing its decision-maker. This directly violated the spec's
 * "existing qualified leads are never downgraded by an incomplete later
 * run" and "failed provider responses never count as verification" rules —
 * a failed/empty response must not count as evidence of anything, including
 * evidence that erases a prior success. Fix: if this organization already
 * has a cached 'found' result and the new attempt is NOT also 'found', the
 * existing row is left untouched and returned as-is. A later run that
 * genuinely finds decision-makers again still updates the cache with fresh
 * data (status stays 'found', contacts refreshed) — this guard only blocks
 * a downgrade, never an upgrade or a same-tier refresh.
 *
 * Sprint 1.3: previously built the Apollo-only `buildDecisionMakerWaterfall`
 * (prepending ApolloDecisionMakerProvider only when a tenant/env Apollo
 * credential resolved, else just the honest NotConfigured stub) — the
 * richer Hunter/Clearbit/Apollo/People-Data-Labs waterfall
 * (`buildDecisionMakerWaterfallForTenant`, decisionMakerProvider.ts) already
 * existed but was never actually called from this, the real
 * discovery-to-qualification persistence path. Now uses that richer
 * waterfall, with `resolveTargetDecisionMakerRoles` below supplying the
 * buyer-persona title list each real provider is filtered against (an
 * approved ICP's own `decision_maker_titles`, a caller-supplied
 * `apolloFilters.jobTitles`, or a sensible built-in default).
 */
export async function lookupAndCacheDecisionMakers(
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
  organizationId: string,
  organizationName: string,
  domain: string | null,
  apolloFilters?: ApolloDecisionMakerFilters,
) {
  const existing = await tenantDb.query(
    `SELECT * FROM decision_maker_cache WHERE organization_id = $1 AND tenant_id = $2`,
    [organizationId, tenantId],
  );
  const existingRow = existing.rows[0];

  const { targetRoles, departmentContext } = await resolveTargetDecisionMakerRoles(
    tenantDb,
    tenantId,
    projectId,
    apolloFilters,
  );

  const outcome = await findDecisionMakers(
    { organizationName, domain },
    await buildDecisionMakerWaterfallForTenant(tenantDb, tenantId, projectId, targetRoles),
  );

  // "Decision-maker role relevance" classification (746_add_role_
  // classification_to_decision_maker_cache.sql): label each candidate
  // decision_maker/influencer/department_contact/unrelated_employee/unknown
  // on top of the ranking/filtering the waterfall above already applied —
  // this never changes which contacts are cached, only adds an explained
  // category to each. `targetRoles` falls back to
  // buildDecisionMakerWaterfallForTenant's own DEFAULT_ICP_DECISION_MAKER_TITLES
  // when no approved ICP title list resolved (resolveTargetDecisionMakerRoles
  // already returns undefined in that case) — classifyDecisionMakerCandidates
  // itself only returns 'unknown' for an empty role list, so pass the same
  // resolved default the waterfall used, not an empty array.
  const classificationTargetRoles =
    targetRoles && targetRoles.length > 0 ? targetRoles : DEFAULT_ICP_DECISION_MAKER_TITLES;
  const classifiedContacts = classifyDecisionMakerCandidates(
    outcome.contacts,
    classificationTargetRoles,
    departmentContext,
  );
  const bestClassification = summarizeBestClassification(classifiedContacts);

  // Company-identity-resolution P0 fix: the never-downgrade guard below
  // exists to protect a genuinely good prior result from a transient
  // provider hiccup — it must NOT also protect an identity-contaminated
  // result forever (the live bug this closes: a cached "found" contact
  // whose email belongs to a directory/social host, e.g. a Yelp employee
  // returned for an organization whose domain was wrongly recorded as
  // yelp.com — see leadQualification.ts's isListingHostContact). A cached
  // contact like that is not "a worse new attempt lost a good old result";
  // it was never a good result. Detecting and overwriting it here, instead
  // of only blocking it later at the qualification gate, means a fresh
  // lookup actually converges on the correct (possibly empty) answer rather
  // than the contaminated one being echoed back forever.
  const existingContactsAreContaminated = (existingRow?.contacts ?? []).some((c: { email: string | null }) => {
    if (!c?.email) return false;
    const parts = getLocalPartAndDomain(c.email);
    return parts !== null && isKnownListingHost(parts.domain);
  });

  if (existingRow && existingRow.status === "found" && outcome.status !== "found" && !existingContactsAreContaminated) {
    logger.warn(
      { tenantId, organizationId, previousStatus: existingRow.status, newStatus: outcome.status },
      "lookupAndCacheDecisionMakers: new attempt did not reproduce a previously-found result — " +
        "keeping the existing cached decision-maker(s) rather than downgrading on a transient/empty re-attempt",
    );
    return existingRow;
  }
  if (existingContactsAreContaminated && existingRow && existingRow.status === "found" && outcome.status !== "found") {
    logger.warn(
      { tenantId, organizationId },
      "lookupAndCacheDecisionMakers: existing cached result was identity-contaminated (a candidate's email " +
        "belonged to a directory/social host) — overwriting with this re-attempt's (possibly empty) result " +
        "instead of preserving it",
    );
  }

  const result = await tenantDb.query(
    `INSERT INTO decision_maker_cache (
       tenant_id, organization_id, provider, status, contacts, attempts, looked_up_at,
       best_contact_classification, best_contact_classification_reason
     )
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, now(), $7, $8)
     ON CONFLICT (organization_id) DO UPDATE SET
       provider = EXCLUDED.provider,
       status = EXCLUDED.status,
       contacts = EXCLUDED.contacts,
       attempts = EXCLUDED.attempts,
       looked_up_at = EXCLUDED.looked_up_at,
       best_contact_classification = EXCLUDED.best_contact_classification,
       best_contact_classification_reason = EXCLUDED.best_contact_classification_reason
     RETURNING *`,
    [
      tenantId,
      organizationId,
      outcome.provider,
      outcome.status,
      JSON.stringify(classifiedContacts),
      JSON.stringify(outcome.attempts),
      bestClassification?.category ?? null,
      bestClassification?.reason ?? null,
    ],
  );
  return result.rows[0];
}

export interface PersistDiscoveryResultOutcome {
  organizationsFound: number;
  organizationsCreated: number;
  organizationsDuplicate: number;
  contactsCreated: number;
  contactsDuplicate: number;
  organizations: Record<string, unknown>[];
}

/**
 * Persists one connector's ConnectorDiscoveryResult into
 * discovered_organizations (+ discovered_contacts, when present) — the same
 * dedup-first, insert-or-reuse logic routes/discovery.ts's single-source
 * POST /:id/run has always used, extracted here so the new multi-source
 * waterfall run and prospectingCampaigns.ts's "start run" action don't
 * duplicate it. `prospectingCampaignId`, when supplied, tags every newly
 * inserted discovered_organizations row so a campaign's results summary can
 * be computed from real rows later (see prospectingCampaigns.ts) — a
 * duplicate organization that already existed under a different (or no)
 * campaign is left untouched, not silently re-tagged.
 */
export async function persistDiscoveryResult(
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
  discoverySourceId: string,
  discovery: ConnectorDiscoveryResult,
  opts?: { prospectingCampaignId?: string | null },
): Promise<PersistDiscoveryResultOutcome> {
  const prospectingCampaignId = opts?.prospectingCampaignId ?? null;

  let organizationsCreated = 0;
  let organizationsDuplicate = 0;
  let contactsCreated = 0;
  let contactsDuplicate = 0;
  const persistedOrganizations: Record<string, unknown>[] = [];

  for (const org of discovery.organizations) {
    const duplicate = await findDuplicateOrganization(tenantDb, projectId, {
      domain: org.domain,
      name: org.name,
    });

    let orgRow: Record<string, unknown>;
    if (duplicate) {
      organizationsDuplicate += 1;
      const existing = await tenantDb.query(
        `SELECT * FROM discovered_organizations WHERE id = $1 AND tenant_id = $2`,
        [duplicate.id, tenantId],
      );
      orgRow = existing.rows[0];
    } else {
      const normalizedDomain = normalizeDomain(org.domain);
      const normalizedName = normalizeOrgName(org.name);
      // website_source_classification is purely descriptive evidence about
      // org.sourceUrl, written by the connector (sourceClassification.ts via
      // tavilySearchConnector.ts) — a connector that doesn't classify its
      // source (e.g. publicDirectoryConnector/csvConnector/apolloConnector)
      // leaves this null rather than guessing. website_status starts
      // 'unavailable' when org.domain is null/absent (no website at all to
      // verify yet — see migration 723) or 'unverified' when a domain is on
      // record but hasn't been crawled/confirmed yet by
      // companyVerification.ts.
      const rawMetadata = (org.rawMetadata ?? {}) as Record<string, unknown>;
      const websiteSourceClassification =
        typeof rawMetadata.sourceUrlClassification === "string" ? rawMetadata.sourceUrlClassification : null;
      const websiteStatus = org.domain ? "unverified" : "unavailable";
      // Sprint 1.4 P0 fix: a connector that classified this result as
      // 'needs_review' (sourceClassification.ts's candidateDispositionFor —
      // a directory/social-profile listing, real evidence an organization
      // might exist but not itself that organization's site) is persisted
      // as status='needs_review' with the classifier's own reason, instead
      // of indistinguishable 'new'. Rejected results never reach here at
      // all — the connector already dropped them before returning. A
      // connector that doesn't classify its source (Overpass/CSV/Apollo)
      // leaves candidateDisposition absent, and this row defaults to the
      // existing 'new' status exactly as before.
      const candidateDisposition = typeof rawMetadata.candidateDisposition === "string" ? rawMetadata.candidateDisposition : null;
      const status = candidateDisposition === "needs_review" ? "needs_review" : "new";
      const rejectionReason =
        candidateDisposition === "needs_review" && typeof rawMetadata.sourceUrlClassificationReason === "string"
          ? rawMetadata.sourceUrlClassificationReason
          : null;
      // verification_state (741_create_organization_verification_evidence.sql)
      // initial value: mirrors the same signals website_status/status above
      // already derive from, so a brand-new row starts in the honest
      // lifecycle stage companyVerification.ts will move it on from —
      // 'needs_review' when the connector itself flagged the source as a
      // directory/social listing, 'pending_verification' when there's a
      // domain on record but no crawl has run yet, 'discovered' when there
      // is nothing to verify at all yet (no domain).
      const verificationState = status === "needs_review" ? "needs_review" : org.domain ? "pending_verification" : "discovered";
      const inserted = await tenantDb.query(
        `INSERT INTO discovered_organizations
           (tenant_id, project_id, discovery_source_id, name, domain, normalized_domain, normalized_name, source_url, raw_metadata, discovered_at, source_confidence, prospecting_campaign_id, website_status, website_source_classification, status, rejection_reason, verification_state)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14, $15, $16, $17)
         ON CONFLICT (tenant_id, project_id, normalized_domain) WHERE normalized_domain IS NOT NULL DO NOTHING
         RETURNING *`,
        [
          tenantId,
          projectId,
          discoverySourceId,
          org.name,
          org.domain ?? null,
          normalizedDomain,
          normalizedName,
          org.sourceUrl,
          JSON.stringify(org.rawMetadata ?? {}),
          org.discoveredAt,
          // A connector-sourced row is a direct listing from the source — a
          // stronger signal than a human-entered manual-create row (which
          // defaults to 'unconfirmed'). NOTE: this reflects confidence that
          // the ORGANIZATION itself is real (the connector really surfaced
          // it), not that its recorded domain is an official website —
          // website_status/website_source_classification carry that
          // separately, and leadQualification.ts's companyVerified check
          // additionally requires a real `domain` to be present, which is
          // now only ever set from an official-website-classified (or
          // independently-corroborated) source URL — see
          // tavilySearchConnector.ts / sourceClassification.ts.
          "verified",
          prospectingCampaignId,
          websiteStatus,
          websiteSourceClassification,
          status,
          rejectionReason,
          verificationState,
        ],
      );
      if (inserted.rowCount && inserted.rowCount > 0) {
        organizationsCreated += 1;
        orgRow = inserted.rows[0];

        // Duplicate/alternate-name resolution evidence (spec item 5):
        // dedup.ts's findPossibleDuplicateOrganization already existed
        // (fuzzy name-similarity tier, 441_add_possible_duplicate_to_
        // discovered_organizations.sql's possible_duplicate_of column) but
        // was never actually called from the real insert path — confirmed
        // by grepping every caller before writing this. It never auto-merges
        // (same contract as the exact-match tier above, which DOES skip
        // insertion on an exact domain/name hit) — this only flags the
        // signals considered as a real evidence row for a human to review,
        // exactly per the spec's "persist the evidence considered... rather
        // than auto-merging" requirement.
        const possibleDuplicate = await findPossibleDuplicateOrganization(tenantDb, projectId, { name: org.name }, orgRow.id as string);
        if (possibleDuplicate) {
          const similarity = orgNameSimilarity(normalizedName, normalizeOrgName(possibleDuplicate.name));
          await tenantDb.query(`UPDATE discovered_organizations SET possible_duplicate_of = $1 WHERE id = $2 AND tenant_id = $3`, [
            possibleDuplicate.id,
            orgRow.id,
            tenantId,
          ]);
          await tenantDb.query(
            `INSERT INTO organization_verification_evidence
               (tenant_id, project_id, organization_id, evidence_type, evidence_url, source_provider,
                extracted_claim, evidence_snippet, verification_result, confidence, rejection_reason)
             VALUES ($1, $2, $3, 'duplicate_candidate', $4, 'dedup_heuristic', $5, $6, 'inconclusive', $7, NULL)`,
            [
              tenantId,
              projectId,
              orgRow.id,
              possibleDuplicate.domain ?? null,
              `"${org.name}" is a close name match (${(similarity * 100).toFixed(0)}% similarity) to existing organization "${possibleDuplicate.name}" (id ${possibleDuplicate.id}), but shares no confirmed domain — flagged for human review, not auto-merged.`,
              JSON.stringify({ matchedSignal: "name_similarity", domainMatch: false, newOrgDomain: org.domain ?? null, existingOrgDomain: possibleDuplicate.domain ?? null }),
              similarity >= 0.92 ? "medium" : "low",
            ],
          );
        }
      } else {
        // Lost a race against a concurrent run inserting the same domain —
        // re-fetch the row that won instead of erroring.
        organizationsDuplicate += 1;
        const winner = await tenantDb.query(
          `SELECT * FROM discovered_organizations WHERE tenant_id = $1 AND project_id = $2 AND normalized_domain = $3`,
          [tenantId, projectId, normalizedDomain],
        );
        orgRow = winner.rows[0];
      }
    }

    const orgContacts: ConnectorDiscoveredContact[] = discovery.contacts[org.name] ?? [];
    for (const contact of orgContacts) {
      const contactDuplicate = await findDuplicateContact(tenantDb, orgRow.id as string, {
        email: contact.email,
        name: contact.name,
      });
      if (contactDuplicate) {
        contactsDuplicate += 1;
        continue;
      }

      const normalizedEmail = normalizeEmail(contact.email);
      const normalizedPhone = contact.phone ? normalizePhone(contact.phone) : null;
      let verificationStatus = "unverified";
      let emailVerification: Record<string, unknown> = {};
      if (contact.email) {
        const verification = await verifyEmail(contact.email);
        verificationStatus = verification.verificationStatus;
        emailVerification = verification as unknown as Record<string, unknown>;
      }

      const insertedContact = await tenantDb.query(
        `INSERT INTO discovered_contacts
           (tenant_id, project_id, organization_id, name, role_title, email, normalized_email, phone, contact_channel, verification_status, email_verification, source_url, source_confidence)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13)
         ON CONFLICT (organization_id, normalized_email) WHERE normalized_email IS NOT NULL DO NOTHING
         RETURNING id`,
        [
          tenantId,
          projectId,
          orgRow.id,
          contact.name ?? null,
          contact.roleTitle ?? null,
          contact.email ?? null,
          normalizedEmail,
          normalizedPhone ?? contact.phone ?? null,
          contact.contactChannel,
          verificationStatus,
          JSON.stringify(emailVerification),
          contact.sourceUrl ?? null,
          "verified",
        ],
      );
      if (insertedContact.rowCount && insertedContact.rowCount > 0) {
        contactsCreated += 1;
      } else {
        contactsDuplicate += 1;
      }
    }

    const decisionMakerLookup = await lookupAndCacheDecisionMakers(
      tenantDb,
      tenantId,
      projectId,
      orgRow.id as string,
      orgRow.name as string,
      (orgRow.domain as string | null) ?? null,
    );

    persistedOrganizations.push({ ...orgRow, decisionMakerLookup });
  }

  return {
    organizationsFound: discovery.organizations.length,
    organizationsCreated,
    organizationsDuplicate,
    contactsCreated,
    contactsDuplicate,
    organizations: persistedOrganizations,
  };
}
