import { Router, type Request } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { requireTenantMembership } from "../middleware/tenant.js";
import { ADMIN_ROLES } from "../middleware/rbac.js";
import { Errors } from "../lib/httpError.js";
import { enforceQuota } from "../lib/quota.js";
import { verifyEmail } from "../lib/emailVerification.js";
import { normalizePhone } from "../lib/phoneVerification.js";
import { findDuplicateOrganization, findDuplicateContact, normalizeDomain, normalizeOrgName, normalizeEmail } from "../lib/dedup.js";
import { UnsupportedIndustryError } from "@devlaunch/agent-sdk";
import { organizationsToCsv, contactsToCsv } from "../lib/prospectExport.js";
import {
  SUPPORTED_CONNECTOR_TYPES as DISCOVERY_RUN_SUPPORTED_CONNECTOR_TYPES,
  LICENSED_API_PROVIDERS,
  persistDiscoveryResult,
  runDiscoveryWaterfall,
  buildDiscoveryWaterfallProviders,
  DiscoverySourceUnavailableError,
  lookupAndCacheDecisionMakers as sharedLookupAndCacheDecisionMakers,
  type DiscoverySourceRow,
} from "../lib/discoveryRun.js";
import {
  resolveDecisionMakerJobTitles,
  DECISION_MAKER_TITLE_GROUPS,
  type ApolloDecisionMakerFilters,
} from "../lib/apolloDecisionMakerProvider.js";
import { resolveApolloApiKey } from "../lib/providerCredentials.js";
import { env } from "../config/env.js";
import {
  resolveIcpDirectoryCategory,
  resolveIcpGeography,
  resolveIcpGeographyAreasFor,
  buildIcpSearchQuery,
  type IcpForRecommendations,
} from "../lib/discoverySourceRecommendations.js";
import { resolveIcpGeographyText, resolveIcpGeographyAreas } from "../lib/icpGeographyResolution.js";
import { checkLeadQualificationGate } from "../lib/leadQualification.js";
import { ingestLead } from "../lib/leadIngestion.js";

/**
 * 'public_directory' (backed by PublicDirectoryConnector /
 * OverpassDirectoryApiClient — a real, free, no-auth OpenStreetMap source,
 * see apps/worker/src/connectors/publicDirectoryConnector.ts, now re-homed
 * in packages/agent-sdk/src/connectors) and 'licensed_api' (Apollo.io company
 * search / Google Programmable Search — a source must say which one via
 * `config.provider`, validated below) are approved to actually run today.
 * 'website_crawl' (Crawl4AI) requires a separate, not-yet-approved Docker
 * service; 'csv_upload' has no upload UI/route wiring yet. Creating a source
 * of any other connector_type is rejected outright rather than accepted and
 * left to fail confusingly at run time.
 *
 * Re-exported from lib/discoveryRun.ts (single source of truth, so the new
 * multi-source waterfall run and the single-source /:id/run endpoint below
 * can never silently drift apart on which connector types are approved).
 */
const SUPPORTED_CONNECTOR_TYPES = DISCOVERY_RUN_SUPPORTED_CONNECTOR_TYPES;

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

async function loadOrganizationOr404(req: Request, organizationId: string) {
  const r = await req.tenantDb!.query(
    `SELECT * FROM discovered_organizations WHERE id = $1 AND tenant_id = $2`,
    [organizationId, req.tenantId],
  );
  if (r.rowCount === 0) throw Errors.notFound("Discovered organization not found");
  return r.rows[0];
}

/**
 * Thin per-request wrapper around lib/discoveryRun.ts's shared
 * lookupAndCacheDecisionMakers (which takes tenantDb/tenantId directly so
 * it's reusable outside of an Express request, e.g. from
 * prospectingCampaigns.ts).
 */
async function lookupAndCacheDecisionMakers(
  req: Request,
  projectId: string,
  organizationId: string,
  organizationName: string,
  domain: string | null,
  apolloFilters?: ApolloDecisionMakerFilters,
) {
  return sharedLookupAndCacheDecisionMakers(
    req.tenantDb!,
    req.tenantId as string,
    projectId,
    organizationId,
    organizationName,
    domain,
    apolloFilters,
  );
}

// ---------------------------------------------------------------------------
// discovery_sources
// ---------------------------------------------------------------------------

/** Mounted at /api/v1/tenants/:tenantId/projects/:projectId/discovery-sources */
export const discoverySourcesRouter = Router({ mergeParams: true });
discoverySourcesRouter.use(requireAuth, requireTenantMembership);

const connectorTypeSchema = z.enum(["public_directory", "website_crawl", "csv_upload", "licensed_api", "self_hosted_search"]);

const createDiscoverySourceSchema = z
  .object({
    connectorType: connectorTypeSchema,
    name: z.string().trim().min(1).max(200),
    enabled: z.boolean().optional(),
    rateLimitPerMinute: z.number().int().positive().max(100000).optional(),
    termsNote: z.string().trim().max(2000).optional(),
    config: z.record(z.string(), z.unknown()).optional(),
  })
  // A 'licensed_api' source is a thin config shell over more than one real
  // connector (Apollo company search, Google Programmable Search) — it must
  // say which one via config.provider. Validated here (not left to fail
  // confusingly inside the waterfall at run time) so an operator gets an
  // immediate, clear 400 instead of a source that silently can never run.
  .refine(
    (body) =>
      body.connectorType !== "licensed_api" ||
      (LICENSED_API_PROVIDERS as readonly string[]).includes((body.config ?? {}).provider as string),
    {
      message: `A "licensed_api" discovery source requires config.provider to be one of: ${LICENSED_API_PROVIDERS.join(", ")}.`,
      path: ["config", "provider"],
    },
  );

const runDiscoverySourceSchema = z.object({
  industry: z.string().trim().min(1).max(100).optional(),
  geography: z.string().trim().min(1).max(200).optional(),
  limit: z.number().int().positive().max(100).optional(),
});

const updateDiscoverySourceSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    enabled: z.boolean().optional(),
    rateLimitPerMinute: z.number().int().positive().max(100000).optional(),
    termsNote: z.string().trim().max(2000).optional(),
    config: z.record(z.string(), z.unknown()).optional(),
  })
  .refine((body) => Object.keys(body).length > 0, { message: "No fields to update" });

/**
 * Sprint 1.4 section 4 — customer-facing provider abstraction. Every row
 * still carries its real connector_type/config (internal/admin fields are
 * never removed from the API response — a true admin-vs-customer gated view
 * is a follow-up; see this sprint's final report), but a `category` field is
 * added so the dashboard CAN choose to show "Public web research" instead of
 * "Tavily"/"Overpass" without inventing a second data source. Never
 * misrepresents provenance — each category genuinely describes where that
 * connector's results come from.
 */
function customerFacingCategory(connectorType: string, config: Record<string, unknown> | null): string {
  if (connectorType === "public_directory") return "Business directories";
  if (connectorType === "csv_upload") return "Customer-provided data";
  if (connectorType === "website_crawl") return "Website verification";
  if (connectorType === "licensed_api") {
    const provider = (config ?? {}).provider;
    if (provider === "apollo") return "Connected business data";
    // tavily / google_search / exa / serpapi / serper / any future free-text
    // web-search provider.
    return "Public web research";
  }
  if (connectorType === "self_hosted_search") return "Public web research";
  return "Other";
}

/**
 * Sprint 1.5 section 7 — RBAC-enforced response shaping (never just a
 * frontend field hide: an ordinary member/viewer's response literally never
 * contains connector_type/config/health internals in the JSON body).
 * ADMIN_ROLES (owner/admin — middleware/rbac.ts, same set every other
 * admin-only action in this codebase already uses) get the full row; every
 * other role gets a reduced, customer-facing shape. Neither shape ever
 * includes an API key or raw credential — none of discovery_sources' own
 * columns hold one (secrets live in integration_credentials, resolved
 * server-side only, never selected here).
 */
function shapeDiscoverySourceForCaller(row: Record<string, unknown>, isAdmin: boolean): Record<string, unknown> {
  const category = customerFacingCategory(row.connector_type as string, row.config as Record<string, unknown> | null);
  if (isAdmin) {
    return { ...row, category };
  }
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled,
    category,
    config: { industry: (row.config as Record<string, unknown> | null)?.industry, geography: (row.config as Record<string, unknown> | null)?.geography },
    // A simple available/unavailable signal, never the raw health_status/
    // consecutive_failures/last_health_checked_at circuit-breaker internals.
    availability: row.health_status === "degraded" ? "unavailable" : "available",
  };
}

/** GET /discovery-sources */
discoverySourcesRouter.get("/", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);

    const result = await req.tenantDb!.query(
      `SELECT * FROM discovery_sources WHERE tenant_id = $1 AND project_id = $2 ORDER BY created_at ASC`,
      [req.tenantId, projectId],
    );
    const isAdmin = (ADMIN_ROLES as readonly string[]).includes(req.membershipRole ?? "");
    res.json({
      discoverySources: result.rows.map((row) => shapeDiscoverySourceForCaller(row, isAdmin)),
    });
  } catch (err) {
    next(err);
  }
});

