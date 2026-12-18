import { Router, type Request } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { requireTenantMembership } from "../middleware/tenant.js";
import { Errors } from "../lib/httpError.js";

/**
 * Lead Intelligence overview/company-list/company-detail: a project-scoped
 * layer in front of the EXISTING per-lead intelligence endpoints
 * (routes/leadIntelligence.ts, mounted at
 * .../leads/:leadId/intelligence/{explain,enrich,icp-match,buying-signals}).
 * Nothing here recomputes a score, runs enrichment, or writes anything —
 * every endpoint here is a read-only aggregation over tables that already
 * exist (leads, discovered_organizations, discovery_sources, lead_scores,
 * company_enrichment, icp_match_scores, icp_profiles, buying_signals,
 * discovered_contacts, contacts), added so the dashboard can show a company
 * list and a company detail view WITHOUT requiring the customer to type a
 * lead's internal UUID — see docs/DECISIONS.md's "Lead Intelligence
 * redesign" entry for why.
 *
 * A "company", for this feature, is a `leads` row — the one entity every
 * other intelligence table already keys off (lead_scores.lead_id,
 * company_enrichment.lead_id, icp_match_scores.lead_id,
 * buying_signals.lead_id). A discovered_organizations row that has NOT yet
 * been promoted to a lead (routes/discovery.ts's /promote-to-lead) has no
 * lead_id yet and so cannot appear here — that's the existing Prospect
 * Discovery workspace's job, not duplicated here (see the "no leads
 * promoted yet" empty state in the frontend).
 *
 * Mounted at:
 *   /api/v1/tenants/:tenantId/projects/:projectId/lead-intelligence
 */
export const leadIntelligenceOverviewRouter = Router({ mergeParams: true });
leadIntelligenceOverviewRouter.use(requireAuth, requireTenantMembership);

/** 0-100 is the real, existing icp_match_scores.match_score range (082_create_icp_match_scores.sql)
 * — these labels/thresholds are a presentation-only classification, never a new stored value. */
export function classifyIcpFit(score: number | null): "strong" | "potential" | "weak" | "poor" | null {
  if (score === null) return null;
  if (score >= 80) return "strong";
  if (score >= 60) return "potential";
  if (score >= 40) return "weak";
  return "poor";
}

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

/**
 * GET /overview — real KPIs for the Lead Intelligence summary cards.
 * Placed before any parameterized sub-route so it can never be shadowed.
 */
leadIntelligenceOverviewRouter.get("/overview", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const tenantId = req.tenantId as string;

    const [analyzedResult, strongIcpResult, signalsResult, contactsResult] = await Promise.all([
      req.tenantDb!.query<{ count: string }>(
        `SELECT count(DISTINCT l.id)::int AS count
         FROM leads l
         LEFT JOIN company_enrichment ce ON ce.lead_id = l.id
         LEFT JOIN icp_match_scores ims ON ims.lead_id = l.id
         LEFT JOIN buying_signals bs ON bs.lead_id = l.id
         WHERE l.tenant_id = $1 AND l.project_id = $2
           AND (ce.id IS NOT NULL OR ims.id IS NOT NULL OR bs.id IS NOT NULL)`,
        [tenantId, projectId],
      ),
      req.tenantDb!.query<{ count: string }>(
        `SELECT count(*)::int AS count FROM (
           SELECT lead_id FROM icp_match_scores WHERE tenant_id = $1 AND project_id = $2
           GROUP BY lead_id HAVING max(match_score) >= 80
         ) t`,
        [tenantId, projectId],
      ),
      req.tenantDb!.query<{ count: string }>(
        `SELECT count(DISTINCT lead_id)::int AS count FROM buying_signals
         WHERE tenant_id = $1 AND project_id = $2 AND lead_id IS NOT NULL`,
        [tenantId, projectId],
      ),
      req.tenantDb!.query<{ discovered: string; crm: string }>(
        `SELECT
           (SELECT count(*)::int FROM discovered_contacts dc
              JOIN discovered_organizations o ON o.id = dc.organization_id
            WHERE o.tenant_id = $1 AND o.project_id = $2) AS discovered,
           (SELECT count(*)::int FROM contacts c
            WHERE c.tenant_id = $1 AND c.project_id = $2 AND c.lead_id IS NOT NULL) AS crm`,
        [tenantId, projectId],
      ),
    ]);

    res.json({
      totalCompaniesAnalyzed: Number(analyzedResult.rows[0].count),
      strongIcpMatches: Number(strongIcpResult.rows[0].count),
      companiesWithBuyingSignals: Number(signalsResult.rows[0].count),
      decisionMakersIdentified:
        Number(contactsResult.rows[0].discovered) + Number(contactsResult.rows[0].crm),
    });
  } catch (err) {
    next(err);
  }
});

