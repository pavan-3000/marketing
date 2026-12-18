import { randomUUID } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import express from "express";
import request from "supertest";

/**
 * Real, no-mocks test for the Qualified Lead Queue API
 * (apps/api/src/routes/qualifiedLeads.ts). Same convention as
 * leadIntelligenceOverview.test.ts: the GET / route's JOIN against
 * discovered_organizations makes an unqualified column reference a real
 * SQL ambiguity error (Postgres 42702) that a mocked pg client's queued
 * responses can never surface — this test exists specifically because that
 * bug shipped silently (confirmed via a live smoke test against a running
 * docker stack, not caught by any prior mocked test) until this file.
 */
const REAL_DB_URL = process.env.DATABASE_URL ?? "postgres://devlaunch:devlaunch@localhost:5432/devlaunch_dev";
const realPool = new pg.Pool({ connectionString: REAL_DB_URL });

let schemaReady = false;
let schemaReadyReason = "";

try {
  const check = await realPool.query<{ t: string | null }>(`SELECT to_regclass('public.qualified_leads') AS t`);
  schemaReady = check.rows[0].t !== null;
  if (!schemaReady) {
    schemaReadyReason = `Real Postgres at ${REAL_DB_URL} is reachable, but qualified_leads does not exist there yet — migrations not applied. SKIPPED, not faked.`;
    // eslint-disable-next-line no-console
    console.warn(`[qualifiedLeads.test.ts] ${schemaReadyReason}`);
  }
} catch (err) {
  schemaReady = false;
  schemaReadyReason = `Could not reach/query Postgres at ${REAL_DB_URL}: ${(err as Error).message}`;
  // eslint-disable-next-line no-console
  console.warn(`[qualifiedLeads.test.ts] ${schemaReadyReason}`);
}

const describeRealDb = schemaReady ? describe : describe.skip;

const { qualifiedLeadsRouter } = await import("../src/routes/qualifiedLeads.js");
const { errorHandler } = await import("../src/middleware/errorHandler.js");