/** POST /discovery-sources */
discoverySourcesRouter.post("/", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const body = createDiscoverySourceSchema.parse(req.body);

    if (!(SUPPORTED_CONNECTOR_TYPES as readonly string[]).includes(body.connectorType)) {
      throw Errors.badRequest(
        `connectorType "${body.connectorType}" is not available to run yet — only ` +
          `${SUPPORTED_CONNECTOR_TYPES.join(", ")} is approved for use right now. ` +
          `(website_crawl requires a separate, not-yet-approved Crawl4AI service; ` +
          `csv_upload has no upload UI/route wiring yet.)`,
      );
    }

    // Subscription-plan quota enforcement: a real COUNT(*) of the tenant's
    // discovery sources, checked before creating one more.
    await enforceQuota(req.tenantDb!, req.tenantId as string, "discoverySources");

    const result = await req.tenantDb!.query(
      `INSERT INTO discovery_sources (tenant_id, project_id, connector_type, name, enabled, rate_limit_per_minute, terms_note, config)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
       RETURNING *`,
      [
        req.tenantId,
        projectId,
        body.connectorType,
        body.name,
        body.enabled ?? true,
        body.rateLimitPerMinute ?? 10,
        body.termsNote ?? null,
        JSON.stringify(body.config ?? {}),
      ],
    );

    res.status(201).json({ discoverySource: result.rows[0] });
  } catch (err) {
    next(err);
  }
});

/** PATCH /discovery-sources/:id */
discoverySourcesRouter.patch("/:id", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const sourceId = paramId(req, "id");
    await assertProjectInTenant(req, projectId);
    const body = updateDiscoverySourceSchema.parse(req.body);

    const existing = await req.tenantDb!.query(
      `SELECT 1 FROM discovery_sources WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
      [sourceId, req.tenantId, projectId],
    );
    if (existing.rowCount === 0) throw Errors.notFound("Discovery source not found");

    const fields: string[] = [];
    const values: unknown[] = [];
    let i = 1;
    if (body.name !== undefined) {
      fields.push(`name = $${++i}`);
      values.push(body.name);
    }
    if (body.enabled !== undefined) {
      fields.push(`enabled = $${++i}`);
      values.push(body.enabled);
    }
    if (body.rateLimitPerMinute !== undefined) {
      fields.push(`rate_limit_per_minute = $${++i}`);
      values.push(body.rateLimitPerMinute);
    }
    if (body.termsNote !== undefined) {
      fields.push(`terms_note = $${++i}`);
      values.push(body.termsNote);
    }
    if (body.config !== undefined) {
      fields.push(`config = $${++i}::jsonb`);
      values.push(JSON.stringify(body.config));
    }

    const result = await req.tenantDb!.query(
      `UPDATE discovery_sources SET ${fields.join(", ")} WHERE id = $1 RETURNING *`,
      [sourceId, ...values],
    );

    res.json({ discoverySource: result.rows[0] });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /discovery-sources/:id/run
 *
 * Looks up the source, invokes the real registered SourceConnector it's
 * actually configured for — PublicDirectoryConnector (Overpass/OpenStreetMap)
 * for a 'public_directory' source, or the Apollo/Google Programmable Search
 * connector a 'licensed_api' source names via config.provider — and persists
 * whatever it genuinely found into discovered_organizations (+
 * discovered_contacts, when the connector surfaces any). Connector
 * resolution and input-shaping are NOT duplicated here: both come from
 * lib/discoveryRun.ts's buildDiscoveryWaterfallProviders (the exact same
 * logic the multi-source waterfall run below and prospectingCampaigns.ts
 * use), invoked with this one source so a single-source run can never drift
 * from the waterfall's behavior for the same source. Duplicate organizations/
 * contacts (by the same dedup rules the manual-create routes use, backed by
 * the DB's own unique indexes as a last line of defense) are skipped rather
 * than erroring the whole run.
 */
discoverySourcesRouter.post("/:id/run", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const sourceId = paramId(req, "id");
    await assertProjectInTenant(req, projectId);

    const sourceResult = await req.tenantDb!.query(
      `SELECT * FROM discovery_sources WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
      [sourceId, req.tenantId, projectId],
    );
    if (sourceResult.rowCount === 0) throw Errors.notFound("Discovery source not found");
    const source = sourceResult.rows[0];

    if (!(SUPPORTED_CONNECTOR_TYPES as readonly string[]).includes(source.connector_type)) {
      throw Errors.badRequest(
        `connector_type "${source.connector_type}" is not available to run yet — only ` +
          `${SUPPORTED_CONNECTOR_TYPES.join(", ")} is approved for use right now.`,
      );
    }
    if (!source.enabled) {
      throw Errors.conflict("This discovery source is disabled — enable it before running.");
    }

    const overrides = runDiscoverySourceSchema.parse(req.body ?? {});
    const [provider] = buildDiscoveryWaterfallProviders([source], overrides, { tenantDb: req.tenantDb! });

    let discovery;
    try {
      discovery = await provider.run(overrides);
    } catch (err) {
      if (err instanceof UnsupportedIndustryError) {
        throw Errors.badRequest(err.message);
      }
      if (err instanceof DiscoverySourceUnavailableError) {
        throw Errors.badRequest(err.message);
      }
      throw Errors.badGateway(
        `Discovery run failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // Delegates to lib/discoveryRun.ts's shared persistDiscoveryResult — the
    // same dedup-first insert-or-reuse logic, now also used by the
    // multi-source waterfall run below and by prospectingCampaigns.ts, so
    // there is exactly one place this logic lives.
    const summary = await persistDiscoveryResult(req.tenantDb!, req.tenantId as string, projectId, sourceId, discovery);

    await req.tenantDb!.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'discovery_source.run', 'discovery_source', $3, $4::jsonb)`,
      [
        req.tenantId,
        req.userId,
        sourceId,
        JSON.stringify({
          organizationsFound: summary.organizationsFound,
          organizationsCreated: summary.organizationsCreated,
          organizationsDuplicate: summary.organizationsDuplicate,
        }),
      ],
    );

    res.status(200).json(summary);
  } catch (err) {
    next(err);
  }
});

const runWaterfallSchema = z.object({
  // Source ids, in the priority order to try them. Defaults to every
  // enabled, supported-connector-type source in the project, ordered by
  // creation date, when omitted.
  sourceIds: z.array(z.string().uuid()).min(1).max(20).optional(),
  industry: z.string().trim().min(1).max(100).optional(),
  geography: z.string().trim().min(1).max(200).optional(),
  limit: z.number().int().positive().max(100).optional(),
  // Targets this run using an accepted ICP profile's firmographics
  // (industries[0]/geographies[0]) as the industry/geography search input,
  // unless the caller's own industry/geography above override it. This is
  // the "a discovery run actually uses an accepted ICP profile to target
  // its search" loop closure — see lib/discoveryRun.ts's
  // resolveIcpTargeting doc comment for exactly what's derived and why
  // nothing from icpMatching.ts (lead-to-ICP scoring, a different concern)
  // is duplicated here.
  icpProfileId: z.string().uuid().optional(),
});

/**
 * POST /discovery-sources/run
 *
 * The configurable multi-provider discovery run Milestone 3 Phase 2 asked
 * for: tries several configured discovery_sources, in priority order
 * (request-supplied order, or creation order by default), via the EXISTING
 * generic runProviderWaterfall (lib/providerWaterfall.ts — the same
 * orchestrator decisionMakerProvider.ts already uses), and persists
 * whichever source's result actually answered, recording which one that was
 * (`answeredBySourceId`/`answeredBySourceName`) plus every attempt made
 * (`attempts`) — never fabricating a result when every source came back
 * empty or errored. A source that's disabled, unsupported, or whose
 * connector throws is recorded as a failed attempt and the waterfall moves
 * on, exactly like decisionMakerProvider.ts's own behavior.
 */
