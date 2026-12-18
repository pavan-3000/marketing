import { createHash } from "node:crypto";
import { Router, type Request } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { requireTenantMembership } from "../middleware/tenant.js";
import { Errors } from "../lib/httpError.js";
import { extractKeywords, type ExtractedKeyword } from "../lib/keywordExtraction.js";
import {
  COMPETITOR_CANDIDATE_PATHS,
  Crawl4AINotConfiguredError,
  Crawl4AIUnreachableError,
  fetchCompetitorPage,
} from "../lib/crawl4aiClient.js";
import { SsrfBlockedError } from "../lib/ssrfGuard.js";
import { detectCompetitorChanges, type SnapshotPage } from "../lib/competitorChangeDetection.js";
import { stripHtml, extractTitle } from "../lib/htmlText.js";
import { discoverCompetitorCandidates, type CompetitorDiscoveryResult } from "../lib/competitorDiscoveryProvider.js";
import { getAllCompetitorSearchProviderStatuses } from "../lib/searchProviderManager.js";
import { withTenantContext } from "../db/pool.js";
import { logger } from "../lib/logger.js";
import { computeKeywordOpportunities } from "../lib/keywordOpportunities.js";
import { runOptional } from "../lib/pgOptional.js";
import { extractPricingSignals, buildPricingSummaryLine } from "../lib/positioningInsights.js";
import {
  buildComparison,
  type CompetitorSnapshotInput,
  type OwnAnalysisInput,
  type ComparisonChangeRow,
} from "../lib/competitorComparison.js";
import { classifyCompetitor } from "../lib/competitorClassification.js";
import {
  resolveCompetitorIntelligencePreset,
  listCompetitorIntelligencePresets,
  type CompetitorIntelligencePresetId,
} from "../lib/competitorIntelligencePresets.js";
import { isRunStale } from "../lib/discoveryRunProgress.js";

/**
 * Mounted at /api/v1/tenants/:tenantId/projects/:projectId/competitors
 * (app.ts is off-limits this round — mount this router there alongside the
 * other project-scoped routers). Phase 2 item 1, "Competitor Intelligence
 * Agent": CRUD on `competitors`, plus crawling a competitor's site directly
 * (apps/api has no runtime dependency on apps/worker — see
 * ../lib/crawl4aiClient.ts's doc comment) and diffing against its prior
 * snapshot via ../lib/competitorChangeDetection.ts.
 */
export const competitorsRouter = Router({ mergeParams: true });
competitorsRouter.use(requireAuth, requireTenantMembership);

function paramId(req: Request, name: string): string {
  return z.string().uuid().parse((req.params as Record<string, string>)[name]);
}

async function assertProjectInTenant(req: Request, projectId: string) {
  const r = await req.tenantDb!.query("SELECT 1 FROM projects WHERE id = $1 AND tenant_id = $2", [
    projectId,
    req.tenantId,
  ]);
  if (r.rowCount === 0) throw Errors.notFound("Project not found");
}

