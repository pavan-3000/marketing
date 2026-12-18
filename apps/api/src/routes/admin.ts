import { Router } from "express";
import { z } from "zod";
import type { PoolClient } from "pg";
import { pool } from "../db/pool.js";
import { requireAuth } from "../middleware/auth.js";
import { requirePlatformAdmin } from "../middleware/tenant.js";
import { Errors } from "../lib/httpError.js";
import { logger } from "../lib/logger.js";

/**
 * Platform-admin "root" routes — only reachable by a caller whose own email
 * is in env.PLATFORM_ADMIN_EMAILS (see middleware/tenant.ts's
 * requirePlatformAdmin and config/env.ts's doc comment). Genuinely
 * cross-tenant: every other route in this app is scoped to one :tenantId
 * via requireTenantMembership, which forces a per-request
 * app.current_tenant_id context.
 *
 * `tenants` and `memberships` DO carry a tenant-isolation RLS policy (an
 * earlier version of this file's comment claimed otherwise — wrong, and a
 * real bug: every query here silently returned/joined zero rows for a
 * platform admin with no memberships row of their own, confirmed live:
 * GET /tenants returned 0 against 89 real tenants). Fixed by migration
 * 712_platform_admin_rls_bypass.sql, which adds a narrow
 * `app.is_platform_admin = 'true'` OR-branch to exactly those two
 * policies — set only here, tx-local, only after requirePlatformAdmin's
 * real email+DB check has already passed. `users` genuinely has no RLS
 * (003_create_users.sql), so it needs no such flag.
 *
 * Every query in this file goes through withAdminContext() below so that
 * flag (and, where a single target tenant exists, app.current_tenant_id
 * too — satisfying audit_events' own unmodified RLS policy for the write
 * routes) is always set before touching the database. A bare `pool.query`
 * here would silently see/affect nothing for any tenant/membership the
 * caller doesn't already belong to, exactly like the bug this replaced.
 *
 * The GETs are read-only. The two status-change routes below are this
 * platform's only "delete" for a tenant or a user — deliberately a
 * reversible status flip (tenants.status: active/suspended/archived,
 * users.status: active/invited/disabled — see 001/003_create_*.sql's own
 * CHECK constraints), never a hard DELETE FROM. A real hard delete would
 * CASCADE through every table referencing tenant_id/user_id — every lead,
 * deal, campaign, message, audit event a tenant or user ever touched —
 * with no way back. Nothing in this codebase has ever had that capability,
 * and introducing it is a bigger, separate decision than "can an admin
 * deactivate a tenant/user" — this keeps the same safety posture as every
 * other "delete" concept already in this app, e.g. integrations.ts
 * disconnecting rather than deleting a connected service.
 */
export const adminRouter = Router();
adminRouter.use(requireAuth, requirePlatformAdmin);

const tenantStatusSchema = z.object({ status: z.enum(["active", "suspended", "archived"]) });
const userStatusSchema = z.object({ status: z.enum(["active", "invited", "disabled"]) });

/**
 * Opens a dedicated client, sets app.is_platform_admin (and, when
 * tenantId is given, app.current_tenant_id too) tx-local, runs `fn`, and
 * commits/releases — same lifecycle shape as middleware/tenant.ts's
 * requireTenantMembership, just scoped to this one request rather than
 * living on req.tenantDb for the whole response.
 */
async function withAdminContext<T>(tenantId: string | null, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.is_platform_admin', 'true', true)");
    if (tenantId) {
      await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenantId]);
    }
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** GET /api/v1/admin/tenants — every tenant on the platform, regardless of membership. */
adminRouter.get("/tenants", async (_req, res, next) => {
  try {
    const result = await withAdminContext(null, (client) =>
      client.query(
        `SELECT t.id, t.slug, t.name, t.industry, t.status, t.created_at,
                count(m.id)::int AS member_count
         FROM tenants t
         LEFT JOIN memberships m ON m.tenant_id = t.id AND m.status = 'active'
         GROUP BY t.id
         ORDER BY t.created_at DESC`,
      ),
    );
    res.json({ tenants: result.rows });
  } catch (err) {
    next(err);
  }
});