discoverySourcesRouter.post("/run", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const body = runWaterfallSchema.parse(req.body ?? {});

    let sources: DiscoverySourceRow[];
    if (body.sourceIds && body.sourceIds.length > 0) {
      const result = await req.tenantDb!.query(
        `SELECT * FROM discovery_sources WHERE tenant_id = $1 AND project_id = $2 AND id = ANY($3::uuid[])`,
        [req.tenantId, projectId, body.sourceIds],
      );
      // Preserve the caller's requested priority order rather than
      // whatever order the DB happened to return rows in.
      const byId = new Map(result.rows.map((r: DiscoverySourceRow) => [r.id, r]));
      sources = body.sourceIds.map((id) => byId.get(id)).filter((s): s is DiscoverySourceRow => Boolean(s));
      if (sources.length !== body.sourceIds.length) {
        throw Errors.badRequest("One or more sourceIds do not belong to this project");
      }
    } else {
      const result = await req.tenantDb!.query(
        `SELECT * FROM discovery_sources
         WHERE tenant_id = $1 AND project_id = $2 AND enabled = true
         ORDER BY created_at ASC`,
        [req.tenantId, projectId],
      );
      sources = result.rows;
    }

    if (sources.length === 0) {
      throw Errors.badRequest("No enabled discovery sources are configured for this project");
    }

    let industry = body.industry;
    let geography = body.geography;
    let geographyAreas: string[] | undefined;
    if (body.icpProfileId && (industry === undefined || geography === undefined)) {
      const icpResult = await req.tenantDb!.query(
        `SELECT firmographics FROM icp_profiles WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
        [body.icpProfileId, req.tenantId, projectId],
      );
      if (icpResult.rowCount === 0) throw Errors.badRequest("icpProfileId does not belong to this project");
      const firmographics = (icpResult.rows[0].firmographics ?? {}) as {
        industries?: string[];
        geography?: string;
        geographies?: string[];
      };
      if (industry === undefined) industry = firmographics.industries?.[0];
      if (geography === undefined) {
        // Reads BOTH the singular `geography` string shape (dashboard editor
        // / AI ICP generator) and the plural `geographies` array shape
        // (growthAnalyzer's accept-ICP flow) — see icpGeographyResolution.ts
        // for why a plural-only read silently dropped a singular-shape
        // ICP's real geography. geographyAreas additionally expands a
        // composite descriptive string (e.g. "India (Bengaluru, Hyderabad,
        // ... and nationwide remote)") into the real, physical places named,
        // for the public_directory/Overpass connector specifically.
        geography = resolveIcpGeographyText(firmographics) ?? undefined;
        const areas = resolveIcpGeographyAreas(firmographics);
        geographyAreas = areas.length > 0 ? areas : undefined;
      }
    }

    const waterfall = await runDiscoveryWaterfall(
      sources,
      { industry, geography, geographyAreas, limit: body.limit },
      { tenantDb: req.tenantDb! },
    );

    const summary = waterfall.result
      ? await persistDiscoveryResult(
          req.tenantDb!,
          req.tenantId as string,
          projectId,
          waterfall.answeredBySourceId as string,
          waterfall.result,
        )
      : { organizationsFound: 0, organizationsCreated: 0, organizationsDuplicate: 0, contactsCreated: 0, contactsDuplicate: 0, organizations: [] };

    await req.tenantDb!.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'discovery_source.run_waterfall', 'discovery_source', $3, $4::jsonb)`,
      [
        req.tenantId,
        req.userId,
        waterfall.answeredBySourceId ?? sources[0].id,
        JSON.stringify({
          sourcesAttempted: sources.map((s) => s.id),
          answeredBySourceId: waterfall.answeredBySourceId,
          attempts: waterfall.attempts,
          organizationsFound: summary.organizationsFound,
          organizationsCreated: summary.organizationsCreated,
        }),
      ],
    );

    res.status(200).json({
      ...summary,
      answeredBySourceId: waterfall.answeredBySourceId,
      answeredBySourceName: waterfall.answeredBySourceName,
      attempts: waterfall.attempts,
    });
  } catch (err) {
    next(err);
  }
});

const setupRecommendedSchema = z.object({
  icpProfileId: z.string().uuid().optional(),
});

interface RecommendedSourceOutcome {
  category: string;
  name: string;
  status: "created" | "already_configured" | "unavailable";
  reason?: string;
  discoverySourceId?: string;
}

/**
 * Shared core of POST /discovery-sources/setup-recommended, extracted so
 * the Prospect Discovery AI Strategy "Use AI recommendations" action
 * (routes/discoveryAutomation.ts's POST /strategy/:id/accept) can create the
 * exact same real, credential-checked discovery_sources rows this endpoint
 * already produces — rather than a second, divergent implementation. See
 * this function's call site below for the full behavior doc comment
 * (idempotent, never a guessed category, never spends a paid-provider
 * credit on its own).
 */
