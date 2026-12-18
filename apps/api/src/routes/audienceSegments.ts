import { Router, type Request } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { requireTenantMembership } from "../middleware/tenant.js";
import { Errors } from "../lib/httpError.js";
import { runOptional } from "../lib/pgOptional.js";
import { SEGMENT_KEYS, recomputeAudienceSegments, type SegmentKey } from "../lib/audienceSegments.js";

/**
 * Audience Segments (spec section 6). Mounted project-scoped:
 *   /api/v1/tenants/:tenantId/projects/:projectId/audience-segments
 *
 * POST /recompute is the one write endpoint — it diffs a freshly-computed
 * membership set (apps/api/src/lib/audienceSegments.ts) against the
 * persisted rows: new matches are inserted (and, for a 'lead' entity, fire
 * a real "segment_joined" workflow event — the spec's "segment changed"
 * trigger), rows no longer matching are deleted, unchanged rows have their
 * reason/evidence refreshed in place. Nothing is ever recomputed
 * automatically on a GET — a GET is always a cheap read of whatever was
 * last persisted.
 */
export const audienceSegmentsRouter = Router({ mergeParams: true });
audienceSegmentsRouter.use(requireAuth, requireTenantMembership);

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

interface MembershipRow {
  id: string;
  segment_key: SegmentKey;
  entity_type: "lead" | "visitor";
  entity_id: string;
  reason: string;
  evidence: Record<string, unknown>;
  first_joined_at: string;
  last_computed_at: string;
}

/** GET / — every segment's current real member count, from whatever was last persisted (never recomputed here). */
audienceSegmentsRouter.get("/", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);

    const result = await runOptional<{ segment_key: SegmentKey; count: number; last_computed_at: string | null }>(
      req.tenantDb!,
      `SELECT segment_key, count(*)::int AS count, max(last_computed_at) AS last_computed_at
       FROM audience_segment_memberships WHERE tenant_id = $1 AND project_id = $2
       GROUP BY segment_key`,
      [req.tenantId, projectId],
      "audience_segment_memberships",
    );
    const byKey = new Map((result.degraded ? [] : result.rows).map((r) => [r.segment_key, r]));

    const segments = SEGMENT_KEYS.map((key) => ({
      segmentKey: key,
      memberCount: byKey.get(key)?.count ?? 0,
      lastComputedAt: byKey.get(key)?.last_computed_at ?? null,
    }));

    res.json({ segments });
  } catch (err) {
    next(err);
  }
});

/** GET /:segmentKey/members — the real members currently in one segment, each with its own evidence-grounded reason. */
audienceSegmentsRouter.get("/:segmentKey/members", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const segmentKey = req.params.segmentKey as string;
    if (!(SEGMENT_KEYS as string[]).includes(segmentKey)) {
      throw Errors.badRequest(`Unknown segment: ${segmentKey}`);
    }

    const result = await runOptional<MembershipRow>(
      req.tenantDb!,
      `SELECT id, segment_key, entity_type, entity_id, reason, evidence, first_joined_at, last_computed_at
       FROM audience_segment_memberships
       WHERE tenant_id = $1 AND project_id = $2 AND segment_key = $3
       ORDER BY first_joined_at DESC`,
      [req.tenantId, projectId, segmentKey],
      "audience_segment_memberships",
    );

    res.json({ members: result.degraded ? [] : result.rows });
  } catch (err) {
    next(err);
  }
});

/** POST /recompute — recomputes every segment from real, current data and persists the diff. */
audienceSegmentsRouter.post("/recompute", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const tenantDb = req.tenantDb!;

    const summary = await recomputeAudienceSegments(tenantDb, req.tenantId as string, projectId);

    await tenantDb.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'audience_segments.recompute', 'project', $3, $4::jsonb)`,
      [req.tenantId, req.userId, projectId, JSON.stringify({ summary })],
    );

    res.status(200).json({ summary });
  } catch (err) {
    next(err);
  }
});
