import { randomUUID } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import express from "express";
import request from "supertest";

/**
 * Real, no-mocks test for the Lead Intelligence overview/company-list/
 * company-detail endpoints (apps/api/src/routes/leadIntelligenceOverview.ts).
 * Same convention as test/growthAdvisor.test.ts: these queries use CTEs,
 * correlated subqueries, and dynamic WHERE clauses that a mocked pg client
 * cannot meaningfully validate — only a real Postgres catches a wrong JOIN
 * or a placeholder-numbering bug, which is exactly what this feature's
 * "never fabricate a company's intelligence data" guarantee depends on.
 */
const REAL_DB_URL = process.env.DATABASE_URL ?? "postgres://devlaunch:devlaunch@localhost:5432/devlaunch_dev";
const realPool = new pg.Pool({ connectionString: REAL_DB_URL });

let schemaReady = false;
let schemaReadyReason = "";

try {
  const check = await realPool.query<{ t: string | null }>(`SELECT to_regclass('public.icp_match_scores') AS t`);
  schemaReady = check.rows[0].t !== null;
  if (!schemaReady) {
    schemaReadyReason = `Real Postgres at ${REAL_DB_URL} is reachable, but icp_match_scores does not exist there yet — migrations not applied. SKIPPED, not faked.`;
    // eslint-disable-next-line no-console
    console.warn(`[leadIntelligenceOverview.test.ts] ${schemaReadyReason}`);
  }
} catch (err) {
  schemaReady = false;
  schemaReadyReason = `Could not reach/query Postgres at ${REAL_DB_URL}: ${(err as Error).message}`;
  // eslint-disable-next-line no-console
  console.warn(`[leadIntelligenceOverview.test.ts] ${schemaReadyReason}`);
}

const describeRealDb = schemaReady ? describe : describe.skip;

const { leadIntelligenceOverviewRouter } = await import("../src/routes/leadIntelligenceOverview.js");
const { errorHandler } = await import("../src/middleware/errorHandler.js");