export async function setupRecommendedDiscoverySources(
  tenantDb: import("pg").PoolClient,
  tenantId: string,
  userId: string | undefined,
  projectId: string,
  requestedIcpProfileId?: string,
): Promise<{ icpProfileId: string; icpName: string; outcomes: RecommendedSourceOutcome[] }> {
  let icpProfileId = requestedIcpProfileId;
  if (!icpProfileId) {
    const approved = await tenantDb.query<{ id: string }>(
      `SELECT id FROM icp_profiles WHERE project_id = $1 AND tenant_id = $2 AND status = 'approved'
       ORDER BY approved_at ASC NULLS LAST, created_at ASC`,
      [projectId, tenantId],
    );
    icpProfileId = approved.rows[0]?.id;
  }
  if (!icpProfileId) {
    throw Errors.badRequest("Approve an ICP before setting up discovery sources.");
  }

  const icpResult = await tenantDb.query<{
    id: string;
    name: string;
    status: string;
    firmographics: IcpForRecommendations["firmographics"];
  }>(
    `SELECT id, name, status, firmographics FROM icp_profiles WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
    [icpProfileId, tenantId, projectId],
  );
  if (icpResult.rowCount === 0) throw Errors.badRequest("icpProfileId does not belong to this project.");
  const icp = icpResult.rows[0];
  if (icp.status !== "approved") {
    throw Errors.badRequest(`"${icp.name}" is "${icp.status}" — approve it first.`);
  }

  async function alreadyAutoConfigured(connectorType: string, provider?: string): Promise<string | null> {
    const result = await tenantDb.query<{ id: string }>(
      provider
        ? `SELECT id FROM discovery_sources WHERE tenant_id = $1 AND project_id = $2 AND connector_type = $3
           AND config->>'autoRecommended' = 'true' AND config->>'provider' = $4 LIMIT 1`
        : `SELECT id FROM discovery_sources WHERE tenant_id = $1 AND project_id = $2 AND connector_type = $3
           AND config->>'autoRecommended' = 'true' LIMIT 1`,
      provider ? [tenantId, projectId, connectorType, provider] : [tenantId, projectId, connectorType],
    );
    return result.rows[0]?.id ?? null;
  }

  async function createSource(connectorType: string, name: string, config: Record<string, unknown>): Promise<string> {
    await enforceQuota(tenantDb, tenantId, "discoverySources");
    const result = await tenantDb.query<{ id: string }>(
      `INSERT INTO discovery_sources (tenant_id, project_id, connector_type, name, enabled, config)
       VALUES ($1, $2, $3, $4, true, $5::jsonb)
       RETURNING id`,
      [tenantId, projectId, connectorType, name, JSON.stringify({ ...config, autoRecommended: true, icpProfileId })],
    );
    return result.rows[0].id;
  }

  const outcomes: RecommendedSourceOutcome[] = [];
  const geography = resolveIcpGeography(icp);
  // Expands the ICP's saved geography into the real, physical area name(s)
  // a public_directory (Overpass) search can target — e.g. "India
  // (Bengaluru, Hyderabad, ... and nationwide remote)" becomes the list of
  // cities, dropping "nationwide remote" (never a physical location). See
  // icpGeographyResolution.ts.
  const geographyAreas = resolveIcpGeographyAreasFor(icp);

  // --- public_directory (OpenStreetMap) — free, no credential ever needed ---
  const directoryMatch = resolveIcpDirectoryCategory(icp);
  if (!directoryMatch.category) {
    outcomes.push({
      category: "public_directory",
      name: "Business & institution directories (OpenStreetMap)",
      status: "unavailable",
      reason: `"${icp.name}" doesn't map to any of this provider's supported categories — it only covers physical, mappable business/institution types.`,
    });
  } else if (geographyAreas.length === 0) {
    // Fail early with a clear, actionable reason instead of creating a
    // source that will immediately fail every real run against it — same
    // principle as the directoryMatch.category check above.
    outcomes.push({
      category: "public_directory",
      name: "Business & institution directories (OpenStreetMap)",
      status: "unavailable",
      reason: `"${icp.name}" has no resolvable geography — add a country, state or city to this ICP before Prospect Discovery can search OpenStreetMap.`,
    });
  } else {
    const existing = await alreadyAutoConfigured("public_directory");
    if (existing) {
      outcomes.push({
        category: "public_directory",
        name: "Business & institution directories (OpenStreetMap)",
        status: "already_configured",
        discoverySourceId: existing,
      });
    } else {
      try {
        const id = await createSource(
          "public_directory",
          "Business & institution directories (OpenStreetMap)",
          { industry: directoryMatch.category, geography: geography ?? geographyAreas.join(", "), geographyAreas },
        );
        outcomes.push({
          category: "public_directory",
          name: "Business & institution directories (OpenStreetMap)",
          status: "created",
          discoverySourceId: id,
        });
      } catch (err) {
        outcomes.push({
          category: "public_directory",
          name: "Business & institution directories (OpenStreetMap)",
          status: "unavailable",
          reason: err instanceof Error ? err.message : "Could not create this source.",
        });
      }
    }
  }

  // --- licensed_api / tavily — public web research, credential-gated ---
  if (!env.tavilyApiKey) {
    outcomes.push({
      category: "tavily",
      name: "Public web research (Tavily)",
      status: "unavailable",
      reason: "Requires a Tavily API key — not configured for this environment.",
    });
  } else {
    const existing = await alreadyAutoConfigured("licensed_api", "tavily");
    if (existing) {
      outcomes.push({ category: "tavily", name: "Public web research (Tavily)", status: "already_configured", discoverySourceId: existing });
    } else {
      try {
        const id = await createSource("licensed_api", "Public web research (Tavily)", {
          provider: "tavily",
          query: buildIcpSearchQuery(icp),
        });
        outcomes.push({ category: "tavily", name: "Public web research (Tavily)", status: "created", discoverySourceId: id });
      } catch (err) {
        outcomes.push({
          category: "tavily",
          name: "Public web research (Tavily)",
          status: "unavailable",
          reason: err instanceof Error ? err.message : "Could not create this source.",
        });
      }
    }
  }

  // --- licensed_api / apollo — company search, credential-gated ---
  const apolloKey = await resolveApolloApiKey(tenantDb, tenantId, projectId);
  if (!apolloKey) {
    outcomes.push({
      category: "apollo",
      name: "Apollo company search",
      status: "unavailable",
      reason: "Requires an Apollo API key — add one in Settings to enable this source.",
    });
  } else {
    const existing = await alreadyAutoConfigured("licensed_api", "apollo");
    if (existing) {
      outcomes.push({ category: "apollo", name: "Apollo company search", status: "already_configured", discoverySourceId: existing });
    } else {
      try {
        const id = await createSource("licensed_api", "Apollo company search", {
          provider: "apollo",
          query: buildIcpSearchQuery(icp),
        });
        outcomes.push({ category: "apollo", name: "Apollo company search", status: "created", discoverySourceId: id });
      } catch (err) {
        outcomes.push({
          category: "apollo",
          name: "Apollo company search",
          status: "unavailable",
          reason: err instanceof Error ? err.message : "Could not create this source.",
        });
      }
    }
  }

  // --- licensed_api / exa, serpapi, serper — public web research,
  // credential-gated, same shape as tavily above. Each recommended only
  // when its own real credential is actually configured for this
  // environment/tenant — never a guessed/fabricated "configured" status.
  const webSearchLicensedProviders: { provider: "exa" | "serpapi" | "serper"; label: string; configured: boolean }[] = [
    { provider: "exa", label: "Public web research (Exa)", configured: !!env.exaApiKey },
    { provider: "serpapi", label: "Public web research (SerpApi)", configured: !!env.serpApiKey },
    { provider: "serper", label: "Public web research (Serper)", configured: !!env.serperApiKey },
  ];
  for (const { provider, label, configured } of webSearchLicensedProviders) {
    if (!configured) {
      outcomes.push({
        category: provider,
        name: label,
        status: "unavailable",
        reason: `Requires a ${provider === "exa" ? "Exa" : provider === "serpapi" ? "SerpApi" : "Serper"} API key — not configured for this environment.`,
      });
      continue;
    }
    const existing = await alreadyAutoConfigured("licensed_api", provider);
    if (existing) {
      outcomes.push({ category: provider, name: label, status: "already_configured", discoverySourceId: existing });
      continue;
    }
    try {
      const id = await createSource("licensed_api", label, { provider, query: buildIcpSearchQuery(icp) });
      outcomes.push({ category: provider, name: label, status: "created", discoverySourceId: id });
    } catch (err) {
      outcomes.push({
        category: provider,
        name: label,
        status: "unavailable",
        reason: err instanceof Error ? err.message : "Could not create this source.",
      });
    }
  }

  // --- self_hosted_search / searxng — self-hosted metasearch, its own
  // connector_type (not licensed_api — see discoveryRun.ts's
  // SUPPORTED_CONNECTOR_TYPES / migration 738's doc comment for why).
  // Recommended only when a real SEARXNG_BASE_URL is actually configured.
  if (!env.searxngBaseUrl) {
    outcomes.push({
      category: "searxng",
      name: "Self-hosted web research (SearXNG)",
      status: "unavailable",
      reason: "Requires a SearXNG instance — SEARXNG_BASE_URL is not configured for this environment.",
    });
  } else {
    const existing = await alreadyAutoConfigured("self_hosted_search");
    if (existing) {
      outcomes.push({ category: "searxng", name: "Self-hosted web research (SearXNG)", status: "already_configured", discoverySourceId: existing });
    } else {
      try {
        const id = await createSource("self_hosted_search", "Self-hosted web research (SearXNG)", {
          query: buildIcpSearchQuery(icp),
        });
        outcomes.push({ category: "searxng", name: "Self-hosted web research (SearXNG)", status: "created", discoverySourceId: id });
      } catch (err) {
        outcomes.push({
          category: "searxng",
          name: "Self-hosted web research (SearXNG)",
          status: "unavailable",
          reason: err instanceof Error ? err.message : "Could not create this source.",
        });
      }
    }
  }

  await tenantDb.query(
    `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
     VALUES ($1, 'user', $2, 'discovery_source.setup_recommended', 'icp_profile', $3, $4::jsonb)`,
    [tenantId, userId, icpProfileId, JSON.stringify({ outcomes })],
  );

  return { icpProfileId, icpName: icp.name, outcomes };
}

/**
 * POST /discovery-sources/setup-recommended
 *
 * Prospect Discovery first-run fix: closes the real gap this feature had —
 * approving an ICP (icpProfiles.ts) never created any discovery_sources row,
 * and "Hunter: configured"/"Crawl4AI: configured" on the provider-readiness
 * panel describe CREDENTIAL resolvability for providers that aren't
 * discovery connector types at all (Hunter only verifies/enriches a contact
 * already found; Crawl4AI only crawls a website already found — neither can
 * discover a NEW organization; see discoveryRun.ts's SUPPORTED_CONNECTOR_TYPES,
 * which is exactly the two real company-discovery connector types: a
 * 'public_directory' (OpenStreetMap, free, no credential) and 'licensed_api'
 * (Apollo/Tavily, credential-gated) — Hunter/Crawl4AI are never offered here).
 *
 * Builds ICP-specific config from the ICP's own saved name/firmographics
 * (lib/discoverySourceRecommendations.ts — never a hardcoded vertical, never
 * a guessed/unrelated category) and creates ONLY the sources that are
 * genuinely usable right now:
 *   - public_directory: created only if the ICP's industries/name map to a
 *     real, supported OSM category (never defaults to an unrelated one).
 *   - licensed_api/tavily: created only if TAVILY_API_KEY is actually
 *     configured in this environment.
 *   - licensed_api/apollo: created only if a real Apollo key resolves for
 *     this tenant/project (env or a saved integration credential).
 * Anything that doesn't qualify is reported as `unavailable` with the real
 * reason, never silently created in a broken state and never silently
 * dropped without explanation.
 *
 * Idempotent: every row this endpoint creates is tagged
 * `config.autoRecommended = true`. Re-running it (e.g. the user clicks the
 * button twice, or an ICP is re-approved) never creates a duplicate — an
 * already-auto-created category/provider combination is reported as
 * `already_configured` and skipped. A pre-existing MANUALLY created source of
 * the same connector/provider does NOT block auto-setup from adding its own
 * tagged row — they are tracked independently so a user's own manual source
 * is never silently treated as satisfying this project's recommended setup.
 *
 * This endpoint ONLY writes discovery_sources config rows — it never calls
 * provider.run() and never enqueues a discovery run, so it can never spend
 * paid-provider credits on its own; the actual run remains the separate,
 * explicit "Run Discovery" action.
 */
discoverySourcesRouter.post("/setup-recommended", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const body = setupRecommendedSchema.parse(req.body ?? {});

    const result = await setupRecommendedDiscoverySources(
      req.tenantDb!,
      req.tenantId as string,
      req.userId,
      projectId,
      body.icpProfileId,
    );

    res.status(200).json(result);
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// discovered_organizations (+ nested discovered_contacts)
// ---------------------------------------------------------------------------

/** Mounted at /api/v1/tenants/:tenantId/projects/:projectId/discovered-organizations */
export const discoveredOrganizationsRouter = Router({ mergeParams: true });
discoveredOrganizationsRouter.use(requireAuth, requireTenantMembership);

const organizationStatusSchema = z.enum(["new", "researched", "duplicate", "archived", "rejected", "needs_review"]);
/** How a discovered_organizations/discovered_contacts row's data was
 * obtained — see 268_add_prospect_discovery_fields.sql. */
const sourceConfidenceSchema = z.enum(["verified", "inferred", "unconfirmed"]);

const createDiscoveredOrganizationSchema = z.object({
  discoverySourceId: z.string().uuid().optional(),
  name: z.string().trim().min(1).max(500),
  domain: z.string().trim().max(500).optional(),
  sourceUrl: z.string().trim().min(1).max(2000),
  rawMetadata: z.record(z.string(), z.unknown()).optional(),
  status: organizationStatusSchema.optional(),
  // A human entering this manually is asserting it's real, but it hasn't
  // been confirmed by any connector/provider — defaults to the
  // conservative 'unconfirmed' rather than 'verified'.
  sourceConfidence: sourceConfidenceSchema.optional(),
});

/**
 * Prospect quality filters, following priorityQueue.ts's existing
 * status/minScore query-param validation pattern (coerced/validated zod
 * query schema, conditions/values arrays built up only for the filters
 * actually supplied) rather than inventing a new one:
 *   - status: the existing discovered_organizations.status enum.
 *   - sourceConfidence: how the row's data was obtained (268_add_prospect_
 *     discovery_fields.sql's existing 3-way enum).
 *   - provider: the discovery_sources.connector_type that found this
 *     organization (requires a LEFT JOIN — see below). Organizations
 *     created via the manual-create route with no discoverySourceId never
 *     match a provider filter, which is honest (they have no provider).
 *   - minLeadScore / maxLeadScore: only organizations whose promoted lead
 *     (if any) has a lead_scores.total_score in this range. An organization
 *     with no promoted lead, or a promoted lead with no score yet, never
 *     satisfies either filter — same NULLS-never-match-a-threshold honesty
 *     as priorityQueue.ts's minScore. maxLeadScore mirrors minLeadScore
 *     exactly (added so the dashboard's "fit" tier filter — high/medium/low,
 *     see apps/dashboard/src/lib/leadFit.ts — can express a band, not just a
 *     floor; no new scoring concept, just the existing total_score column
 *     bounded on both sides).
 *
 * Deliberately NOT implemented:
 *   - An employee-count range filter. Direct inspection of
 *     packages/agent-sdk/src/connectors/apolloConnector.ts and
 *     googleSearchConnector.ts confirms neither ever writes an employee
 *     count/range into a result's raw_metadata (Apollo's `employeeRanges`
 *     is only ever used as an outbound search FILTER parameter, never
 *     echoed back per company; the public-directory/Overpass connector has
 *     no such concept at all). Building a query-param filter against a
 *     field that is never actually populated would silently return zero
 *     results forever — exactly the kind of fabricated capability this
 *     codebase's honesty rules forbid — so it's left unimplemented rather
 *     than faked.
 *   - hasPossibleDuplicate (filtering by a possible-duplicate flag): that
 *     flag, if/when it lands, belongs to the fuzzy-dedup work tracked
 *     separately in lib/dedup.ts — not this change.
 */
const listDiscoveredOrganizationsQuerySchema = z.object({
  status: organizationStatusSchema.optional(),
  sourceConfidence: sourceConfidenceSchema.optional(),
  provider: z.string().trim().min(1).max(100).optional(),
  minLeadScore: z.coerce.number().min(0).max(100).optional(),
  maxLeadScore: z.coerce.number().min(0).max(100).optional(),
  page: z.coerce.number().int().positive().optional().default(1),
  pageSize: z.coerce.number().int().positive().max(200).optional().default(50),
});

/** GET /discovered-organizations */
discoveredOrganizationsRouter.get("/", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const query = listDiscoveredOrganizationsQuerySchema.parse(req.query);

    const conditions = ["o.tenant_id = $1", "o.project_id = $2"];
    const values: unknown[] = [req.tenantId, projectId];
    if (query.status) {
      values.push(query.status);
      conditions.push(`o.status = $${values.length}`);
    }
    if (query.sourceConfidence) {
      values.push(query.sourceConfidence);
      conditions.push(`o.source_confidence = $${values.length}`);
    }
    if (query.provider) {
      values.push(query.provider);
      conditions.push(`ds.connector_type = $${values.length}`);
    }
    if (query.minLeadScore !== undefined) {
      values.push(query.minLeadScore);
      conditions.push(`ls.total_score >= $${values.length}`);
    }
    if (query.maxLeadScore !== undefined) {
      values.push(query.maxLeadScore);
      conditions.push(`ls.total_score <= $${values.length}`);
    }

    const limit = query.pageSize;
    const offset = (query.page - 1) * query.pageSize;
    values.push(limit, offset);

    // Embeds each organization's contacts directly (coalesced to '[]' for
    // orgs with none) so the dashboard's list view doesn't need N follow-up
    // requests to /:id/contacts. LEFT JOINs discovery_sources (for the
    // `provider` filter) and leads+lead_scores (for `minLeadScore`) — a
    // promoted lead has no direct FK back to the discovered_organizations
    // row it came from (see promote-to-lead's own doc comment on this known
    // gap), so the join goes through leads.custom_fields's
    // discoveredOrganizationId, the same provenance key promote-to-lead
    // itself writes.
    // ls.total_score surfaced explicitly as lead_score: the real
    // lead_scores.total_score for the lead this organization was promoted
    // to (via the leads.custom_fields->>'discoveredOrganizationId'
    // provenance join above), or null when not yet promoted/scored — never
    // a fabricated number. Previously this join existed only to support the
    // minLeadScore filter and the score itself was silently dropped before
    // reaching the dashboard, so the "Min lead score" filter worked but the
    // list had nothing to show for it.
    //
    // lead_id/why_summary/next_research_note/criteria_evidence/computed_at
    // are the same lead_scores row's other real columns (scoring.ts's
    // recomputeLeadScore is the only writer of any of them), added so a
    // prospect card can show a real "why this score" explanation without a
    // second request per row — no new scoring computation, just more of the
    // one row already being joined. All null together exactly when
    // lead_score is null (not yet promoted/scored) — never defaulted to a
    // fabricated explanation.
    const result = await req.tenantDb!.query(
      `SELECT o.*, ls.total_score AS lead_score, l.id AS lead_id,
              ls.why_summary AS lead_score_why_summary,
              ls.next_research_note AS lead_score_next_research_note,
              ls.criteria_evidence AS lead_score_criteria_evidence,
              ls.computed_at AS lead_score_computed_at,
              COALESCE(
                (SELECT json_agg(c.* ORDER BY c.created_at ASC)
                 FROM discovered_contacts c
                 WHERE c.organization_id = o.id AND c.tenant_id = o.tenant_id),
                '[]'::json
              ) AS contacts
       FROM discovered_organizations o
       LEFT JOIN discovery_sources ds ON ds.id = o.discovery_source_id
       LEFT JOIN leads l ON l.tenant_id = o.tenant_id AND l.custom_fields ->> 'discoveredOrganizationId' = o.id::text
       LEFT JOIN lead_scores ls ON ls.lead_id = l.id
       WHERE ${conditions.join(" AND ")}
       ORDER BY o.discovered_at DESC
       LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values,
    );

    res.json({
      discoveredOrganizations: result.rows,
      page: query.page,
      pageSize: query.pageSize,
    });
  } catch (err) {
    next(err);
  }
});

