import { Router, type Request } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { requireTenantMembership } from "../middleware/tenant.js";
import { Errors } from "../lib/httpError.js";
import {
  scanForBuyingIntentSignals,
  ALL_CATEGORIES,
  type BuyingIntentCategory,
} from "../lib/buyingIntentSignals.js";

/**
 * Buying Intent Intelligence routes (spec Phase 4).
 *
 * Mounted at:
 *   /api/v1/tenants/:tenantId/projects/:projectId/buying-intent-signals
 *
 * Same auth/tenant-membership/mergeParams convention as discovery.ts's
 * discoveredOrganizationsRouter. `POST /scan` is read-search-then-persist:
 * it runs real searches via buyingIntentSignals.ts (which itself goes
 * through the existing searchProviderManager.ts abstraction) and inserts
 * only NEW signals (deduped by source URL) into buying_intent_signals;
 * `GET /` lists what's stored; `PATCH /:id/verification` is the manual
 * human-review action the spec requires before anything here is treated as
 * confirmed ("never claim a named person is interested without reliable
 * evidence" — classification here is company-level and deterministic, but
 * a human still marks a signal user_verified/dismissed before it drives any
 * downstream action like outreach).
 */
export const buyingIntentSignalsRouter = Router({ mergeParams: true });
buyingIntentSignalsRouter.use(requireAuth, requireTenantMembership);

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

const categoryEnum = z.enum(ALL_CATEGORIES as [BuyingIntentCategory, ...BuyingIntentCategory[]]);

const scanBodySchema = z.object({
  organizationId: z.string().uuid().optional(),
  industry: z.string().trim().max(200).optional(),
  productCategory: z.string().trim().max(200).optional(),
  keywords: z.array(z.string().trim().max(200)).max(10).optional(),
  categories: z.array(categoryEnum).min(1).max(ALL_CATEGORIES.length).optional(),
});

/**
 * POST /scan
 *
 * Runs a real buying-intent search (scoped to one organization when
 * `organizationId` is supplied, otherwise a general ICP-wide scan) and
 * persists any NEW signal (deduped by tenant+project+source_url — a re-run
 * simply skips signals already on file rather than erroring or
 * duplicating). Returns both the newly created rows and the full raw scan
 * outcome (queries run, provider attempts, every classified candidate —
 * including "unverified" ones that were still skipped from persistence, see
 * below) so the caller can see exactly what was searched and why a signal
 * was or wasn't kept.
 */
buyingIntentSignalsRouter.post("/scan", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const body = scanBodySchema.parse(req.body ?? {});

    let companyName: string | null = null;
    if (body.organizationId) {
      const org = await loadOrganizationOr404(req, body.organizationId);
      if (org.project_id !== projectId) throw Errors.notFound("Discovered organization not found");
      companyName = org.name as string;
    }

    const scan = await scanForBuyingIntentSignals({
      companyName,
      industry: body.industry ?? null,
      productCategory: body.productCategory ?? null,
      keywords: body.keywords ?? [],
      categories: body.categories,
    });

    const created: Record<string, unknown>[] = [];
    // Only persist signals the deterministic classifier found actual
    // evidence for — "unverified" candidates are still returned in
    // `scan.signals` for visibility but are not written to the table,
    // keeping buying_intent_signals a store of genuinely-evidenced signals
    // rather than every raw search hit.
    const toPersist = scan.signals.filter((s) => s.classification !== "unverified");

    for (const signal of toPersist) {
      const result = await req.tenantDb!.query(
        `INSERT INTO buying_intent_signals
           (tenant_id, project_id, organization_id, company_name_hint, signal_category, intent_classification,
            confidence_score, source_url, source_provider, query_used, published_at, evidence_excerpt,
            relevance_explanation, matched_keywords)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb)
         ON CONFLICT (tenant_id, project_id, source_url) DO NOTHING
         RETURNING *`,
        [
          req.tenantId,
          projectId,
          body.organizationId ?? null,
          companyName,
          signal.category,
          signal.classification,
          signal.confidenceScore,
          signal.sourceUrl,
          signal.sourceProvider,
          signal.queryUsed,
          signal.publishedAt,
          signal.evidenceExcerpt,
          signal.relevanceExplanation,
          JSON.stringify(signal.matchedKeywords),
        ],
      );
      if (result.rowCount && result.rowCount > 0) created.push(result.rows[0]);
    }

    res.status(200).json({
      configured: scan.configured,
      message: scan.message,
      queriesRun: scan.queriesRun,
      providerAttempts: scan.providerAttempts,
      candidatesFound: scan.signals.length,
      signalsPersisted: created.length,
      signals: created,
    });
  } catch (err) {
    next(err);
  }
});

const listQuerySchema = z.object({
  organizationId: z.string().uuid().optional(),
  category: categoryEnum.optional(),
  classification: z.enum(["strong", "moderate", "weak", "unverified"]).optional(),
  verificationStatus: z.enum(["unverified", "user_verified", "dismissed"]).optional(),
});

/** GET / — list stored signals for this project, optionally filtered. */
buyingIntentSignalsRouter.get("/", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const q = listQuerySchema.parse(req.query);

    const conditions = ["tenant_id = $1", "project_id = $2"];
    const params: unknown[] = [req.tenantId, projectId];

    if (q.organizationId) {
      params.push(q.organizationId);
      conditions.push(`organization_id = $${params.length}`);
    }
    if (q.category) {
      params.push(q.category);
      conditions.push(`signal_category = $${params.length}`);
    }
    if (q.classification) {
      params.push(q.classification);
      conditions.push(`intent_classification = $${params.length}`);
    }
    if (q.verificationStatus) {
      params.push(q.verificationStatus);
      conditions.push(`verification_status = $${params.length}`);
    }

    const result = await req.tenantDb!.query(
      `SELECT * FROM buying_intent_signals WHERE ${conditions.join(" AND ")} ORDER BY discovered_at DESC LIMIT 200`,
      params,
    );
    res.json({ signals: result.rows });
  } catch (err) {
    next(err);
  }
});

const verificationBodySchema = z.object({
  verificationStatus: z.enum(["user_verified", "dismissed"]),
});

/**
 * PATCH /:id/verification — the manual human-review action: a user marks a
 * stored signal as user_verified (genuinely reviewed and trusted) or
 * dismissed (reviewed and rejected as not actually relevant). Never set
 * automatically.
 */
buyingIntentSignalsRouter.patch("/:id/verification", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const id = paramId(req, "id");
    await assertProjectInTenant(req, projectId);
    const body = verificationBodySchema.parse(req.body);

    const result = await req.tenantDb!.query(
      `UPDATE buying_intent_signals
       SET verification_status = $1, verified_by = $2, verified_at = now()
       WHERE id = $3 AND tenant_id = $4 AND project_id = $5
       RETURNING *`,
      [body.verificationStatus, req.userId ?? null, id, req.tenantId, projectId],
    );
    if (result.rowCount === 0) throw Errors.notFound("Buying-intent signal not found");
    res.json({ signal: result.rows[0] });
  } catch (err) {
    next(err);
  }
});