async function loadCompetitorOr404(req: Request, projectId: string, competitorId: string) {
  const r = await req.tenantDb!.query(
    `SELECT * FROM competitors WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
    [competitorId, req.tenantId, projectId],
  );
  if (r.rowCount === 0) throw Errors.notFound("Competitor not found");
  return r.rows[0];
}

function normalizeDomainToOrigin(domain: string): string {
  if (/^https?:\/\//i.test(domain)) return domain.replace(/\/+$/, "");
  return `https://${domain.replace(/\/+$/, "")}`;
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

const createCompetitorSchema = z.object({
  name: z.string().trim().min(1).max(200),
  domain: z.string().trim().min(1).max(500),
  notes: z.string().trim().max(5000).optional(),
  isActive: z.boolean().optional(),
});

const updateCompetitorSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    domain: z.string().trim().min(1).max(500).optional(),
    notes: z.string().trim().max(5000).optional(),
    isActive: z.boolean().optional(),
    /** Spec section 4: "allow users to add, remove, confirm and exclude competitors" — an explicit user classification always wins over the deterministic inferred one (competitor_type_source). */
    competitorType: z.enum(["direct", "indirect", "alternative", "emerging"]).nullable().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, { message: "No fields to update" });

/**
 * GET /
 *
 * Alongside each competitor's own stored columns, this additionally joins
 * in two honest, real derived fields from competitor_snapshots so the
 * dashboard's KPI cards never have to guess: `last_crawled_at` (null if
 * never crawled) and `has_been_analyzed` (true only if a real snapshot
 * exists). Purely additive columns — no existing field is removed or
 * renamed, so WorkspaceOverviewPage's existing `is_active`-only read of
 * this same endpoint is unaffected.
 */
competitorsRouter.get("/", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);

    const result = await req.tenantDb!.query(
      `SELECT c.*, s.crawled_at AS last_crawled_at, (s.crawled_at IS NOT NULL) AS has_been_analyzed
       FROM competitors c
       LEFT JOIN LATERAL (
         SELECT crawled_at FROM competitor_snapshots
         WHERE competitor_id = c.id AND tenant_id = c.tenant_id
         ORDER BY crawled_at DESC LIMIT 1
       ) s ON true
       WHERE c.tenant_id = $1 AND c.project_id = $2
       ORDER BY c.created_at ASC`,
      [req.tenantId, projectId],
    );
    res.json({ competitors: result.rows });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /
 *
 * `competitors` has a real DB-level UNIQUE (project_id, domain) constraint
 * (migration 096) — this is this route's existing duplicate detection. It
 * was previously left untranslated (a raw Postgres unique_violation would
 * surface to the client as a bare 500 "Internal server error"); this now
 * translates it into the same honest, friendly 409 pattern already used by
 * sendingSetup.ts/landingPages.ts/tenants.ts for their own unique
 * constraints, rather than changing the constraint or response shape.
 */
competitorsRouter.post("/", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const body = createCompetitorSchema.parse(req.body);

    const result = await req.tenantDb!.query(
      `INSERT INTO competitors (tenant_id, project_id, name, domain, notes, is_active)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [req.tenantId, projectId, body.name, body.domain, body.notes ?? null, body.isActive ?? true],
    );

    res.status(201).json({ competitor: result.rows[0] });
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "23505") {
      next(Errors.conflict("A competitor with this domain is already tracked for this project."));
      return;
    }
    next(err);
  }
});

/** PATCH /:id */
competitorsRouter.patch("/:id", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const competitorId = paramId(req, "id");
    await assertProjectInTenant(req, projectId);
    await loadCompetitorOr404(req, projectId, competitorId);
    const body = updateCompetitorSchema.parse(req.body);

    const fields: string[] = [];
    const values: unknown[] = [competitorId];
    if (body.name !== undefined) {
      values.push(body.name);
      fields.push(`name = $${values.length}`);
    }
    if (body.domain !== undefined) {
      values.push(body.domain);
      fields.push(`domain = $${values.length}`);
    }
    if (body.notes !== undefined) {
      values.push(body.notes);
      fields.push(`notes = $${values.length}`);
    }
    if (body.isActive !== undefined) {
      values.push(body.isActive);
      fields.push(`is_active = $${values.length}`);
    }
    if (body.competitorType !== undefined) {
      values.push(body.competitorType);
      fields.push(`competitor_type = $${values.length}`);
      values.push(body.competitorType === null ? null : "user_set");
      fields.push(`competitor_type_source = $${values.length}`);
    }

    const result = await req.tenantDb!.query(
      `UPDATE competitors SET ${fields.join(", ")} WHERE id = $1 RETURNING *`,
      values,
    );

    res.json({ competitor: result.rows[0] });
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "23505") {
      next(Errors.conflict("A competitor with this domain is already tracked for this project."));
      return;
    }
    next(err);
  }
});

/** DELETE /:id */
competitorsRouter.delete("/:id", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const competitorId = paramId(req, "id");
    await assertProjectInTenant(req, projectId);
    await loadCompetitorOr404(req, projectId, competitorId);

    await req.tenantDb!.query(`DELETE FROM competitors WHERE id = $1`, [competitorId]);
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Business intelligence: auto-discovery + keyword opportunities (Phase 4b)
// ---------------------------------------------------------------------------

/**
 * GET /search-provider-status
 *
 * Real, current configured/available/quota-exhausted/not-configured status
 * for every competitor-discovery search provider (Tavily, SearXNG, Exa,
 * legacy SerpAPI) — spec point 12. Platform-level configuration (env vars),
 * not project-scoped, but mounted on this project-scoped router for the
 * dashboard's convenience (same request it already makes for /discover).
 * Never requires a project to exist — pure configuration/health read, no DB
 * access at all.
 */
competitorsRouter.get("/search-provider-status", async (_req, res, next) => {
  try {
    res.json({ providers: getAllCompetitorSearchProviderStatuses() });
  } catch (err) {
    next(err);
  }
});

/** GET /competitor-intelligence-presets — lets the dashboard show the real preset options (and their actual caps) before the user picks one, rather than hardcoding them client-side. */
competitorsRouter.get("/competitor-intelligence-presets", async (_req, res, next) => {
  try {
    res.json({ presets: listCompetitorIntelligencePresets(), defaultPreset: "balanced" });
  } catch (err) {
    next(err);
  }
});

/**
 * Runs the actual search + crawl + relevance-scoring pipeline AFTER the HTTP
 * response has already been sent (see POST /discover below) — never awaited
 * by a request. Uses withTenantContext (apps/api/src/db/pool.ts) for its own
 * fresh, short-lived transaction, since req.tenantDb's connection is
 * released back to the pool the moment the request that created it
 * finishes. Every outcome (success or failure) is written back to the same
 * competitor_discovery_runs row so GET /discover/runs/:id always reflects
 * real, current state — never left stuck on "running" by a silently
 * swallowed error.
 */
export async function runCompetitorDiscoveryInBackground(
  tenantId: string,
  projectId: string,
  runId: string,
  profile: Parameters<typeof discoverCompetitorCandidates>[0]["profile"],
  excludeDomains: string[],
  preset: CompetitorIntelligencePresetId,
): Promise<void> {
  try {
    await withTenantContext(tenantId, (client) =>
      client.query(
        `UPDATE competitor_discovery_runs SET status = 'running', started_at = now(), last_heartbeat_at = now() WHERE id = $1`,
        [runId],
      ),
    );
    const result: CompetitorDiscoveryResult = await discoverCompetitorCandidates({
      profile,
      excludeDomains,
      preset,
      // Real forward-progress signal (bumped after each search query
      // actually completes, never a timer) — see migration 763's own doc
      // comment on why this run previously had no liveness signal at all.
      onQueryComplete: async () => {
        await withTenantContext(tenantId, (client) =>
          client.query(`UPDATE competitor_discovery_runs SET last_heartbeat_at = now() WHERE id = $1`, [runId]),
        ).catch((err) => {
          logger.warn({ err, tenantId, projectId, runId }, "competitor discovery heartbeat update failed (non-fatal)");
        });
      },
    });
    await withTenantContext(tenantId, (client) =>
      client.query(
        `UPDATE competitor_discovery_runs SET status = 'completed', result = $2::jsonb, completed_at = now() WHERE id = $1`,
        [runId, JSON.stringify(result)],
      ),
    );
  } catch (err) {
    logger.warn({ err, tenantId, projectId, runId }, "competitor discovery background run failed");
    const errorMessage = err instanceof Error && err.message.trim().length > 0 ? err.message : "Competitor discovery failed.";
    await withTenantContext(tenantId, (client) =>
      client.query(
        `UPDATE competitor_discovery_runs SET status = 'failed', error_message = $2, completed_at = now() WHERE id = $1`,
        [runId, errorMessage],
      ),
    ).catch((updateErr) => {
      logger.error({ err: updateErr, tenantId, projectId, runId }, "failed to record competitor discovery run failure");
    });
  }
}

/**
 * POST /discover
 *
 * Competitor auto-discovery. Uses this project's own latest growth_analyses
 * row (populated by POST .../growth-analyses/analyze — routes/growthAnalyzer.ts)
 * as the source of real search terms (products_services, falling back to
 * extracted_keywords), and this project's already-tracked competitor
 * domains as an exclude list, then runs ../lib/competitorDiscoveryProvider.ts
 * (its pluggable ../lib/searchProviderManager.ts: Tavily primary, SearXNG/
 * Exa optional, legacy SerpAPI fallback — no single hard provider
 * dependency). Never auto-adds a competitor — returns candidates for a
 * human to review and add via POST / above. Honestly reports
 * `configured: false` (never a fabricated candidate list) when no search
 * provider at all is configured.
 *
 * Runs as a BACKGROUND JOB (competitor_discovery_runs): up to
 * MAX_CANDIDATES_TO_CRAWL real crawls can take well over a minute, which a
 * reverse proxy — or, on this project's production host, Cloudflare's own
 * edge (~100s, not configurable below Enterprise) — can time out on
 * regardless of nginx's own proxy_read_timeout. This endpoint now returns
 * 202 immediately with a `runId`; GET /discover/runs/:runId polls for the
 * real result. If this project already has a pending/running discovery run,
 * that SAME run is returned instead of starting a duplicate (idempotent
 * double-click protection, same spirit as discovery-automation/trigger's
 * per-week idempotency key).
 */
const discoverBodySchema = z.object({
  /** Which performance preset to run this discovery at — see
   * competitorIntelligencePresets.ts. Defaults to 'balanced' when omitted,
   * exactly as every existing caller that never sent this field expects. */
  preset: z.enum(["incremental", "quick", "balanced", "deep"]).optional(),
});

/** A 'running' row with no forward progress in this long, or a 'pending'
 * row that never even got picked up, is treated as dead rather than
 * blocking every future "Discover competitors" click forever — see
 * migration 763's doc comment for the exact bug this closes. */
const PENDING_STALE_AFTER_MS = 60 * 1000;

competitorsRouter.post("/discover", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const body = discoverBodySchema.parse(req.body ?? {});
    const preset = resolveCompetitorIntelligencePreset(body.preset);

    const latestAnalysisResult = await req.tenantDb!.query(
      `SELECT domain, products_services, extracted_keywords, value_propositions, target_audience_signals, recommended_icp
       FROM growth_analyses
       WHERE tenant_id = $1 AND project_id = $2 AND status <> 'failed'
       ORDER BY created_at DESC LIMIT 1`,
      [req.tenantId, projectId],
    );
    const latestAnalysis = latestAnalysisResult.rows[0] ?? null;

    if (!latestAnalysis) {
      res.json({
        configured: true,
        message:
          "No growth analysis has been run for this project yet — run POST .../growth-analyses/analyze first so " +
          "there is real, crawled data about this project's own site to search from.",
        queriesRun: [],
        verifiedRelevant: [],
        unverified: [],
        rejected: [],
        candidates: [],
      });
      return;
    }

    const inFlight = await req.tenantDb!.query<{
      id: string;
      status: string;
      preset: string;
      created_at: string;
      last_heartbeat_at: string | null;
    }>(
      `SELECT id, status, preset, created_at, last_heartbeat_at FROM competitor_discovery_runs
       WHERE tenant_id = $1 AND project_id = $2 AND status IN ('pending', 'running')
       ORDER BY created_at DESC LIMIT 1`,
      [req.tenantId, projectId],
    );
    if (inFlight.rowCount! > 0) {
      const row = inFlight.rows[0];
      const stale =
        row.status === "running"
          ? isRunStale(row.status, row.last_heartbeat_at)
          : Date.now() - new Date(row.created_at).getTime() > PENDING_STALE_AFTER_MS;
      if (!stale) {
        res.status(200).json({ runId: row.id, status: row.status, preset: row.preset, alreadyRunning: true });
        return;
      }
      // Dead run (no real progress for the staleness window) — mark it
      // failed so it stops being reported as "alreadyRunning", then fall
      // through to start a genuinely new run below instead of handing the
      // user back the same stuck run forever.
      await req.tenantDb!.query(
        `UPDATE competitor_discovery_runs SET status = 'failed', error_message = $2, completed_at = now()
         WHERE id = $1 AND status IN ('pending', 'running')`,
        [row.id, "No progress detected for this run (the server may have restarted mid-run) — treated as dead."],
      );
    }

    // Exclude domains already surfaced by ANY past discovery run for this
    // project (verified-relevant, unverified, or rejected), not just
    // already-tracked competitors — this is what makes "Search Again"
    // actually incremental rather than re-finding the exact same
    // candidates every click. Bounded to the most recent 25 runs so this
    // never grows unbounded for a project with a long discovery history.
    const [existingDomainsResult, pastRunsResult, profileResult, icpResult] = await Promise.all([
      req.tenantDb!.query(`SELECT domain FROM competitors WHERE tenant_id = $1 AND project_id = $2`, [
        req.tenantId,
        projectId,
      ]),
      req.tenantDb!.query<{ result: CompetitorDiscoveryResult | null }>(
        `SELECT result FROM competitor_discovery_runs
         WHERE tenant_id = $1 AND project_id = $2 AND status = 'completed' AND result IS NOT NULL
         ORDER BY created_at DESC LIMIT 25`,
        [req.tenantId, projectId],
      ),
      req.tenantDb!.query(`SELECT company_name, industry FROM project_profiles WHERE tenant_id = $1 AND project_id = $2`, [
        req.tenantId,
        projectId,
      ]),
      req.tenantDb!.query(
        `SELECT segment, firmographics FROM icp_profiles WHERE tenant_id = $1 AND project_id = $2 ORDER BY is_primary DESC, created_at ASC`,
        [req.tenantId, projectId],
      ),
    ]);
    const previouslyDiscoveredDomains = pastRunsResult.rows.flatMap((r) => (r.result?.candidates ?? []).map((c) => c.domain));
    const excludeDomains: string[] = [
      ...existingDomainsResult.rows.map((r: { domain: string }) => r.domain),
      ...previouslyDiscoveredDomains,
    ];
    const projectProfile = profileResult.rows[0] ?? null;

    const productsServices: string[] = latestAnalysis.products_services ?? [];
    const extractedKeywords: ExtractedKeyword[] = latestAnalysis.extracted_keywords ?? [];
    // Prefer real multi-word phrases (D11: keywordExtraction.ts's own bigram/
    // trigram detection) over single generic words for query-building.
    const businessTerms =
      productsServices.length > 0 ? productsServices : extractedKeywords.map((k) => k.keyword);

    const recommendedIcp: { industries?: string[]; geographies?: string[]; segments?: string[] } =
      latestAnalysis.recommended_icp ?? {};
    const icpGeographies = new Set<string>();
    const icpSegments = new Set<string>();
    for (const row of icpResult.rows as Array<{ segment: string | null; firmographics: Record<string, unknown> }>) {
      if (row.segment) icpSegments.add(row.segment);
      const firmographics = row.firmographics ?? {};
      for (const g of (firmographics.geographies as string[] | undefined) ?? []) icpGeographies.add(g);
      for (const s of (firmographics.segments as string[] | undefined) ?? []) icpSegments.add(s);
    }
    // recommended_icp's placeholder "Global (no specific geography detected)"
    // is an honest "nothing found" marker, not a real geography — never used
    // to fill a query template.
    const fallbackGeographies = (recommendedIcp.geographies ?? []).filter(
      (g) => !/no specific geography detected/i.test(g),
    );

    const profile = {
      domain: latestAnalysis.domain,
      companyName: projectProfile?.company_name ?? null,
      industry: projectProfile?.industry ?? recommendedIcp.industries?.[0] ?? null,
      productsServices: businessTerms,
      valuePropositions: latestAnalysis.value_propositions ?? [],
      targetAudienceSignals: latestAnalysis.target_audience_signals ?? [],
      geographies: icpGeographies.size > 0 ? Array.from(icpGeographies) : fallbackGeographies,
      segments: icpSegments.size > 0 ? Array.from(icpSegments) : recommendedIcp.segments ?? [],
    };

    const runResult = await req.tenantDb!.query<{ id: string }>(
      `INSERT INTO competitor_discovery_runs (tenant_id, project_id, status, requested_by, preset)
       VALUES ($1, $2, 'pending', $3, $4) RETURNING id`,
      [req.tenantId, projectId, req.userId ?? null, preset.id],
    );
    const runId = runResult.rows[0].id;

    res.status(202).json({ runId, status: "pending", alreadyRunning: false, preset: preset.id });

    // Deliberately not awaited — see runCompetitorDiscoveryInBackground's own
    // doc comment. The response above has already been sent.
    void runCompetitorDiscoveryInBackground(req.tenantId as string, projectId, runId, profile, excludeDomains, preset.id);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /discover/runs/:runId
 *
 * Polls a background competitor-discovery run started by POST /discover.
 * `result` is populated only once `status === "completed"`, with EXACTLY the
 * same shape POST /discover used to return synchronously
 * (CompetitorDiscoveryResult) — existing frontend rendering code for that
 * shape is unaffected, it just now polls for it instead of awaiting one long
 * request.
 */
competitorsRouter.get("/discover/runs/:runId", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const runId = paramId(req, "runId");
    await assertProjectInTenant(req, projectId);

    const result = await req.tenantDb!.query(
      `SELECT id, status, preset, result, error_message, created_at, started_at, completed_at
       FROM competitor_discovery_runs WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
      [runId, req.tenantId, projectId],
    );
    if (result.rowCount === 0) throw Errors.notFound("Discovery run not found");
    const row = result.rows[0];

    res.json({
      runId: row.id,
      status: row.status,
      preset: row.preset,
      result: row.result ?? null,
      errorMessage: row.error_message ?? null,
      createdAt: row.created_at,
      startedAt: row.started_at,
      completedAt: row.completed_at,
    });
  } catch (err) {
    next(err);
  }
});