/** GET /api/v1/admin/users — every user on the platform, with every tenant they belong to. */
adminRouter.get("/users", async (_req, res, next) => {
  try {
    const result = await withAdminContext(null, (client) =>
      client.query(
        `SELECT u.id, u.email, u.full_name, u.status, u.last_login_at, u.created_at,
                coalesce(
                  jsonb_agg(
                    jsonb_build_object('tenantId', t.id, 'tenantName', t.name, 'tenantSlug', t.slug, 'role', m.role)
                  ) FILTER (WHERE m.id IS NOT NULL),
                  '[]'::jsonb
                ) AS tenants
         FROM users u
         LEFT JOIN memberships m ON m.user_id = u.id AND m.status = 'active'
         LEFT JOIN tenants t ON t.id = m.tenant_id
         GROUP BY u.id
         ORDER BY u.created_at DESC`,
      ),
    );
    res.json({ users: result.rows });
  } catch (err) {
    next(err);
  }
});

/** GET /api/v1/admin/tenants/:tenantId/users — every user (with role) in one specific tenant. */
adminRouter.get("/tenants/:tenantId/users", async (req, res, next) => {
  try {
    const tenantId = z.string().uuid().parse(req.params.tenantId);
    const result = await withAdminContext(tenantId, (client) =>
      client.query(
        `SELECT u.id, u.email, u.full_name, u.status, m.role, m.status AS membership_status, m.created_at AS joined_at
         FROM memberships m
         JOIN users u ON u.id = m.user_id
         WHERE m.tenant_id = $1
         ORDER BY m.created_at ASC`,
        [tenantId],
      ),
    );
    res.json({ users: result.rows });
  } catch (err) {
    next(err);
  }
});

/**
 * PATCH /api/v1/admin/tenants/:tenantId/status
 *
 * The platform admin's "delete a tenant" action: flips `tenants.status` to
 * 'suspended' (temporary — e.g. a billing/abuse hold) or 'archived'
 * (long-term — the closest thing to "deleted" this app has). Neither drops
 * any row. Logged into that tenant's own audit_events so its own
 * owners/admins can see a platform admin acted on it, same as every other
 * tenant-scoped action in this app.
 */
adminRouter.patch("/tenants/:tenantId/status", async (req, res, next) => {
  try {
    const tenantId = z.string().uuid().parse(req.params.tenantId);
    const body = tenantStatusSchema.parse(req.body);

    const tenant = await withAdminContext(tenantId, async (client) => {
      const result = await client.query(
        `UPDATE tenants SET status = $2 WHERE id = $1 RETURNING id, slug, name, status`,
        [tenantId, body.status],
      );
      if (result.rowCount === 0) throw Errors.notFound("Tenant not found");

      await client.query(
        `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
         VALUES ($1, 'user', $2, 'tenant.status_changed_by_platform_admin', 'tenant', $1, $3::jsonb)`,
        [tenantId, req.userId, JSON.stringify({ newStatus: body.status })],
      );
      return result.rows[0];
    });

    logger.warn({ userId: req.userId, tenantId, newStatus: body.status }, "platform admin changed a tenant's status");
    res.json({ tenant });
  } catch (err) {
    next(err);
  }
});

/**
 * PATCH /api/v1/admin/users/:userId/status
 *
 * The platform admin's "delete a user" action: flips `users.status` to
 * 'disabled' (blocks login and token refresh — see routes/auth.ts's own
 * status checks) or back to 'active'. Never drops the row or any tenant's
 * memberships, so a re-activated account keeps every membership/role it
 * had before. `users` has no RLS, so this needs no admin context — a plain
 * pool.query is correct here, unlike every other route in this file.
 */
adminRouter.patch("/users/:userId/status", async (req, res, next) => {
  try {
    const userId = z.string().uuid().parse(req.params.userId);
    const body = userStatusSchema.parse(req.body);

    if (userId === req.userId) {
      throw Errors.badRequest("A platform admin cannot change their own account's status through this route.");
    }

    const result = await pool.query(
      `UPDATE users SET status = $2 WHERE id = $1 RETURNING id, email, full_name, status`,
      [userId, body.status],
    );
    if (result.rowCount === 0) throw Errors.notFound("User not found");

    logger.warn({ userId: req.userId, targetUserId: userId, newStatus: body.status }, "platform admin changed a user's status");

    res.json({ user: result.rows[0] });
  } catch (err) {
    next(err);
  }
});