describeRealDb("Qualified Lead Queue — real data, no fabrication", () => {
  function buildApp() {
    const app = express();
    app.use(express.json());
    app.use("/api/v1/tenants/:tenantId/projects/:projectId/qualified-leads", qualifiedLeadsRouter);
    app.use(errorHandler);
    return app;
  }

  const TENANT_A = randomUUID();
  const TENANT_B = randomUUID();
  const PROJECT_A = randomUUID();
  const PROJECT_B = randomUUID();
  const USER_A = randomUUID();
  const USER_B = randomUUID();
  const ORG_1 = randomUUID();
  const ORG_OTHER_TENANT = randomUUID();
  const ICP_1 = randomUUID();

  beforeAll(async () => {
    const client = await realPool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO tenants (id, slug, name) VALUES ($1, $2, $3)`, [
        TENANT_A,
        `ql-test-a-${TENANT_A.slice(0, 8)}`,
        "Qualified Leads Test Tenant A",
      ]);
      await client.query(`INSERT INTO tenants (id, slug, name) VALUES ($1, $2, $3)`, [
        TENANT_B,
        `ql-test-b-${TENANT_B.slice(0, 8)}`,
        "Qualified Leads Test Tenant B",
      ]);
      await client.query(`INSERT INTO projects (id, tenant_id, name, slug) VALUES ($1, $2, $3, $4)`, [
        PROJECT_A,
        TENANT_A,
        "Project A",
        `ql-test-a-${PROJECT_A.slice(0, 8)}`,
      ]);
      await client.query(`INSERT INTO projects (id, tenant_id, name, slug) VALUES ($1, $2, $3, $4)`, [
        PROJECT_B,
        TENANT_B,
        "Project B",
        `ql-test-b-${PROJECT_B.slice(0, 8)}`,
      ]);
      await client.query(`INSERT INTO users (id, email, full_name) VALUES ($1, $2, $3)`, [
        USER_A,
        `ql-test-a-${USER_A.slice(0, 8)}@example.com`,
        "Qualified Leads Test User A",
      ]);
      await client.query(`INSERT INTO users (id, email, full_name) VALUES ($1, $2, $3)`, [
        USER_B,
        `ql-test-b-${USER_B.slice(0, 8)}@example.com`,
        "Qualified Leads Test User B",
      ]);
      await client.query(`INSERT INTO memberships (tenant_id, user_id, role, status) VALUES ($1, $2, 'owner', 'active')`, [
        TENANT_A,
        USER_A,
      ]);
      await client.query(`INSERT INTO memberships (tenant_id, user_id, role, status) VALUES ($1, $2, 'owner', 'active')`, [
        TENANT_B,
        USER_B,
      ]);

      await client.query(
        `INSERT INTO icp_profiles (id, tenant_id, project_id, name, is_primary) VALUES ($1, $2, $3, 'Primary ICP', true)`,
        [ICP_1, TENANT_A, PROJECT_A],
      );
      await client.query(
        `INSERT INTO discovered_organizations
           (id, tenant_id, project_id, name, domain, normalized_domain, normalized_name, source_url, source_confidence, status)
         VALUES ($1, $2, $3, 'Acme Co', 'acme.example', 'acme.example', 'acme co', 'https://acme.example', 'verified', 'new')`,
        [ORG_1, TENANT_A, PROJECT_A],
      );
      await client.query(
        `INSERT INTO discovered_organizations
           (id, tenant_id, project_id, name, domain, normalized_domain, normalized_name, source_url, source_confidence, status)
         VALUES ($1, $2, $3, 'Other Tenant Co', 'other.example', 'other.example', 'other tenant co', 'https://other.example', 'verified', 'new')`,
        [ORG_OTHER_TENANT, TENANT_B, PROJECT_B],
      );
      await client.query(
        `INSERT INTO qualified_leads
           (tenant_id, project_id, organization_id, icp_profile_id, status,
            company_verified, company_reason, decision_maker_found, decision_maker_reason,
            contact_usable, contact_reason)
         VALUES ($1, $2, $3, $4, 'qualified', true, 'verified', true, 'found', true, 'usable')`,
        [TENANT_A, PROJECT_A, ORG_1, ICP_1],
      );
      await client.query(
        `INSERT INTO qualified_leads
           (tenant_id, project_id, organization_id, status,
            company_verified, company_reason, decision_maker_found, decision_maker_reason,
            contact_usable, contact_reason)
         VALUES ($1, $2, $3, 'qualified', true, 'verified', true, 'found', true, 'usable')`,
        [TENANT_B, PROJECT_B, ORG_OTHER_TENANT],
      );

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  });

  afterAll(async () => {
    await realPool.query(`DELETE FROM tenants WHERE id = ANY($1::uuid[])`, [[TENANT_A, TENANT_B]]);
    await realPool.end();
  });

  it("GET / joins discovered_organizations without an ambiguous-column error (the live bug this test guards against)", async () => {
    const app = buildApp();
    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_A}/qualified-leads`)
      .set("X-Dev-User-Id", USER_A);

    expect(res.status).toBe(200);
    expect(res.body.qualifiedLeads).toHaveLength(1);
    expect(res.body.qualifiedLeads[0]).toMatchObject({
      organization_id: ORG_1,
      organization_name: "Acme Co",
      organization_domain: "acme.example",
      status: "qualified",
    });
  });

  it("GET / filters by status", async () => {
    const app = buildApp();
    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_A}/qualified-leads?status=disqualified`)
      .set("X-Dev-User-Id", USER_A);

    expect(res.status).toBe(200);
    expect(res.body.qualifiedLeads).toHaveLength(0);
  });

  it("GET / never returns another tenant's qualified leads", async () => {
    const app = buildApp();
    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_A}/qualified-leads`)
      .set("X-Dev-User-Id", USER_A);

    expect(res.body.qualifiedLeads.every((q: { organization_id: string }) => q.organization_id !== ORG_OTHER_TENANT)).toBe(true);
  });

  it("GET /:organizationId/detail returns the organization plus its qualification, joined honestly from real tables", async () => {
    const app = buildApp();
    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_A}/qualified-leads/${ORG_1}/detail`)
      .set("X-Dev-User-Id", USER_A);

    expect(res.status).toBe(200);
    expect(res.body.organization).toMatchObject({ id: ORG_1, name: "Acme Co" });
    expect(res.body.qualification).toMatchObject({ status: "qualified" });
    expect(res.body.icpScores).toEqual([]);
    expect(res.body.contacts).toEqual([]);
    expect(res.body.decisionMakers).toBeNull();
  });

  it("GET /:organizationId/detail 404s for an organization belonging to a different tenant", async () => {
    const app = buildApp();
    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_A}/qualified-leads/${ORG_OTHER_TENANT}/detail`)
      .set("X-Dev-User-Id", USER_A);

    expect(res.status).toBe(404);
  });

  it("POST /evaluate re-runs qualification idempotently (upsert, not a duplicate row)", async () => {
    const app = buildApp();
    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_A}/qualified-leads/evaluate`)
      .set("X-Dev-User-Id", USER_A)
      .send({ organizationId: ORG_1 });

    expect(res.status).toBe(200);
    expect(res.body.qualification.organizationId).toBe(ORG_1);

    const countResult = await realPool.query(`SELECT count(*)::int AS n FROM qualified_leads WHERE organization_id = $1`, [ORG_1]);
    expect(countResult.rows[0].n).toBe(1);
  });
});