describeRealDb("Lead Intelligence overview/company-list/company-detail — real data, no fabrication", () => {
  function buildApp() {
    const app = express();
    app.use(express.json());
    app.use("/api/v1/tenants/:tenantId/projects/:projectId/lead-intelligence", leadIntelligenceOverviewRouter);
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
  const LEAD_NO_INTEL = randomUUID();
  const LEAD_WITH_ORG = randomUUID();
  const LEAD_STRONG_ICP = randomUUID();
  const LEAD_WITH_SIGNAL = randomUUID();
  const ICP_1 = randomUUID();
  const SOURCE_1 = randomUUID();

  beforeAll(async () => {
    const client = await realPool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO tenants (id, slug, name) VALUES ($1, $2, $3)`, [
        TENANT_A,
        `li-test-a-${TENANT_A.slice(0, 8)}`,
        "Lead Intelligence Test Tenant A",
      ]);
      await client.query(`INSERT INTO tenants (id, slug, name) VALUES ($1, $2, $3)`, [
        TENANT_B,
        `li-test-b-${TENANT_B.slice(0, 8)}`,
        "Lead Intelligence Test Tenant B",
      ]);
      await client.query(`INSERT INTO projects (id, tenant_id, name, slug) VALUES ($1, $2, $3, $4)`, [
        PROJECT_A,
        TENANT_A,
        "Project A",
        `li-test-a-${PROJECT_A.slice(0, 8)}`,
      ]);
      await client.query(`INSERT INTO projects (id, tenant_id, name, slug) VALUES ($1, $2, $3, $4)`, [
        PROJECT_B,
        TENANT_B,
        "Project B",
        `li-test-b-${PROJECT_B.slice(0, 8)}`,
      ]);
      await client.query(`INSERT INTO users (id, email, full_name) VALUES ($1, $2, $3)`, [
        USER_A,
        `li-test-a-${USER_A.slice(0, 8)}@example.com`,
        "Lead Intelligence Test User A",
      ]);
      await client.query(`INSERT INTO users (id, email, full_name) VALUES ($1, $2, $3)`, [
        USER_B,
        `li-test-b-${USER_B.slice(0, 8)}@example.com`,
        "Lead Intelligence Test User B",
      ]);
      await client.query(`INSERT INTO memberships (tenant_id, user_id, role, status) VALUES ($1, $2, 'owner', 'active')`, [
        TENANT_A,
        USER_A,
      ]);
      await client.query(`INSERT INTO memberships (tenant_id, user_id, role, status) VALUES ($1, $2, 'owner', 'active')`, [
        TENANT_B,
        USER_B,
      ]);

      // A discovery source with a real industry/geography config, and one
      // organization discovered through it, linked to a lead the same way
      // promote-to-lead does (custom_fields.discoveredOrganizationId).
      await client.query(
        `INSERT INTO discovery_sources (id, tenant_id, project_id, connector_type, name, config)
         VALUES ($1, $2, $3, 'public_directory', 'Restaurants in Springfield', $4::jsonb)`,
        [SOURCE_1, TENANT_A, PROJECT_A, JSON.stringify({ industry: "restaurant", geography: "Springfield" })],
      );
      await client.query(
        `INSERT INTO discovered_organizations (id, tenant_id, project_id, discovery_source_id, name, domain, normalized_domain, normalized_name, source_url, status)
         VALUES ($1, $2, $3, $4, 'Springfield Diner', 'springfielddiner.example', 'springfielddiner.example', 'springfield diner', 'https://springfielddiner.example', 'researched')`,
        [ORG_1, TENANT_A, PROJECT_A, SOURCE_1],
      );
      await client.query(
        `INSERT INTO discovered_contacts (id, tenant_id, project_id, organization_id, name, role_title, email, contact_channel, verification_status)
         VALUES ($1, $2, $3, $4, 'Homer Simpson', 'Owner', 'homer@springfielddiner.example', 'named_person', 'verified')`,
        [randomUUID(), TENANT_A, PROJECT_A, ORG_1],
      );

      await client.query(
        `INSERT INTO leads (id, tenant_id, project_id, name, email, company, source, status, custom_fields)
         VALUES ($1, $2, $3, 'Homer Simpson', 'homer@springfielddiner.example', 'Springfield Diner', 'discovery', 'new', $4::jsonb)`,
        [LEAD_WITH_ORG, TENANT_A, PROJECT_A, JSON.stringify({ discoveredOrganizationId: ORG_1 })],
      );
      await client.query(
        `INSERT INTO leads (id, tenant_id, project_id, name, email, company, source, status)
         VALUES ($1, $2, $3, 'No Intel Yet', 'no-intel@example.com', 'Quiet Co', 'internal', 'new')`,
        [LEAD_NO_INTEL, TENANT_A, PROJECT_A],
      );
      await client.query(
        `INSERT INTO leads (id, tenant_id, project_id, name, email, company, source, status)
         VALUES ($1, $2, $3, 'Strong Icp Lead', 'strong-icp@example.com', 'Strong Fit Inc', 'internal', 'new')`,
        [LEAD_STRONG_ICP, TENANT_A, PROJECT_A],
      );
      await client.query(
        `INSERT INTO leads (id, tenant_id, project_id, name, email, company, source, status)
         VALUES ($1, $2, $3, 'Signal Lead', 'signal-lead@example.com', 'Hiring Fast LLC', 'internal', 'new')`,
        [LEAD_WITH_SIGNAL, TENANT_A, PROJECT_A],
      );

      // Company enrichment for LEAD_WITH_ORG (counts toward "analyzed").
      await client.query(
        `INSERT INTO company_enrichment (tenant_id, project_id, lead_id, matched_organization_id, domain, firmographics, data_sources, source_confidence)
         VALUES ($1, $2, $3, $4, 'springfielddiner.example', '{}'::jsonb, '[]'::jsonb, 'unconfirmed')`,
        [TENANT_A, PROJECT_A, LEAD_WITH_ORG, ORG_1],
      );

      // A strong (>=80) ICP match for LEAD_STRONG_ICP.
      await client.query(
        `INSERT INTO icp_profiles (id, tenant_id, project_id, name, segment, pain_points, channels)
         VALUES ($1, $2, $3, 'Test ICP', 'Test segment', '{}', '{}')`,
        [ICP_1, TENANT_A, PROJECT_A],
      );
      await client.query(
        `INSERT INTO icp_match_scores (tenant_id, project_id, lead_id, icp_profile_id, match_score, match_reasons)
         VALUES ($1, $2, $3, $4, 85, '["real match reason"]'::jsonb)`,
        [TENANT_A, PROJECT_A, LEAD_STRONG_ICP, ICP_1],
      );

      // A buying signal for LEAD_WITH_SIGNAL.
      await client.query(
        `INSERT INTO buying_signals (tenant_id, project_id, lead_id, signal_type, detail, confidence, detected_at)
         VALUES ($1, $2, $3, 'hiring', 'Hiring 10 engineers', 'high', now())`,
        [TENANT_A, PROJECT_A, LEAD_WITH_SIGNAL],
      );

      // A CRM contact linked to LEAD_WITH_ORG.
      await client.query(
        `INSERT INTO contacts (tenant_id, project_id, lead_id, name, email, title)
         VALUES ($1, $2, $3, 'Homer Simpson', 'homer@springfielddiner.example', 'Owner')`,
        [TENANT_A, PROJECT_A, LEAD_WITH_ORG],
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

  it("GET /overview returns real KPIs computed from seeded data, never a fabricated zero", async () => {
    const app = buildApp();
    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_A}/lead-intelligence/overview`)
      .set("X-Dev-User-Id", USER_A);
    expect(res.status).toBe(200);
    // LEAD_WITH_ORG (enrichment), LEAD_STRONG_ICP (icp match), LEAD_WITH_SIGNAL (buying signal) = 3 analyzed.
    expect(res.body.totalCompaniesAnalyzed).toBe(3);
    expect(res.body.strongIcpMatches).toBe(1);
    expect(res.body.companiesWithBuyingSignals).toBe(1);
    // 1 discovered_contacts (Homer at the org) + 1 CRM contact (Homer, linked to the lead) = 2.
    expect(res.body.decisionMakersIdentified).toBe(2);
  });

  it("GET /overview for a tenant with no data reports real zeros, not sample values", async () => {
    const app = buildApp();
    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_B}/projects/${PROJECT_B}/lead-intelligence/overview`)
      .set("X-Dev-User-Id", USER_B);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      totalCompaniesAnalyzed: 0,
      strongIcpMatches: 0,
      companiesWithBuyingSignals: 0,
      decisionMakersIdentified: 0,
    });
  });

  it("GET /companies lists every lead in the project, with a real company-name fallback chain and real per-company counts", async () => {
    const app = buildApp();
    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_A}/lead-intelligence/companies`)
      .set("X-Dev-User-Id", USER_A);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(4);

    const withOrg = res.body.companies.find((c: { leadId: string }) => c.leadId === LEAD_WITH_ORG);
    expect(withOrg.name).toBe("Springfield Diner"); // lead.company, not the org/domain fallback.
    expect(withOrg.domain).toBe("springfielddiner.example");
    expect(withOrg.industry).toBe("restaurant"); // from the discovery_sources.config, not fabricated.
    expect(withOrg.geography).toBe("Springfield");
    expect(withOrg.contactCount).toBe(2);

    const strongIcp = res.body.companies.find((c: { leadId: string }) => c.leadId === LEAD_STRONG_ICP);
    expect(strongIcp.bestIcpMatch).toMatchObject({ score: 85, classification: "strong", icpProfileName: "Test ICP" });

    const withSignal = res.body.companies.find((c: { leadId: string }) => c.leadId === LEAD_WITH_SIGNAL);
    expect(withSignal.buyingSignalCount).toBe(1);

    const noIntel = res.body.companies.find((c: { leadId: string }) => c.leadId === LEAD_NO_INTEL);
    expect(noIntel.bestIcpMatch).toBeNull();
    expect(noIntel.buyingSignalCount).toBe(0);
    expect(noIntel.lastAnalyzedAt).toBeNull();
  });

  it("GET /companies filters by minScore, hasBuyingSignal, and q, honestly returning an empty list when nothing matches", async () => {
    const app = buildApp();

    const byScore = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_A}/lead-intelligence/companies?minScore=80`)
      .set("X-Dev-User-Id", USER_A);
    expect(byScore.body.companies).toHaveLength(1);
    expect(byScore.body.companies[0].leadId).toBe(LEAD_STRONG_ICP);

    const bySignal = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_A}/lead-intelligence/companies?hasBuyingSignal=true`)
      .set("X-Dev-User-Id", USER_A);
    expect(bySignal.body.companies).toHaveLength(1);
    expect(bySignal.body.companies[0].leadId).toBe(LEAD_WITH_SIGNAL);

    const byIcp = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_A}/lead-intelligence/companies?icpProfileId=${ICP_1}`)
      .set("X-Dev-User-Id", USER_A);
    expect(byIcp.body.companies).toHaveLength(1);

    const byIndustry = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_A}/lead-intelligence/companies?industry=restaurant`)
      .set("X-Dev-User-Id", USER_A);
    expect(byIndustry.body.companies).toHaveLength(1);
    expect(byIndustry.body.companies[0].leadId).toBe(LEAD_WITH_ORG);

    const noMatch = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_A}/lead-intelligence/companies?q=nonexistent-company-xyz`)
      .set("X-Dev-User-Id", USER_A);
    expect(noMatch.body.companies).toHaveLength(0);
    expect(noMatch.body.total).toBe(0);
  });

  it("GET /companies/:leadId returns the real linked organization and both real contact sources, distinguishing discovered vs CRM", async () => {
    const app = buildApp();
    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_A}/lead-intelligence/companies/${LEAD_WITH_ORG}`)
      .set("X-Dev-User-Id", USER_A);
    expect(res.status).toBe(200);
    expect(res.body.organization).toMatchObject({
      name: "Springfield Diner",
      domain: "springfielddiner.example",
      discoverySource: { connectorType: "public_directory", industry: "restaurant", geography: "Springfield" },
    });
    expect(res.body.contacts.discovered).toHaveLength(1);
    expect(res.body.contacts.discovered[0].name).toBe("Homer Simpson");
    expect(res.body.contacts.crm).toHaveLength(1);
    expect(res.body.contacts.crm[0].title).toBe("Owner");
  });

  it("GET /companies/:leadId for a lead with no linked organization returns organization: null, never a fabricated one", async () => {
    const app = buildApp();
    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_A}/lead-intelligence/companies/${LEAD_NO_INTEL}`)
      .set("X-Dev-User-Id", USER_A);
    expect(res.status).toBe(200);
    expect(res.body.organization).toBeNull();
    expect(res.body.contacts).toEqual({ discovered: [], crm: [] });
  });

  it("GET /companies/:leadId 404s for a lead that doesn't exist in this project", async () => {
    const app = buildApp();
    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_A}/lead-intelligence/companies/${randomUUID()}`)
      .set("X-Dev-User-Id", USER_A);
    expect(res.status).toBe(404);
  });

  it("tenant isolation: tenant B's company list and overview never include tenant A's leads", async () => {
    const app = buildApp();
    const listRes = await request(app)
      .get(`/api/v1/tenants/${TENANT_B}/projects/${PROJECT_B}/lead-intelligence/companies`)
      .set("X-Dev-User-Id", USER_B);
    expect(listRes.body.companies).toHaveLength(0);

    // Tenant B must not be able to read tenant A's lead by id either, even
    // under tenant B's own project path (assertProjectInTenant + the
    // tenant_id filter in the lead lookup both have to hold).
    const detailRes = await request(app)
      .get(`/api/v1/tenants/${TENANT_B}/projects/${PROJECT_B}/lead-intelligence/companies/${LEAD_WITH_ORG}`)
      .set("X-Dev-User-Id", USER_B);
    expect(detailRes.status).toBe(404);
  });
});

if (!schemaReady) {
  describe("Lead Intelligence overview — real DB tests skipped", () => {
    it("documents why (real DB not reachable, or migrations not applied)", () => {
      expect(schemaReadyReason.length).toBeGreaterThan(0);
    });
  });
}
