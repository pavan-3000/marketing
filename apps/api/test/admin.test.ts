import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

/**
 * Tests for apps/api/src/routes/admin.ts's platform-admin "delete" actions
 * (tenant/user status changes) — the real deterministic enforcement is in
 * middleware/tenant.ts's requirePlatformAdmin (checked against
 * env.platformAdminEmails) and routes/auth.ts's login/refresh (checked
 * against users.status). This file only exercises admin.ts's own routes:
 * gating by platform-admin email, the self-status-change guard, and that a
 * status change is a plain UPDATE, never a DELETE FROM.
 *
 * env.ts computes platformAdminEmails once from process.env at import
 * time, so each test sets process.env.PLATFORM_ADMIN_EMAILS and then
 * vi.resetModules() + a fresh dynamic import, rather than mocking the env
 * module wholesale (which would also strip every other field logger.ts/
 * auth.ts need from the same module).
 */

// requirePlatformAdmin's own email lookup uses pool.query directly;
// withAdminContext's BEGIN/set_config/.../COMMIT uses a connected client
// (pool.connect()). Both are mocked: queryMock backs the plain pool.query
// calls (requirePlatformAdmin, and PATCH /users/:id/status which touches
// the RLS-free `users` table directly), clientQueryMock backs every query
// issued on the connected client inside withAdminContext.
const queryMock = vi.fn();
const clientQueryMock = vi.fn();
const releaseMock = vi.fn();
const connectMock = vi.fn(async () => ({ query: clientQueryMock, release: releaseMock }));

vi.mock("../src/db/pool.js", () => ({
  pool: { query: queryMock, connect: connectMock },
}));

/** Queues clientQueryMock responses for BEGIN, set_config(is_platform_admin), [set_config(current_tenant_id),] then the caller's own real queries in order. */
function queueClientResponses(withTenantContext: boolean, responses: unknown[]) {
  clientQueryMock.mockResolvedValueOnce(undefined); // BEGIN
  clientQueryMock.mockResolvedValueOnce(undefined); // set_config(is_platform_admin)
  if (withTenantContext) clientQueryMock.mockResolvedValueOnce(undefined); // set_config(current_tenant_id)
  for (const r of responses) clientQueryMock.mockResolvedValueOnce(r);
  clientQueryMock.mockResolvedValueOnce(undefined); // COMMIT
}

async function buildApp() {
  vi.resetModules();
  queryMock.mockReset();
  clientQueryMock.mockReset();
  releaseMock.mockReset();
  connectMock.mockClear();
  const { adminRouter } = await import("../src/routes/admin.js");
  const { errorHandler } = await import("../src/middleware/errorHandler.js");
  const app = express();
  app.use(express.json());
  app.use("/api/v1/admin", adminRouter);
  app.use(errorHandler);
  return app;
}

const ADMIN_USER = "99999999-9999-9999-9999-999999999999";
const OTHER_USER = "other-user-1";
const TENANT_1 = "11111111-1111-1111-1111-111111111111";
const TARGET_USER = "22222222-2222-2222-2222-222222222222";

beforeEach(() => {
  queryMock.mockReset();
  delete process.env.PLATFORM_ADMIN_EMAILS;
});