const exportQuerySchema = z.object({
  format: z.enum(["csv"]),
  type: z.enum(["organizations", "contacts"]).optional().default("organizations"),
  status: organizationStatusSchema.optional(),
});

/**
 * GET /discovered-organizations/export?format=csv[&type=organizations|contacts][&status=...]
 *
 * Produces a real CSV (RFC-4180-ish — see prospectExport.ts) of this
 * project's discovered prospects: either one row per organization
 * (default) or, with `type=contacts`, one row per contact (joined back to
 * its organization for context). `status` optionally restricts to one
 * discovered_organizations.status (e.g. `status=researched` for prospects
 * already promoted). Every column comes straight from the DB row — no
 * synthesized/estimated fields.
 */
discoveredOrganizationsRouter.get("/export", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const query = exportQuerySchema.parse(req.query);

    if (query.type === "contacts") {
      const conditions = ["c.tenant_id = $1", "o.project_id = $2"];
      const values: unknown[] = [req.tenantId, projectId];
      if (query.status) {
        values.push(query.status);
        conditions.push(`o.status = $${values.length}`);
      }
      const result = await req.tenantDb!.query(
        `SELECT o.name AS organization_name, o.domain AS organization_domain,
                c.name, c.role_title, c.email, c.phone, c.contact_channel,
                c.verification_status, c.source_confidence
         FROM discovered_contacts c
         JOIN discovered_organizations o ON o.id = c.organization_id
         WHERE ${conditions.join(" AND ")}
         ORDER BY c.created_at ASC`,
        values,
      );
      const csv = contactsToCsv(result.rows);
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="discovered-contacts-${projectId}.csv"`);
      res.status(200).send(csv);
      return;
    }

    const conditions = ["tenant_id = $1", "project_id = $2"];
    const values: unknown[] = [req.tenantId, projectId];
    if (query.status) {
      values.push(query.status);
      conditions.push(`status = $${values.length}`);
    }
    const result = await req.tenantDb!.query(
      `SELECT name, domain, status, source_confidence, discovered_at, source_url
       FROM discovered_organizations
       WHERE ${conditions.join(" AND ")}
       ORDER BY discovered_at ASC`,
      values,
    );
    const csv = organizationsToCsv(result.rows);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="discovered-organizations-${projectId}.csv"`);
    res.status(200).send(csv);
  } catch (err) {
    next(err);
  }
});

/** discovered_contacts.verification_status's own CHECK-constraint enum
 * (028_create_discovered_contacts.sql) — the column every contact-ingestion
 * path in this file (connector runs, manual create, the /verify waterfall)
 * already writes a real value into, so filtering against it (rather than
 * against the richer-but-inconsistently-shaped email_verification jsonb
 * blob) is the honest, always-queryable choice. */
const contactVerificationStatusSchema = z.enum(["verified", "unverified", "role_based", "risky", "invalid"]);