/** Stable dedupe_key namespace for a per-keyword growth_opportunities row — distinct from growthOpportunityGenerator.ts's fromContentGaps() per-competitor `keyword_gap:{competitorName}` key, so the two never collide. */
function keywordOpportunityDedupeKey(keyword: string): string {
  return `keyword_gap:keyword:${keyword}`;
}

async function loadLiveKeywordOpportunities(req: Request, projectId: string, limit: number) {
  const latestAnalysisResult = await req.tenantDb!.query(
    `SELECT extracted_keywords FROM growth_analyses
     WHERE tenant_id = $1 AND project_id = $2 AND status <> 'failed'
     ORDER BY created_at DESC LIMIT 1`,
    [req.tenantId, projectId],
  );
  const ownKeywords: ExtractedKeyword[] = latestAnalysisResult.rows[0]?.extracted_keywords ?? [];

  // Only ACTIVE (tracked) competitors contribute — an untracked/removed
  // competitor's old snapshot must never keep feeding keyword opportunities.
  const competitorKeywordsResult = await req.tenantDb!.query(
    `SELECT c.name AS competitor_name, s.extracted_keywords, s.keyword_sources
     FROM competitors c
     JOIN LATERAL (
       SELECT extracted_keywords, keyword_sources FROM competitor_snapshots
       WHERE competitor_id = c.id AND tenant_id = c.tenant_id
       ORDER BY crawled_at DESC LIMIT 1
     ) s ON true
     WHERE c.tenant_id = $1 AND c.project_id = $2 AND c.is_active = true`,
    [req.tenantId, projectId],
  );
  const competitorKeywordSets = competitorKeywordsResult.rows.map(
    (row: {
      competitor_name: string;
      extracted_keywords: ExtractedKeyword[];
      keyword_sources: Record<string, string[]> | null;
    }) => ({
      competitorName: row.competitor_name,
      keywords: row.extracted_keywords,
      keywordSources: row.keyword_sources,
    }),
  );

  return {
    ownKeywords,
    hasCompetitorData: competitorKeywordSets.length > 0,
    opportunities: computeKeywordOpportunities(ownKeywords, competitorKeywordSets, limit),
  };
}