const listQuerySchema = z.object({
  q: z.string().trim().min(1).max(200).optional(),
  industry: z.string().trim().min(1).max(200).optional(),
  icpProfileId: z.string().uuid().optional(),
  minScore: z.coerce.number().min(0).max(100).optional(),
  hasBuyingSignal: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === "true")),
  sort: z.enum(["fit_score", "recent"]).optional().default("fit_score"),
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).optional().default(25),
});

/**
 * GET /companies — the company list. One row per `leads` row in this
 * project (every lead is a "company" candidate, whether it came from
 * Prospect Discovery, the public widget, or manual entry), left-joined to
 * whatever real intelligence data already exists for it. A lead with none
 * of that data yet still appears (status "not yet analyzed"), since it's
 * still a real company the customer can act on — the UI, not this query,
 * decides how to label that.
 */
leadIntelligenceOverviewRouter.get("/companies", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const tenantId = req.tenantId as string;
    const query = listQuerySchema.parse(req.query);

    const conditions = ["l.tenant_id = $1", "l.project_id = $2"];
    const values: unknown[] = [tenantId, projectId];

    if (query.q) {
      values.push(`%${query.q}%`);
      conditions.push(
        `(l.company ILIKE $${values.length} OR l.name ILIKE $${values.length} OR o.domain ILIKE $${values.length})`,
      );
    }
    if (query.industry) {
      values.push(query.industry);
      conditions.push(`ds.config ->> 'industry' = $${values.length}`);
    }
    if (query.icpProfileId) {
      values.push(query.icpProfileId);
      conditions.push(`bi.icp_profile_id = $${values.length}`);
    }
    if (query.minScore !== undefined) {
      values.push(query.minScore);
      conditions.push(`bi.match_score >= $${values.length}`);
    }
    if (query.hasBuyingSignal !== undefined) {
      conditions.push(query.hasBuyingSignal ? `COALESCE(sc.cnt, 0) > 0` : `COALESCE(sc.cnt, 0) = 0`);
    }

    const orderBy = query.sort === "recent" ? "l.created_at DESC" : "bi.match_score DESC NULLS LAST, l.created_at DESC";
    const limit = query.pageSize;
    const offset = (query.page - 1) * query.pageSize;
    values.push(limit, offset);

    // best_icp: one row per lead, its single highest-scoring ICP match
    // (DISTINCT ON ... ORDER BY match_score DESC) — never averaged or
    // combined across profiles, since "which ICP does this company best
    // resemble" is the real question, not a blended score.
    const result = await req.tenantDb!.query(
      `WITH best_icp AS (
         SELECT DISTINCT ON (ims.lead_id) ims.lead_id, ims.icp_profile_id, ims.match_score, ims.computed_at, icp.name AS icp_profile_name
         FROM icp_match_scores ims
         JOIN icp_profiles icp ON icp.id = ims.icp_profile_id
         WHERE ims.tenant_id = $1 AND ims.project_id = $2
         ORDER BY ims.lead_id, ims.match_score DESC
       ),
       signal_counts AS (
         SELECT lead_id, count(*)::int AS cnt, max(detected_at) AS last_detected_at
         FROM buying_signals
         WHERE tenant_id = $1 AND project_id = $2 AND lead_id IS NOT NULL
         GROUP BY lead_id
       ),
       contact_counts AS (
         SELECT l.id AS lead_id,
                COALESCE((SELECT count(*) FROM discovered_contacts dc WHERE dc.organization_id = o.id), 0)
                  + COALESCE((SELECT count(*) FROM contacts c WHERE c.lead_id = l.id), 0) AS cnt
         FROM leads l
         LEFT JOIN discovered_organizations o ON o.tenant_id = l.tenant_id
           AND o.id::text = l.custom_fields ->> 'discoveredOrganizationId'
         WHERE l.tenant_id = $1 AND l.project_id = $2
       )
       SELECT l.id AS lead_id, l.name AS lead_name, l.email, l.company, l.source, l.status,
              l.created_at AS lead_created_at,
              o.id AS organization_id, o.name AS organization_name, o.domain, o.discovered_at,
              ds.config ->> 'industry' AS industry,
              ds.config ->> 'geography' AS geography,
              ls.total_score AS rubric_score,
              ce.enriched_at,
              ce.source_confidence,
              bi.match_score AS best_icp_score,
              bi.icp_profile_name AS best_icp_profile_name,
              bi.computed_at AS icp_computed_at,
              COALESCE(sc.cnt, 0) AS buying_signal_count,
              sc.last_detected_at,
              COALESCE(cc.cnt, 0) AS contact_count
       FROM leads l
       LEFT JOIN discovered_organizations o ON o.tenant_id = l.tenant_id
         AND o.id::text = l.custom_fields ->> 'discoveredOrganizationId'
       LEFT JOIN discovery_sources ds ON ds.id = o.discovery_source_id
       LEFT JOIN lead_scores ls ON ls.lead_id = l.id
       LEFT JOIN company_enrichment ce ON ce.lead_id = l.id
       LEFT JOIN best_icp bi ON bi.lead_id = l.id
       LEFT JOIN signal_counts sc ON sc.lead_id = l.id
       LEFT JOIN contact_counts cc ON cc.lead_id = l.id
       WHERE ${conditions.join(" AND ")}
       ORDER BY ${orderBy}
       LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values,
    );

    const countResult = await req.tenantDb!.query<{ count: string }>(
      `WITH best_icp AS (
         SELECT DISTINCT ON (ims.lead_id) ims.lead_id, ims.icp_profile_id, ims.match_score
         FROM icp_match_scores ims
         WHERE ims.tenant_id = $1 AND ims.project_id = $2
         ORDER BY ims.lead_id, ims.match_score DESC
       ),
       signal_counts AS (
         SELECT lead_id, count(*)::int AS cnt FROM buying_signals
         WHERE tenant_id = $1 AND project_id = $2 AND lead_id IS NOT NULL GROUP BY lead_id
       )
       SELECT count(*)::int AS count
       FROM leads l
       LEFT JOIN discovered_organizations o ON o.tenant_id = l.tenant_id
         AND o.id::text = l.custom_fields ->> 'discoveredOrganizationId'
       LEFT JOIN discovery_sources ds ON ds.id = o.discovery_source_id
       LEFT JOIN best_icp bi ON bi.lead_id = l.id
       LEFT JOIN signal_counts sc ON sc.lead_id = l.id
       WHERE ${conditions.join(" AND ")}`,
      values.slice(0, values.length - 2),
    );

    const companies = result.rows.map((row) => ({
      leadId: row.lead_id,
      name: row.company || row.organization_name || row.lead_name || "Unnamed company",
      domain: row.domain ?? null,
      email: row.email ?? null,
      source: row.source,
      status: row.status,
      industry: row.industry ?? null,
      geography: row.geography ?? null,
      discoveredAt: row.discovered_at ?? row.lead_created_at,
      rubricScore: row.rubric_score !== null ? Number(row.rubric_score) : null,
      bestIcpMatch:
        row.best_icp_score !== null
          ? {
              score: Number(row.best_icp_score),
              classification: classifyIcpFit(Number(row.best_icp_score)),
              icpProfileName: row.best_icp_profile_name,
            }
          : null,
      buyingSignalCount: Number(row.buying_signal_count),
      contactCount: Number(row.contact_count),
      lastAnalyzedAt:
        [row.enriched_at, row.icp_computed_at, row.last_detected_at].filter(Boolean).sort().at(-1) ?? null,
      sourceConfidence: row.source_confidence ?? null,
    }));

    res.json({
      companies,
      page: query.page,
      pageSize: query.pageSize,
      total: Number(countResult.rows[0].count),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /companies/:leadId — company overview fields + decision-maker
 * contacts for one lead. Deliberately does NOT repeat rubric score / ICP
 * matches / buying signals / enrichment firmographics — those are already
 * served by the existing GET .../leads/:leadId/intelligence/explain, which
 * the frontend calls alongside this one. This endpoint only adds what
 * /explain doesn't have: the linked discovered_organizations row, its
 * discovery source, and the real decision-maker contacts (both
 * Prospect-Discovery-sourced and CRM-entered).
 */
leadIntelligenceOverviewRouter.get("/companies/:leadId", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const leadId = paramId(req, "leadId");
    await assertProjectInTenant(req, projectId);
    const tenantId = req.tenantId as string;

    const leadResult = await req.tenantDb!.query(
      `SELECT * FROM leads WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
      [leadId, tenantId, projectId],
    );
    if (leadResult.rowCount === 0) throw Errors.notFound("Company not found");
    const lead = leadResult.rows[0];

    const orgId = (lead.custom_fields as Record<string, unknown> | null)?.["discoveredOrganizationId"];

    const [orgResult, crmContactsResult] = await Promise.all([
      typeof orgId === "string"
        ? req.tenantDb!.query(
            `SELECT o.*, ds.connector_type, ds.name AS discovery_source_name, ds.config AS discovery_source_config
             FROM discovered_organizations o
             LEFT JOIN discovery_sources ds ON ds.id = o.discovery_source_id
             WHERE o.id = $1 AND o.tenant_id = $2`,
            [orgId, tenantId],
          )
        : Promise.resolve({ rows: [] as Record<string, unknown>[] }),
      req.tenantDb!.query(
        `SELECT id, name, title, email, phone, created_at FROM contacts
         WHERE tenant_id = $1 AND project_id = $2 AND lead_id = $3 ORDER BY created_at ASC`,
        [tenantId, projectId, leadId],
      ),
    ]);

    const organization = orgResult.rows[0] ?? null;

    const discoveredContactsResult = organization
      ? await req.tenantDb!.query(
          `SELECT id, name, role_title, email, phone, contact_channel, verification_status, source_url, created_at
           FROM discovered_contacts WHERE organization_id = $1 AND tenant_id = $2 ORDER BY created_at ASC`,
          [organization.id, tenantId],
        )
      : { rows: [] as Record<string, unknown>[] };

    res.json({
      lead: {
        id: lead.id,
        name: lead.name,
        email: lead.email,
        company: lead.company,
        source: lead.source,
        status: lead.status,
        createdAt: lead.created_at,
      },
      organization: organization
        ? {
            id: organization.id,
            name: organization.name,
            domain: organization.domain,
            sourceUrl: organization.source_url,
            discoveredAt: organization.discovered_at,
            status: organization.status,
            rawMetadata: organization.raw_metadata,
            discoverySource: organization.connector_type
              ? {
                  connectorType: organization.connector_type,
                  name: organization.discovery_source_name,
                  industry: (organization.discovery_source_config as Record<string, unknown> | null)?.["industry"] ?? null,
                  geography: (organization.discovery_source_config as Record<string, unknown> | null)?.["geography"] ?? null,
                }
              : null,
          }
        : null,
      contacts: {
        discovered: discoveredContactsResult.rows,
        crm: crmContactsResult.rows,
      },
    });
  } catch (err) {
    next(err);
  }
});

export default leadIntelligenceOverviewRouter;