const listDiscoveredContactsQuerySchema = z.object({
  verificationStatus: contactVerificationStatusSchema.optional(),
  sourceConfidence: sourceConfidenceSchema.optional(),
  organizationStatus: organizationStatusSchema.optional(),
  minLeadScore: z.coerce.number().min(0).max(100).optional(),
  page: z.coerce.number().int().positive().optional().default(1),
  pageSize: z.coerce.number().int().positive().max(200).optional().default(50),
});

/**
 * GET /discovered-organizations/contacts
 *
 * Cross-organization contact listing with quality filters — before this,
 * the only contact-listing route was GET /:id/contacts (one organization at
 * a time), which has no way to, say, "show me every risky/unverified
 * contact across this whole project" for a bulk-review pass. Joins back to
 * discovered_organizations for context (name/domain/status) the same way
 * the CSV export's contacts path already does. minLeadScore follows the
 * same leads.custom_fields-based join as the organizations list above,
 * keyed by discoveredContactId this time (the more specific of the two
 * provenance keys promote-to-lead writes).
 *
 * Deliberately NOT implemented: a sourceProvider filter. Unlike the
 * phase2-isolated worktree this was ported from, master's
 * discovered_contacts table (028_create_discovered_contacts.sql) has no
 * source_provider column — the closest real equivalent is the organization-
 * level discovery_sources.connector_type, already covered by the
 * organizations-list route's own `provider` filter. Faking a per-contact
 * provider filter against a column that doesn't exist here would be the
 * same kind of fabricated capability the employee-count filter above was
 * deliberately left out for.
 */
discoveredOrganizationsRouter.get("/contacts", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const query = listDiscoveredContactsQuerySchema.parse(req.query);

    const conditions = ["c.tenant_id = $1", "o.project_id = $2"];
    const values: unknown[] = [req.tenantId, projectId];
    if (query.verificationStatus) {
      values.push(query.verificationStatus);
      conditions.push(`c.verification_status = $${values.length}`);
    }
    if (query.sourceConfidence) {
      values.push(query.sourceConfidence);
      conditions.push(`c.source_confidence = $${values.length}`);
    }
    if (query.organizationStatus) {
      values.push(query.organizationStatus);
      conditions.push(`o.status = $${values.length}`);
    }
    if (query.minLeadScore !== undefined) {
      values.push(query.minLeadScore);
      conditions.push(`ls.total_score >= $${values.length}`);
    }

    const limit = query.pageSize;
    const offset = (query.page - 1) * query.pageSize;
    values.push(limit, offset);

    const result = await req.tenantDb!.query(
      `SELECT c.*, o.name AS organization_name, o.domain AS organization_domain, o.status AS organization_status
       FROM discovered_contacts c
       JOIN discovered_organizations o ON o.id = c.organization_id
       LEFT JOIN leads l ON l.tenant_id = c.tenant_id AND l.custom_fields ->> 'discoveredContactId' = c.id::text
       LEFT JOIN lead_scores ls ON ls.lead_id = l.id
       WHERE ${conditions.join(" AND ")}
       ORDER BY c.created_at DESC
       LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values,
    );

    res.json({
      discoveredContacts: result.rows,
      page: query.page,
      pageSize: query.pageSize,
    });
  } catch (err) {
    next(err);
  }
});

/** POST /discovered-organizations */
discoveredOrganizationsRouter.post("/", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const body = createDiscoveredOrganizationSchema.parse(req.body);

    const duplicate = await findDuplicateOrganization(req.tenantDb!, projectId, {
      domain: body.domain,
      name: body.name,
    });
    if (duplicate) {
      res.status(200).json({ organization: duplicate, duplicate: true });
      return;
    }

    if (body.discoverySourceId) {
      const sourceExists = await req.tenantDb!.query(
        `SELECT 1 FROM discovery_sources WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
        [body.discoverySourceId, req.tenantId, projectId],
      );
      if (sourceExists.rowCount === 0) throw Errors.badRequest("discoverySourceId does not belong to this project");
    }

    const normalizedDomain = normalizeDomain(body.domain);
    const normalizedName = normalizeOrgName(body.name);

    const result = await req.tenantDb!.query(
      `INSERT INTO discovered_organizations
         (tenant_id, project_id, discovery_source_id, name, domain, normalized_domain, normalized_name, source_url, raw_metadata, status, source_confidence)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)
       RETURNING *`,
      [
        req.tenantId,
        projectId,
        body.discoverySourceId ?? null,
        body.name,
        body.domain ?? null,
        normalizedDomain,
        normalizedName,
        body.sourceUrl,
        JSON.stringify(body.rawMetadata ?? {}),
        body.status ?? "new",
        body.sourceConfidence ?? "unconfirmed",
      ],
    );

    res.status(201).json({ organization: result.rows[0], duplicate: false });
  } catch (err) {
    next(err);
  }
});

/** GET /discovered-organizations/:id/contacts */
discoveredOrganizationsRouter.get("/:id/contacts", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const organizationId = paramId(req, "id");
    await assertProjectInTenant(req, projectId);
    const organization = await loadOrganizationOr404(req, organizationId);
    if (organization.project_id !== projectId) throw Errors.notFound("Discovered organization not found");

    const result = await req.tenantDb!.query(
      `SELECT * FROM discovered_contacts WHERE organization_id = $1 AND tenant_id = $2 ORDER BY created_at ASC`,
      [organizationId, req.tenantId],
    );
    res.json({ contacts: result.rows });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// B2C individual prospects (Discovery Quality Phase 3 — foundation only).
//
// Modeled as a discovered_contacts row with organization_id = NULL and
// prospect_type = 'b2c' (packages/db/migrations/725_add_prospect_type_b2b_b2c.sql)
// rather than a discovered_organizations row — the spec explicitly forbids
// fabricating a company record to hold an individual consumer, and an
// individual is not a company (dedup.ts's org-name/domain normalization,
// companyIcpMatching.ts's firmographic matching, etc. all assume a real
// business and would be nonsensical applied to a person). This is
// deliberately a thin foundation, not a B2C marketing-automation system:
// no separate qualification/scoring pipeline is built for these rows here
// (follow-up work, reported separately) — this only establishes that a B2C
// prospect CAN exist, tenant-isolated, without an organization or
// decision-maker, and collects only the minimum identifying fields needed
// (name/email/phone), consistent with "avoid collecting unnecessary
// personal data".
// ---------------------------------------------------------------------------

const createB2cProspectSchema = z
  .object({
    name: z.string().trim().min(1).max(300).optional(),
    email: z.string().trim().max(320).optional(),
    phone: z.string().trim().max(50).optional(),
    sourceUrl: z.string().trim().max(2000).optional(),
    sourceConfidence: sourceConfidenceSchema.optional(),
  })
  .refine((body) => Boolean(body.email || body.phone || body.name), {
    message: "At least one of email, phone, or name is required to identify an individual prospect",
  });

/**
 * POST /discovered-organizations/b2c-contacts
 *
 * Creates a standalone B2C individual prospect — no discovered_organizations
 * row is created or required. Named under the same discoveredOrganizations
 * router/mount (rather than a brand-new top-level mount) to avoid widening
 * app.ts's route surface for what is explicitly scoped as a foundation, not
 * a full feature.
 */
discoveredOrganizationsRouter.post("/b2c-contacts", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const body = createB2cProspectSchema.parse(req.body);

    // Tenant-scoped dedup for B2C contacts (no organization to scope
    // against) — see uq_discovered_contacts_tenant_normalized_email_b2c.
    const normalizedEmail = normalizeEmail(body.email);
    if (normalizedEmail) {
      const existing = await req.tenantDb!.query(
        `SELECT id, name, email FROM discovered_contacts
         WHERE tenant_id = $1 AND organization_id IS NULL AND normalized_email = $2
         LIMIT 1`,
        [req.tenantId, normalizedEmail],
      );
      if (existing.rowCount && existing.rowCount > 0) {
        res.status(200).json({ contact: existing.rows[0], duplicate: true });
        return;
      }
    }

    const normalizedPhone = body.phone ? normalizePhone(body.phone) : null;

    let verificationStatus = "unverified";
    let emailVerification: Record<string, unknown> = {};
    if (body.email) {
      const verification = await verifyEmail(body.email);
      verificationStatus = verification.verificationStatus;
      emailVerification = verification as unknown as Record<string, unknown>;
    }

    const result = await req.tenantDb!.query(
      `INSERT INTO discovered_contacts
         (tenant_id, project_id, organization_id, name, email, normalized_email, phone, contact_channel, verification_status, email_verification, source_url, source_confidence, prospect_type)
       VALUES ($1, $2, NULL, $3, $4, $5, $6, 'named_person', $7, $8::jsonb, $9, $10, 'b2c')
       RETURNING *`,
      [
        req.tenantId,
        projectId,
        body.name ?? null,
        body.email ?? null,
        normalizedEmail,
        normalizedPhone ?? body.phone ?? null,
        verificationStatus,
        JSON.stringify(emailVerification),
        body.sourceUrl ?? null,
        body.sourceConfidence ?? "unconfirmed",
      ],
    );

    res.status(201).json({ contact: result.rows[0], duplicate: false });
  } catch (err) {
    next(err);
  }
});