/**
 * GET /keyword-opportunities
 *
 * Real keywords that appear in at least one ACTIVE (tracked) competitor's
 * latest crawled content but not in this project's own latest crawled
 * content (growth_analyses.extracted_keywords), ranked by real observed
 * signal (how many competitors use the term, and their combined
 * term-frequency) — never an invented "search volume". See
 * ../lib/keywordOpportunities.ts.
 *
 * Each opportunity is overlaid with:
 * - `sourcePages`: real crawled page URLs the term was found on (see
 *   packages/db/migrations/759_add_keyword_sources_to_competitor_snapshots.sql).
 * - `status`: 'pending' | 'accepted' | 'dismissed' — from any
 *   growth_opportunities row already upserted via
 *   PATCH /keyword-opportunities/:keyword below (dedupe_key =
 *   keywordOpportunityDedupeKey(keyword)), so track/dismiss survives
 *   recompute/recrawl. 'dismissed' opportunities are excluded from the list
 *   entirely — a persisted human decision, not a bug to keep re-surfacing.
 * - `alreadyTrackedAsKeyword`: whether this project already has a
 *   keyword_rankings row for this exact term (routes/seo.ts's existing
 *   keyword-tracking feature), so the UI can grey out "Add to tracking".
 */
competitorsRouter.get("/keyword-opportunities", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);

    const { ownKeywords, hasCompetitorData, opportunities: computed } = await loadLiveKeywordOpportunities(
      req,
      projectId,
      25,
    );

    // runOptional callers on the same shared client must run sequentially,
    // not via Promise.all (see ../lib/pgOptional.ts's own doc comment).
    const statusResult = await runOptional<{ dedupe_key: string; status: string }>(
      req.tenantDb!,
      `SELECT dedupe_key, status FROM growth_opportunities WHERE tenant_id = $1 AND project_id = $2 AND dedupe_key LIKE 'keyword_gap:keyword:%'`,
      [req.tenantId, projectId],
      "growth_opportunities",
    );
    const trackedResult = await runOptional<{ keyword: string }>(
      req.tenantDb!,
      `SELECT DISTINCT keyword FROM keyword_rankings WHERE tenant_id = $1 AND project_id = $2`,
      [req.tenantId, projectId],
      "keyword_rankings",
    );
    const statusByKey = new Map(
      (statusResult.degraded ? [] : statusResult.rows).map((r) => [r.dedupe_key, r.status]),
    );
    const trackedKeywords = new Set(
      (trackedResult.degraded ? [] : trackedResult.rows).map((r) => r.keyword.toLowerCase()),
    );

    const opportunities = computed
      .map((o) => ({
        ...o,
        status: statusByKey.get(keywordOpportunityDedupeKey(o.keyword)) ?? "pending",
        alreadyTrackedAsKeyword: trackedKeywords.has(o.keyword.toLowerCase()),
      }))
      .filter((o) => o.status !== "dismissed");

    res.json({
      hasOwnSiteData: ownKeywords.length > 0,
      hasCompetitorData,
      opportunities,
    });
  } catch (err) {
    next(err);
  }
});