describe("requirePlatformAdmin gating", () => {
  it("rejects with 403 when no platform admins are configured at all", async () => {
    const app = await buildApp();
    const res = await request(app).get("/api/v1/admin/tenants").set("X-Dev-User-Id", ADMIN_USER);
    expect(res.status).toBe(403);
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("rejects a non-admin user even when some platform admins are configured", async () => {
    process.env.PLATFORM_ADMIN_EMAILS = "admin@example.com";
    const app = await buildApp();
    queryMock.mockResolvedValueOnce({ rows: [{ email: "someoneelse@example.com" }] });

    const res = await request(app).get("/api/v1/admin/tenants").set("X-Dev-User-Id", OTHER_USER);
    expect(res.status).toBe(403);
  });

  it("allows a user whose own email is on the allowlist, setting app.is_platform_admin before querying", async () => {
    process.env.PLATFORM_ADMIN_EMAILS = "admin@example.com";
    const app = await buildApp();
    queryMock.mockResolvedValueOnce({ rows: [{ email: "admin@example.com" }] }); // email lookup
    queueClientResponses(false, [{ rows: [] }]); // GET /tenants

    const res = await request(app).get("/api/v1/admin/tenants").set("X-Dev-User-Id", ADMIN_USER);
    expect(res.status).toBe(200);
    expect(connectMock).toHaveBeenCalledTimes(1);
    expect(clientQueryMock.mock.calls.some(([sql]) => typeof sql === "string" && sql.includes("is_platform_admin"))).toBe(true);
    expect(releaseMock).toHaveBeenCalledTimes(1);
  });
});

describe("tenant status change (the 'delete a tenant' action)", () => {
  it("flips a tenant's status via UPDATE, never DELETE FROM, with app.current_tenant_id set so the audit insert's own RLS policy passes", async () => {
    process.env.PLATFORM_ADMIN_EMAILS = "admin@example.com";
    const app = await buildApp();
    queryMock.mockResolvedValueOnce({ rows: [{ email: "admin@example.com" }] }); // requirePlatformAdmin lookup
    queueClientResponses(true, [
      { rowCount: 1, rows: [{ id: TENANT_1, slug: "acme", name: "Acme", status: "archived" }] }, // UPDATE
      undefined, // audit insert
    ]);

    const res = await request(app)
      .patch(`/api/v1/admin/tenants/${TENANT_1}/status`)
      .set("X-Dev-User-Id", ADMIN_USER)
      .send({ status: "archived" });

    expect(res.status).toBe(200);
    expect(res.body.tenant.status).toBe("archived");
    const updateCall = clientQueryMock.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes("UPDATE tenants"));
    expect(updateCall).toBeDefined();
    expect(clientQueryMock.mock.calls.some(([sql]) => typeof sql === "string" && sql.includes("DELETE FROM tenants"))).toBe(false);
    expect(clientQueryMock.mock.calls.some(([sql]) => typeof sql === "string" && sql.includes("current_tenant_id"))).toBe(true);
    expect(releaseMock).toHaveBeenCalledTimes(1);
  });

  it("404s when the tenant doesn't exist, and rolls back rather than committing", async () => {
    process.env.PLATFORM_ADMIN_EMAILS = "admin@example.com";
    const app = await buildApp();
    queryMock.mockResolvedValueOnce({ rows: [{ email: "admin@example.com" }] });
    clientQueryMock.mockResolvedValueOnce(undefined); // BEGIN
    clientQueryMock.mockResolvedValueOnce(undefined); // set_config(is_platform_admin)
    clientQueryMock.mockResolvedValueOnce(undefined); // set_config(current_tenant_id)
    clientQueryMock.mockResolvedValueOnce({ rowCount: 0, rows: [] }); // UPDATE affects nothing
    clientQueryMock.mockResolvedValueOnce(undefined); // ROLLBACK

    const res = await request(app)
      .patch(`/api/v1/admin/tenants/${TENANT_1}/status`)
      .set("X-Dev-User-Id", ADMIN_USER)
      .send({ status: "suspended" });

    expect(res.status).toBe(404);
    expect(clientQueryMock.mock.calls.some(([sql]) => sql === "ROLLBACK")).toBe(true);
  });

  it("rejects an invalid status value", async () => {
    process.env.PLATFORM_ADMIN_EMAILS = "admin@example.com";
    const app = await buildApp();
    queryMock.mockResolvedValueOnce({ rows: [{ email: "admin@example.com" }] });

    const res = await request(app)
      .patch(`/api/v1/admin/tenants/${TENANT_1}/status`)
      .set("X-Dev-User-Id", ADMIN_USER)
      .send({ status: "deleted" }); // not a real tenants.status value

    expect(res.status).toBe(400);
  });
});

describe("user status change (the 'delete a user' action)", () => {
  it("flips a user's status via UPDATE, never DELETE FROM", async () => {
    process.env.PLATFORM_ADMIN_EMAILS = "admin@example.com";
    const app = await buildApp();
    queryMock.mockResolvedValueOnce({ rows: [{ email: "admin@example.com" }] });
    queryMock.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: TARGET_USER, email: "target@example.com", full_name: null, status: "disabled" }] });

    const res = await request(app)
      .patch(`/api/v1/admin/users/${TARGET_USER}/status`)
      .set("X-Dev-User-Id", ADMIN_USER)
      .send({ status: "disabled" });

    expect(res.status).toBe(200);
    expect(res.body.user.status).toBe("disabled");
    expect(queryMock.mock.calls.some(([sql]) => typeof sql === "string" && sql.includes("DELETE FROM users"))).toBe(false);
  });

  it("refuses to let a platform admin disable their own account through this route", async () => {
    process.env.PLATFORM_ADMIN_EMAILS = "admin@example.com";
    const app = await buildApp();
    queryMock.mockResolvedValueOnce({ rows: [{ email: "admin@example.com" }] });

    const res = await request(app)
      .patch(`/api/v1/admin/users/${ADMIN_USER}/status`)
      .set("X-Dev-User-Id", ADMIN_USER)
      .send({ status: "disabled" });

    expect(res.status).toBe(400);
  });

  it("404s when the target user doesn't exist", async () => {
    process.env.PLATFORM_ADMIN_EMAILS = "admin@example.com";
    const app = await buildApp();
    queryMock.mockResolvedValueOnce({ rows: [{ email: "admin@example.com" }] });
    queryMock.mockResolvedValueOnce({ rowCount: 0, rows: [] });

    const res = await request(app)
      .patch(`/api/v1/admin/users/${TARGET_USER}/status`)
      .set("X-Dev-User-Id", ADMIN_USER)
      .send({ status: "active" });

    expect(res.status).toBe(404);
  });
});