/** GET /discovered-organizations/b2c-contacts — lists this project's B2C
 * individual prospects (discovered_contacts.project_id, migration 726),
 * additionally filtered to organization_id IS NULL so a B2B contact never
 * leaks into this list. */
discoveredOrganizationsRouter.get("/b2c-contacts", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);

    const result = await req.tenantDb!.query(
      `SELECT * FROM discovered_contacts
       WHERE tenant_id = $1 AND project_id = $2 AND organization_id IS NULL AND prospect_type = 'b2c'
       ORDER BY created_at DESC LIMIT 500`,
      [req.tenantId, projectId],
    );
    res.json({ contacts: result.rows });
  } catch (err) {
    next(err);
  }
});

const decisionMakerSearchBodySchema = z
  .object({
    /** Named title groups (spec Phase 6 examples): "executive" | "sales" | "marketing" | "technology". Unknown names are ignored, never throw. */
    titleGroups: z.array(z.string()).max(10).optional(),
    /** Fully custom Apollo person_titles, merged with any titleGroups above. */
    jobTitles: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
    seniorities: z.array(z.string().trim().min(1).max(50)).max(10).optional(),
    departments: z.array(z.string().trim().min(1).max(50)).max(10).optional(),
    locations: z.array(z.string().trim().min(1).max(100)).max(10).optional(),
    companySizeRanges: z.array(z.string().trim().min(1).max(20)).max(10).optional(),
  })
  .default({});

/**
 * POST /discovered-organizations/:id/decision-makers
 *
 * Runs the decision-maker provider waterfall (decisionMakerProvider.ts)
 * fresh against this organization and upserts the result into
 * decision_maker_cache, returning the outcome. Useful both for re-running a
 * lookup on demand (e.g. a dashboard "Find decision-makers" button) and for
 * organizations created outside the discovery-source /run flow (e.g. the
 * manual-create route above), which never got an automatic lookup.
 *
 * Accepts an optional body letting the caller choose WHICH job titles
 * Apollo should search for this organization (spec Phase 6: "let the user
 * choose relevant titles based on the product being sold — do not search
 * only CEOs/directors for every product"). Before this, every call
 * silently used ApolloDecisionMakerProvider's own small-business-generic
 * default title list with no way to ask for e.g. CTO/VP Engineering for an
 * infra product or Sales Director for a CRM product — a real gap, now
 * closed. Omitting the body entirely preserves the exact prior behavior
 * (the provider's own default titles).
 */
discoveredOrganizationsRouter.post("/:id/decision-makers", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const organizationId = paramId(req, "id");
    await assertProjectInTenant(req, projectId);
    const organization = await loadOrganizationOr404(req, organizationId);
    if (organization.project_id !== projectId) throw Errors.notFound("Discovered organization not found");

    const body = decisionMakerSearchBodySchema.parse(req.body ?? {});
    const jobTitles = resolveDecisionMakerJobTitles({ titleGroups: body.titleGroups, jobTitles: body.jobTitles });
    const filters: ApolloDecisionMakerFilters = {
      jobTitles,
      seniorities: body.seniorities,
      departments: body.departments,
      locations: body.locations,
      companySizeRanges: body.companySizeRanges,
    };

    const cacheRow = await lookupAndCacheDecisionMakers(
      req,
      projectId,
      organizationId,
      organization.name as string,
      (organization.domain as string | null) ?? null,
      filters,
    );

    res.status(200).json({ decisionMakerLookup: cacheRow, filtersApplied: filters });
  } catch (err) {
    next(err);
  }
});

/** GET /discovered-organizations/decision-maker-title-groups — the named title groups available for the body above, for a dashboard checkbox UI. */
discoveredOrganizationsRouter.get("/decision-maker-title-groups", async (_req, res) => {
  res.json({ titleGroups: DECISION_MAKER_TITLE_GROUPS });
});

const contactChannelSchema = z.enum(["role_based", "named_person", "contact_form", "phone"]);

const createDiscoveredContactSchema = z
  .object({
    name: z.string().trim().min(1).max(300).optional(),
    roleTitle: z.string().trim().max(300).optional(),
    email: z.string().trim().max(320).optional(),
    phone: z.string().trim().max(50).optional(),
    contactChannel: contactChannelSchema,
    sourceUrl: z.string().trim().max(2000).optional(),
    sourceConfidence: sourceConfidenceSchema.optional(),
  })
  .refine((body) => Boolean(body.email || body.phone || body.name), {
    message: "At least one of email, phone, or name is required",
  });

/** POST /discovered-organizations/:id/contacts */
discoveredOrganizationsRouter.post("/:id/contacts", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const organizationId = paramId(req, "id");
    await assertProjectInTenant(req, projectId);
    const organization = await loadOrganizationOr404(req, organizationId);
    if (organization.project_id !== projectId) throw Errors.notFound("Discovered organization not found");

    const body = createDiscoveredContactSchema.parse(req.body);

    const duplicate = await findDuplicateContact(req.tenantDb!, organizationId, {
      email: body.email,
      name: body.name,
    });
    if (duplicate) {
      res.status(200).json({ contact: duplicate, duplicate: true });
      return;
    }

    const normalizedEmail = normalizeEmail(body.email);
    const normalizedPhone = body.phone ? normalizePhone(body.phone) : null;

    let verificationStatus = "unverified";
    let emailVerification: Record<string, unknown> = {};
    if (body.email) {
      const verification = await verifyEmail(body.email);
      verificationStatus = verification.verificationStatus;
      emailVerification = verification as unknown as Record<string, unknown>;
    }

    const result = await req.tenantDb!.query(
      `INSERT INTO discovered_contacts
         (tenant_id, project_id, organization_id, name, role_title, email, normalized_email, phone, contact_channel, verification_status, email_verification, source_url, source_confidence)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13)
       RETURNING *`,
      [
        req.tenantId,
        projectId,
        organizationId,
        body.name ?? null,
        body.roleTitle ?? null,
        body.email ?? null,
        normalizedEmail,
        normalizedPhone ?? body.phone ?? null,
        body.contactChannel,
        verificationStatus,
        JSON.stringify(emailVerification),
        body.sourceUrl ?? null,
        body.sourceConfidence ?? "unconfirmed",
      ],
    );

    res.status(201).json({ contact: result.rows[0], duplicate: false });
  } catch (err) {
    next(err);
  }
});

/** POST /discovered-organizations/:id/contacts/:contactId/verify */
discoveredOrganizationsRouter.post("/:id/contacts/:contactId/verify", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const organizationId = paramId(req, "id");
    const contactId = paramId(req, "contactId");
    await assertProjectInTenant(req, projectId);
    const organization = await loadOrganizationOr404(req, organizationId);
    if (organization.project_id !== projectId) throw Errors.notFound("Discovered organization not found");

    const contactResult = await req.tenantDb!.query(
      `SELECT * FROM discovered_contacts WHERE id = $1 AND organization_id = $2 AND tenant_id = $3`,
      [contactId, organizationId, req.tenantId],
    );
    if (contactResult.rowCount === 0) throw Errors.notFound("Discovered contact not found");
    const contact = contactResult.rows[0];

    if (!contact.email) {
      throw Errors.badRequest("Contact has no email to verify");
    }

    const verification = await verifyEmail(contact.email);

    const result = await req.tenantDb!.query(
      `UPDATE discovered_contacts
       SET verification_status = $1, email_verification = $2::jsonb
       WHERE id = $3
       RETURNING *`,
      [verification.verificationStatus, JSON.stringify(verification), contactId],
    );

    res.json({ contact: result.rows[0] });
  } catch (err) {
    next(err);
  }
});

const promoteToLeadSchema = z.object({
  discoveredContactId: z.string().uuid().optional(),
});

/**
 * Ranks discovered_contacts rows so "the best available contact" picks a
 * verified, named person over a role inbox over a contact-form-only org
 * over a bare phone number, newest-verified-first as a tiebreak. Exported
 * for unit testing without a DB round-trip.
 */
export function rankContactsForPromotion<
  T extends { verification_status: string; contact_channel: string; created_at: string | Date },
>(contacts: T[]): T[] {
  const verificationRank: Record<string, number> = { verified: 0, unverified: 1, role_based: 2, risky: 3, invalid: 4 };
  const channelRank: Record<string, number> = { named_person: 0, role_based: 1, contact_form: 2, phone: 3 };
  return [...contacts].sort((a, b) => {
    const v = (verificationRank[a.verification_status] ?? 9) - (verificationRank[b.verification_status] ?? 9);
    if (v !== 0) return v;
    const c = (channelRank[a.contact_channel] ?? 9) - (channelRank[b.contact_channel] ?? 9);
    if (c !== 0) return c;
    return new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
  });
}

/**
 * Core promote-to-lead logic, shared between the single-item route (below)
 * and the bulk-promote route (further below) so the bulk path is a real
 * per-item reuse of this exact logic in a loop, not a parallel
 * reimplementation that could silently drift from the single-item behavior.
 * Throws an HttpError (via Errors.*) on any validation/conflict failure —
 * callers decide whether that aborts the whole request (single-item route)
 * or is caught and recorded as one item's failure (bulk route).
 */