const keywordOpportunityStatusSchema = z.object({
  status: z.enum(["pending", "accepted", "dismissed"]),
});

/**
 * PATCH /keyword-opportunities/:keyword
 *
 * Track ("accepted") or dismiss a single keyword opportunity. Reuses the
 * existing growth_opportunities table (routes/growthOpportunities.ts)
 * rather than a new one — a 'keyword_gap' category row, keyed by
 * keywordOpportunityDedupeKey(keyword) so re-crawling/recomputing never
 * creates a duplicate, and its existing status/audit machinery is reused
 * as-is. The keyword must be a CURRENT live opportunity (recomputed the
 * same way GET /keyword-opportunities does) — this both validates the
 * keyword is real (never an arbitrary string) and gives the upsert fresh,
 * honest evidence.
 */
competitorsRouter.patch("/keyword-opportunities/:keyword", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const keyword = decodeURIComponent(req.params.keyword);
    const body = keywordOpportunityStatusSchema.parse(req.body);

    const { opportunities: computed } = await loadLiveKeywordOpportunities(req, projectId, 1000);
    const match = computed.find((o) => o.keyword === keyword);
    if (!match) {
      throw Errors.notFound("This keyword is not a current keyword opportunity for this project.");
    }

    const competitorNames = match.competitors.map((c) => c.competitorName).join(", ");
    const dedupeKey = keywordOpportunityDedupeKey(keyword);
    const impact: "low" | "medium" | "high" =
      match.competitorCount >= 3 ? "high" : match.competitorCount >= 2 ? "medium" : "low";
    const result = await req.tenantDb!.query(
      `INSERT INTO growth_opportunities
         (tenant_id, project_id, dedupe_key, title, description, category, evidence, source_references,
          confidence, estimated_impact, effort, priority, recommended_action, status, status_updated_at, status_updated_by)
       VALUES ($1, $2, $3, $4, $5, 'keyword_gap', $6, $7::jsonb, NULL, $8, 'low', $8, $9, $10, now(), $11)
       ON CONFLICT (project_id, dedupe_key)
       DO UPDATE SET title = EXCLUDED.title, description = EXCLUDED.description, evidence = EXCLUDED.evidence,
                     source_references = EXCLUDED.source_references, estimated_impact = EXCLUDED.estimated_impact,
                     priority = EXCLUDED.priority, status = EXCLUDED.status,
                     status_updated_at = now(), status_updated_by = EXCLUDED.status_updated_by, updated_at = now()
       RETURNING *`,
      [
        req.tenantId,
        projectId,
        dedupeKey,
        `Keyword opportunity: ${keyword}`,
        `Used by ${match.competitorCount} tracked competitor(s) (${competitorNames}) but not found on this project's own crawled site.`,
        `Combined term frequency ${match.combinedFrequency} across tracked competitors' latest crawls.`,
        JSON.stringify(match.competitors.map((c) => ({ type: "competitor", label: c.competitorName }))),
        impact,
        `Consider adding content targeting "${keyword}" and/or tracking it in SEO keyword rankings.`,
        body.status,
        req.userId,
      ],
    );
    // Column count check: $1 tenantId, $2 projectId, $3 dedupeKey, $4 title,
    // $5 description, $6 evidence, $7 sourceReferences, $8 impact (reused
    // for both estimated_impact and priority — see priorityFrom() in
    // growthOpportunityGenerator.ts: with effort always 'low' here,
    // priority always equals impact exactly), $9 recommendedAction,
    // $10 status, $11 status_updated_by.

    res.json({ opportunity: { ...match, status: body.status }, growthOpportunity: result.rows[0] });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /comparison
 *
 * Multi-way "my website vs. my tracked competitors" comparison (spec gap:
 * GET /:id/report above only ever reports on ONE competitor at a time).
 * `competitorIds` (comma-separated, or repeated query params) selects which
 * tracked competitors to include; omitted/empty defaults to every active
 * tracked competitor for this project. Every dimension reuses an existing,
 * already-computed source (this project's latest growth_analyses row, each
 * competitor's latest competitor_snapshots row, and its last-30-days
 * competitor_changes rows) — see ../lib/competitorComparison.ts for the full
 * honesty contract (which dimensions are genuinely "not available" today,
 * and why).
 */
competitorsRouter.get("/comparison", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);

    const rawIds = req.query.competitorIds;
    let requestedIds: string[] | null = null;
    if (typeof rawIds === "string" && rawIds.trim().length > 0) {
      requestedIds = rawIds
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (Array.isArray(rawIds) && rawIds.length > 0) {
      requestedIds = rawIds.map((v) => String(v));
    }
    if (requestedIds) {
      const parsed = z.array(z.string().uuid()).safeParse(requestedIds);
      if (!parsed.success) {
        throw Errors.badRequest("competitorIds must be a list of valid competitor UUIDs.");
      }
      requestedIds = parsed.data;
    }

    const latestAnalysisResult = await req.tenantDb!.query(
      `SELECT domain, extracted_keywords, products_services, value_propositions, created_at
       FROM growth_analyses WHERE tenant_id = $1 AND project_id = $2 AND status <> 'failed'
       ORDER BY created_at DESC LIMIT 1`,
      [req.tenantId, projectId],
    );
    const latestAnalysisRow = latestAnalysisResult.rows[0] ?? null;
    const ownAnalysis: OwnAnalysisInput | null = latestAnalysisRow
      ? {
          domain: latestAnalysisRow.domain,
          extractedKeywords: latestAnalysisRow.extracted_keywords ?? [],
          productsServices: latestAnalysisRow.products_services ?? [],
          valuePropositions: latestAnalysisRow.value_propositions ?? [],
          createdAt: latestAnalysisRow.created_at,
        }
      : null;

    const competitorsResult =
      requestedIds && requestedIds.length > 0
        ? await req.tenantDb!.query(
            `SELECT c.id, c.name, c.domain, s.crawled_at, s.pages, s.extracted_keywords
             FROM competitors c
             LEFT JOIN LATERAL (
               SELECT crawled_at, pages, extracted_keywords FROM competitor_snapshots
               WHERE competitor_id = c.id AND tenant_id = c.tenant_id
               ORDER BY crawled_at DESC LIMIT 1
             ) s ON true
             WHERE c.tenant_id = $1 AND c.project_id = $2 AND c.id = ANY($3::uuid[])
             ORDER BY c.created_at ASC`,
            [req.tenantId, projectId, requestedIds],
          )
        : await req.tenantDb!.query(
            `SELECT c.id, c.name, c.domain, s.crawled_at, s.pages, s.extracted_keywords
             FROM competitors c
             LEFT JOIN LATERAL (
               SELECT crawled_at, pages, extracted_keywords FROM competitor_snapshots
               WHERE competitor_id = c.id AND tenant_id = c.tenant_id
               ORDER BY crawled_at DESC LIMIT 1
             ) s ON true
             WHERE c.tenant_id = $1 AND c.project_id = $2 AND c.is_active = true
             ORDER BY c.created_at ASC`,
            [req.tenantId, projectId],
          );

    interface ComparisonCompetitorRow {
      id: string;
      name: string;
      domain: string;
      crawled_at: string | null;
      pages: SnapshotPage[] | null;
      extracted_keywords: ExtractedKeyword[] | null;
    }
    interface ComparisonChangeDbRow {
      id: string;
      change_type: string;
      page_url: string;
      diff_summary: string;
      detected_at: string;
    }

    const competitorInputs: CompetitorSnapshotInput[] = [];
    for (const row of competitorsResult.rows as ComparisonCompetitorRow[]) {
      const recentChangesResult = await req.tenantDb!.query(
        `SELECT id, change_type, page_url, diff_summary, detected_at FROM competitor_changes
         WHERE competitor_id = $1 AND tenant_id = $2 AND detected_at >= now() - interval '30 days'
         ORDER BY detected_at DESC`,
        [row.id, req.tenantId],
      );
      const recentChanges: ComparisonChangeRow[] = (recentChangesResult.rows as ComparisonChangeDbRow[]).map((r) => ({
        id: r.id,
        changeType: r.change_type,
        pageUrl: r.page_url,
        diffSummary: r.diff_summary,
        detectedAt: r.detected_at,
      }));
      competitorInputs.push({
        competitorId: row.id,
        name: row.name,
        domain: row.domain,
        crawledAt: row.crawled_at,
        pages: row.pages ?? null,
        extractedKeywords: row.extracted_keywords ?? null,
        recentChanges,
      });
    }

    const comparison = buildComparison(ownAnalysis, competitorInputs);
    res.json(comparison);
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Crawl + diff
// ---------------------------------------------------------------------------

/**
 * POST /:id/crawl
 *
 * Crawls a conservative, fixed, small set of paths
 * (COMPETITOR_CANDIDATE_PATHS: /, /about, /pricing, /blog) on the
 * competitor's own domain directly over HTTP against a running Crawl4AI
 * service, stores a new competitor_snapshots row (one sha256 contentHash
 * per page, via node:crypto — never raw HTML), then diffs it against the
 * competitor's most recent prior snapshot (if any) via
 * ../lib/competitorChangeDetection.ts and persists any detected
 * competitor_changes rows. Fails loudly (502) rather than fabricating a
 * crawl result when Crawl4AI is unreachable or unconfigured.
 */
const crawlBodySchema = z.object({
  preset: z.enum(["quick", "balanced", "deep"]).optional(),
});

competitorsRouter.post("/:id/crawl", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const competitorId = paramId(req, "id");
    await assertProjectInTenant(req, projectId);
    const competitor = await loadCompetitorOr404(req, projectId, competitorId);
    const body = crawlBodySchema.parse(req.body ?? {});
    const preset = resolveCompetitorIntelligencePreset(body.preset);
    const candidatePaths = COMPETITOR_CANDIDATE_PATHS.slice(0, preset.pagesPerCompetitor);

    const origin = normalizeDomainToOrigin(competitor.domain);
    const pages: SnapshotPage[] = [];

    try {
      // Bounded concurrency (preset.crawlConcurrency) instead of one path at
      // a time — the same "reduce waiting time" treatment as competitor
      // discovery's own candidate crawl, applied here too. Order among the
      // fetched pages doesn't matter (pages is just appended to as each
      // settles), and a 404/empty page is skipped, never padded/fabricated.
      const fetchedPages = await Promise.all(
        candidatePaths.map(async (path) => {
          const url = new URL(path, origin).toString();
          const fetched = await fetchCompetitorPage(url);
          if (fetched.statusCode >= 400 || !fetched.html) return null;
          const extractedText = stripHtml(fetched.html);
          const title = fetched.title ?? extractTitle(fetched.html);
          return {
            url,
            pageType: path === "/" ? "home" : path.replace(/^\//, ""),
            title,
            extractedText,
            contentHash: createHash("sha256").update(extractedText).digest("hex"),
          } satisfies SnapshotPage;
        }),
      );
      for (const page of fetchedPages) {
        if (page) pages.push(page);
      }
    } catch (err) {
      if (err instanceof Crawl4AINotConfiguredError) {
        throw Errors.badGateway(err.message);
      }
      if (err instanceof Crawl4AIUnreachableError) {
        throw Errors.badGateway(err.message);
      }
      if (err instanceof SsrfBlockedError) {
        throw Errors.badRequest(err.message);
      }
      throw err;
    }

    const combinedText = pages.map((p) => p.extractedText).join(" ");
    const extractedKeywords: ExtractedKeyword[] = extractKeywords(combinedText, 30);

    // Keyword Opportunities unification (packages/db/migrations/759_...):
    // record which of THIS crawl's own pages actually contain each combined
    // keyword, by re-running the same deterministic extractor over each
    // page's own text individually. A keyword only ever gets a source page
    // when that page's own per-page extraction found it — never inferred or
    // fabricated from the combined text alone.
    const keywordSources: Record<string, string[]> = {};
    if (pages.length > 0) {
      const perPageKeywordSets = pages.map((p) => ({
        url: p.url,
        keywords: new Set(extractKeywords(p.extractedText, 100).map((k) => k.keyword)),
      }));
      for (const { keyword } of extractedKeywords) {
        const sources = perPageKeywordSets.filter((p) => p.keywords.has(keyword)).map((p) => p.url);
        if (sources.length > 0) keywordSources[keyword] = sources;
      }
    }

    const previousSnapshotResult = await req.tenantDb!.query(
      `SELECT * FROM competitor_snapshots WHERE competitor_id = $1 AND tenant_id = $2
       ORDER BY crawled_at DESC LIMIT 1`,
      [competitorId, req.tenantId],
    );
    const previousSnapshot = previousSnapshotResult.rows[0] ?? null;
    const previousPages: SnapshotPage[] | null = previousSnapshot ? previousSnapshot.pages : null;

    const snapshotResult = await req.tenantDb!.query(
      `INSERT INTO competitor_snapshots (tenant_id, competitor_id, pages, extracted_keywords, raw_metadata, keyword_sources)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6::jsonb)
       RETURNING *`,
      [
        req.tenantId,
        competitorId,
        JSON.stringify(pages),
        JSON.stringify(extractedKeywords),
        JSON.stringify({ preset: preset.id, candidatePaths, pagesFetched: pages.length }),
        JSON.stringify(keywordSources),
      ],
    );
    const snapshot = snapshotResult.rows[0];

    const detected = detectCompetitorChanges(previousPages, pages);
    const changesDetected: unknown[] = [];
    for (const change of detected) {
      const inserted = await req.tenantDb!.query(
        `INSERT INTO competitor_changes
           (tenant_id, competitor_id, change_type, page_url, before_snapshot_id, after_snapshot_id, diff_summary)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [
          req.tenantId,
          competitorId,
          change.changeType,
          change.pageUrl,
          previousSnapshot?.id ?? null,
          snapshot.id,
          change.diffSummary,
        ],
      );
      changesDetected.push(inserted.rows[0]);
    }

    // Deterministic classification (spec section 4) — only ever runs when
    // this competitor has no classification yet (never overwrites a user's
    // explicit choice, including an explicit "null" clear). Uses this
    // project's own latest real extracted_keywords — never a new crawl.
    let classifiedType: string | null = null;
    if (!competitor.competitor_type) {
      const ownKeywordsResult = await req.tenantDb!.query<{ extracted_keywords: ExtractedKeyword[] }>(
        `SELECT extracted_keywords FROM growth_analyses WHERE tenant_id = $1 AND project_id = $2 AND status != 'failed' ORDER BY created_at DESC LIMIT 1`,
        [req.tenantId, projectId],
      );
      const ownKeywords = (ownKeywordsResult.rows[0]?.extracted_keywords ?? []).map((k) => k.keyword);
      const firstCrawledDaysAgo = previousSnapshot
        ? null
        : 0; // this IS the first-ever snapshot for this competitor.
      classifiedType = classifyCompetitor({
        ownKeywords,
        competitorKeywords: extractedKeywords.map((k) => k.keyword),
        firstCrawledDaysAgo,
      });
      if (classifiedType) {
        await req.tenantDb!.query(
          `UPDATE competitors SET competitor_type = $1, competitor_type_source = 'inferred' WHERE id = $2`,
          [classifiedType, competitorId],
        );
      }
    }

    res.status(201).json({ snapshot, changesDetected, competitorType: classifiedType ?? competitor.competitor_type ?? null });
  } catch (err) {
    next(err);
  }
});

/** GET /:id/snapshots */
competitorsRouter.get("/:id/snapshots", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const competitorId = paramId(req, "id");
    await assertProjectInTenant(req, projectId);
    await loadCompetitorOr404(req, projectId, competitorId);

    const result = await req.tenantDb!.query(
      `SELECT * FROM competitor_snapshots WHERE competitor_id = $1 AND tenant_id = $2 ORDER BY crawled_at DESC`,
      [competitorId, req.tenantId],
    );
    res.json({ snapshots: result.rows });
  } catch (err) {
    next(err);
  }
});

/** GET /:id/changes */
competitorsRouter.get("/:id/changes", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const competitorId = paramId(req, "id");
    await assertProjectInTenant(req, projectId);
    await loadCompetitorOr404(req, projectId, competitorId);

    const result = await req.tenantDb!.query(
      `SELECT * FROM competitor_changes WHERE competitor_id = $1 AND tenant_id = $2 ORDER BY detected_at DESC`,
      [competitorId, req.tenantId],
    );
    res.json({ changes: result.rows });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /:id/report
 *
 * A real, generated-from-real-data report — never an LLM-written
 * narrative. `positioningSummary` is short, templated text built directly
 * from the competitor's latest snapshot's top keywords and the count of
 * changes detected in the last 30 days. `pricingSignals` (Phase 4b) are
 * real, verbatim pricing/plan/tier sentences extracted from the
 * competitor's latest crawled pages — see ../lib/positioningInsights.ts.
 */
competitorsRouter.get("/:id/report", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const competitorId = paramId(req, "id");
    await assertProjectInTenant(req, projectId);
    const competitor = await loadCompetitorOr404(req, projectId, competitorId);

    const latestSnapshotResult = await req.tenantDb!.query(
      `SELECT * FROM competitor_snapshots WHERE competitor_id = $1 AND tenant_id = $2
       ORDER BY crawled_at DESC LIMIT 1`,
      [competitorId, req.tenantId],
    );
    const latestSnapshot = latestSnapshotResult.rows[0] ?? null;

    const recentChangesResult = await req.tenantDb!.query(
      `SELECT * FROM competitor_changes
       WHERE competitor_id = $1 AND tenant_id = $2 AND detected_at >= now() - interval '30 days'
       ORDER BY detected_at DESC`,
      [competitorId, req.tenantId],
    );
    const recentChanges = recentChangesResult.rows;

    const topKeywords: ExtractedKeyword[] = latestSnapshot ? latestSnapshot.extracted_keywords : [];
    const pages: SnapshotPage[] = latestSnapshot ? latestSnapshot.pages ?? [] : [];
    const pricingSignals = extractPricingSignals(pages);

    let positioningSummary: string;
    if (!latestSnapshot) {
      positioningSummary = `No crawl has been run yet for ${competitor.domain} — run "Crawl now" to generate a report.`;
    } else {
      const topFive = topKeywords
        .slice(0, 5)
        .map((k) => k.keyword)
        .join(", ");
      const topFiveText = topFive.length > 0 ? topFive : "no recurring terms found yet";
      positioningSummary =
        `Top recurring terms on ${competitor.domain}: ${topFiveText}. ` +
        `${recentChanges.length} change(s) detected in the last 30 days. ` +
        buildPricingSummaryLine(pricingSignals);
    }

    res.json({
      competitor,
      latestSnapshot,
      recentChanges,
      topKeywords,
      positioningSummary,
      pricingSignals,
    });
  } catch (err) {
    next(err);
  }
});