async function promoteOrganizationToLead(
  req: Request,
  projectId: string,
  organizationId: string,
  discoveredContactId?: string,
): Promise<{ lead: Record<string, unknown>; organization: Record<string, unknown> }> {
  const organization = await loadOrganizationOr404(req, organizationId);
  if (organization.project_id !== projectId) throw Errors.notFound("Discovered organization not found");

  if (organization.status !== "new") {
    throw Errors.conflict(
      `This organization has already been ${organization.status === "researched" ? "promoted to a lead" : organization.status} — it can only be promoted from status "new".`,
    );
  }

  // P0 fix (docs/NINE_STAGE_FULL_ASSESSMENT.md Report F #1 / docs/
  // PROSPECT_DISCOVERY_PRODUCTION_READINESS.md): this endpoint used to
  // insert a real, CRM-visible lead with NO qualification check at all —
  // the exact same strict 3-condition gate (verified company AND relevant
  // decision-maker AND usable verified contact) already enforced at
  // sequence enrollment/send-time (leadQualification.ts) was never applied
  // at the one boundary that actually matters: the moment an unverified
  // discovery candidate becomes a visible CRM lead. Reusing
  // checkLeadQualificationGate here — the same shared evaluator, not a
  // reimplementation — means a fresh/disqualified organization cannot be
  // promoted through this or any other code path without passing the exact
  // same real, persisted-evidence check. Server-side only: no client-
  // supplied "qualified" flag is ever trusted.
  const qualificationGate = await checkLeadQualificationGate(req.tenantDb!, req.tenantId!, {
    discoveredOrganizationId: organizationId,
  });
  if (!qualificationGate.qualified) {
    throw Errors.badRequest(
      `This organization has not passed the required qualification checks and cannot be promoted to a lead: ${qualificationGate.reasons.join(" ")}`,
    );
  }

  let contact: Record<string, unknown> | null = null;
  if (discoveredContactId) {
    const specific = await req.tenantDb!.query(
      `SELECT * FROM discovered_contacts WHERE id = $1 AND organization_id = $2 AND tenant_id = $3`,
      [discoveredContactId, organizationId, req.tenantId],
    );
    if (specific.rowCount === 0) throw Errors.badRequest("discoveredContactId does not belong to this organization");
    contact = specific.rows[0];
  } else {
    const contactsResult = await req.tenantDb!.query(
      `SELECT * FROM discovered_contacts WHERE organization_id = $1 AND tenant_id = $2`,
      [organizationId, req.tenantId],
    );
    const ranked = rankContactsForPromotion(
      contactsResult.rows as { verification_status: string; contact_channel: string; created_at: string }[],
    );
    contact = ranked[0] ?? null;
  }

  const leadName = (contact?.name as string | undefined) ?? (organization.name as string);
  const leadEmail = (contact?.email as string | undefined) ?? undefined;

  // Gap closed (same P0 item): this used to be a raw INSERT INTO leads,
  // entirely bypassing the single shared ingestion path (leadIngestion.ts)
  // every other lead source (public widget, website tracker, etc.) already
  // goes through — so a discovery-sourced lead never fired `lead_captured`,
  // never got a usage-event count, never synced to Chatwoot, and never
  // triggered any event-driven marketing-automation workflow. Routing
  // through ingestLead() closes that cross-stage gap (5 -> 6) for real,
  // not just at the DB-row level.
  const ingested = await ingestLead({
    client: req.tenantDb!,
    tenantId: req.tenantId!,
    projectId,
    input: {
      name: leadName,
      email: leadEmail,
      company: (organization.domain as string | undefined) ?? (organization.name as string),
      message: contact?.role_title ? `Role: ${contact.role_title}` : undefined,
      customFields: {
        discoveredOrganizationId: organizationId,
        discoveredContactId: contact?.id ?? null,
        discoverySourceId: organization.discovery_source_id ?? null,
        sourceUrl: organization.source_url,
      },
    },
    source: "discovery",
    origin: organization.source_url as string | null,
  });

  const leadResult = await req.tenantDb!.query(
    `SELECT id, tenant_id, project_id, name, email, company, message, custom_fields, source, status, origin, created_at
     FROM leads WHERE id = $1 AND tenant_id = $2`,
    [ingested.id, req.tenantId],
  );
  const lead = leadResult.rows[0];

  const updatedOrg = await req.tenantDb!.query(
    `UPDATE discovered_organizations SET status = 'researched' WHERE id = $1 AND tenant_id = $2 RETURNING *`,
    [organizationId, req.tenantId],
  );

  await req.tenantDb!.query(
    `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
     VALUES ($1, 'user', $2, 'lead.promoted_from_discovery', 'lead', $3, $4::jsonb)`,
    [
      req.tenantId,
      req.userId,
      lead.id,
      JSON.stringify({ discoveredOrganizationId: organizationId, discoveredContactId: contact?.id ?? null }),
    ],
  );

  // Prospect Intelligence Pipeline sprint fix: qualified_leads.promoted_lead_id/
  // promoted_at/status='promoted' were confirmed by this sprint's own audit
  // to be dead columns — nothing in this codebase ever wrote them, so a
  // qualified_leads row and the actual promote-to-lead action were two
  // disconnected systems (evaluating an organization as "qualified" had zero
  // effect on promotion, and promoting didn't update qualified_leads at all).
  // This UPDATE...WHERE EXISTS only touches a row if one already exists for
  // this organization (an organization can be promoted without ever having
  // been run through qualified-leads/evaluate — that's still allowed, same
  // as before); it never INSERTs one, since a promotion alone doesn't
  // constitute a qualification evaluation.
  await req.tenantDb!.query(
    `UPDATE qualified_leads SET status = 'promoted', promoted_lead_id = $1, promoted_at = now()
     WHERE organization_id = $2 AND tenant_id = $3`,
    [lead.id, organizationId, req.tenantId],
  );

  return { lead, organization: updatedOrg.rows[0] };
}

/**
 * POST /discovered-organizations/:id/promote-to-lead
 *
 * Creates a real row in the existing `leads` table (packages/db/migrations
 * 015_create_leads.sql / 030_add_discovery_lead_source.sql) from a
 * discovered organization + its best available contact, source='discovery',
 * and a real audit_events row — then marks the discovered_organizations row
 * 'researched' so the same organization can't be silently double-promoted.
 */
discoveredOrganizationsRouter.post("/:id/promote-to-lead", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const organizationId = paramId(req, "id");
    await assertProjectInTenant(req, projectId);
    const body = promoteToLeadSchema.parse(req.body ?? {});

    const { lead, organization } = await promoteOrganizationToLead(
      req,
      projectId,
      organizationId,
      body.discoveredContactId,
    );

    res.status(201).json({ lead, organization });
  } catch (err) {
    next(err);
  }
});

const bulkPromoteToLeadSchema = z.object({
  items: z
    .array(
      z.object({
        organizationId: z.string().uuid(),
        discoveredContactId: z.string().uuid().optional(),
      }),
    )
    .min(1)
    .max(200),
});

interface BulkPromoteItemResult {
  organizationId: string;
  success: boolean;
  leadId?: string;
  error?: string;
}

/**
 * POST /discovered-organizations/bulk-promote
 *
 * Bulk prospect review -> CRM import: the dashboard's multi-select
 * "promote selected organizations" action. Reuses promoteOrganizationToLead's
 * exact logic per item, in a loop — the same validation, best-available-
 * contact ranking, lead insert, org status update, and audit-event write the
 * single-item route above performs, just repeated once per selected
 * organization.
 *
 * Deliberately best-effort per item, NOT one wrapped transaction: a batch of
 * 50 selected organizations where one has already been promoted (409) or
 * belongs to a different project (404) should still promote the other 49 —
 * wrapping the whole batch in one transaction would mean a single bad item
 * silently rolls back every other item's real, otherwise-successful
 * promotion, which is a worse and more confusing outcome for a human doing a
 * bulk review pass than an honest per-item result list. Every item's
 * individual DB writes (lead insert, org status update, audit event) are
 * still atomic on their own via promoteOrganizationToLead's sequential
 * awaits against the one request-scoped client.
 *
 * Never throws for an individual item's failure — each item gets its own
 * `{ organizationId, success, leadId? | error? }` entry in the response, so
 * the caller can honestly show "47 promoted, 3 failed: <reasons>" rather
 * than either a fabricated all-success or an all-or-nothing 4xx/5xx that
 * hides which 47 actually worked.
 */
discoveredOrganizationsRouter.post("/bulk-promote", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const body = bulkPromoteToLeadSchema.parse(req.body);

    const results: BulkPromoteItemResult[] = [];
    for (const item of body.items) {
      try {
        const { lead } = await promoteOrganizationToLead(req, projectId, item.organizationId, item.discoveredContactId);
        results.push({ organizationId: item.organizationId, success: true, leadId: lead.id as string });
      } catch (err) {
        const message = err instanceof Error ? err.message : "Could not promote this organization to a lead.";
        results.push({ organizationId: item.organizationId, success: false, error: message });
      }
    }

    const succeeded = results.filter((r) => r.success).length;
    res.status(200).json({
      results,
      succeeded,
      failed: results.length - succeeded,
    });
  } catch (err) {
    next(err);
  }
});
