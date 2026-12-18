import { randomUUID } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";

/**
 * Real, no-mocks test for the Growth Journey stage-signal logic
 * (apps/api/src/lib/journeyStages.ts), used by both GET .../journey
 * (apps/api/src/routes/journey.ts) and the growth-advisor's
 * firstIncompleteJourneyStageRule (apps/api/src/lib/growthAdvisor.ts).
 * Same convention as test/growthAdvisor.test.ts: every signal is a real SQL
 * aggregation over genuinely existing tables, so this seeds real rows
 * against a real running Postgres rather than mocking pg.
 *
 * Gracefully SKIPPED (not faked) if the real database isn't reachable, or
 * migration 650 (journey_progress) hasn't been applied yet there.
 */
const REAL_DB_URL = process.env.DATABASE_URL ?? "postgres://devlaunch:devlaunch@localhost:5432/devlaunch_dev";
const realPool = new pg.Pool({ connectionString: REAL_DB_URL });

let schemaReady = false;
let schemaReadyReason = "";

try {
  const check = await realPool.query<{ t: string | null }>(`SELECT to_regclass('public.journey_progress') AS t`);
  schemaReady = check.rows[0].t !== null;
  if (!schemaReady) {
    schemaReadyReason =
      `Real Postgres at ${REAL_DB_URL} is reachable, but journey_progress does not exist there yet — ` +
      `migration 650 (packages/db/migrations) has not been applied. Run ` +
      `\`DATABASE_URL=${REAL_DB_URL} npm run migrate:up\` from packages/db, then re-run this file. SKIPPED, not faked.`;
    // eslint-disable-next-line no-console
    console.warn(`[journeyStages.test.ts] ${schemaReadyReason}`);
  }
} catch (err) {
  schemaReady = false;
  schemaReadyReason = `Could not reach/query Postgres at ${REAL_DB_URL}: ${(err as Error).message}`;
  // eslint-disable-next-line no-console
  console.warn(`[journeyStages.test.ts] ${schemaReadyReason}`);
}

const describeRealDb = schemaReady ? describe : describe.skip;

// A real transaction, same as production's own request-scoped tenantDb
// (apps/api/src/middleware/tenant.ts: BEGIN, then set_config, then the
// route handler runs on that same client) — required here because
// apps/api/src/lib/pgOptional.ts's runOptional issues a real SAVEPOINT per
// query, which Postgres rejects outside an open transaction block. Commits
// on success (so each `it()`'s real inserts stay visible to the NEXT
// `it()` in this file, several of which deliberately build on earlier
// tests' committed state) and rolls back if the body throws.
async function withTenantContext<T>(client: pg.PoolClient, tenantId: string, fn: () => Promise<T>): Promise<T> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.current_tenant_id', $1, false)", [tenantId]);
    const result = await fn();
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  }
}

const { computeAllJourneyStageSignals, JOURNEY_STAGE_KEYS } = await import("../src/lib/journeyStages.js");

describeRealDb("Growth Journey stage signals — real data, no fabrication", () => {
  const TENANT = randomUUID();
  const PROJECT = randomUUID();
  const USER = randomUUID();

  beforeAll(async () => {
    const client = await realPool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO tenants (id, slug, name) VALUES ($1, $2, $3)`, [
        TENANT,
        `journey-test-${TENANT.slice(0, 8)}`,
        "Journey Stages Test Tenant",
      ]);
      await client.query(`INSERT INTO projects (id, tenant_id, name, slug) VALUES ($1, $2, $3, $4)`, [
        PROJECT,
        TENANT,
        "Journey Test Project",
        `journey-test-${PROJECT.slice(0, 8)}`,
      ]);
      await client.query(`INSERT INTO users (id, email, full_name) VALUES ($1, $2, $3)`, [
        USER,
        `journey-test-${USER.slice(0, 8)}@example.com`,
        "Journey Stages Test User",
      ]);
      await client.query(`INSERT INTO memberships (tenant_id, user_id, role, status) VALUES ($1, $2, 'owner', 'active')`, [
        TENANT,
        USER,
      ]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  });

  afterAll(async () => {
    await realPool.query(`DELETE FROM tenants WHERE id = $1`, [TENANT]);
    await realPool.end();
  });

  it("a fresh project with zero data shows all 9 stages not_started with real, non-fabricated evidence", async () => {
    const client = await realPool.connect();
    try {
      await withTenantContext(client, TENANT, async () => {
        const signals = await computeAllJourneyStageSignals(client, TENANT, PROJECT);
        expect(signals).toHaveLength(9);
        expect(signals.map((s) => s.key)).toEqual([...JOURNEY_STAGE_KEYS]);
        for (const signal of signals) {
          expect(signal.status).toBe("not_started");
          expect(typeof signal.evidence).toBe("string");
          expect(signal.evidence.length).toBeGreaterThan(0);
        }
      });
    } finally {
      client.release();
    }
  });

  it("business_setup flips to completed once project_profiles has a website_url and value_proposition", async () => {
    const client = await realPool.connect();
    try {
      await withTenantContext(client, TENANT, async () => {
        await client.query(
          `INSERT INTO project_profiles (tenant_id, project_id, website_url, value_proposition)
           VALUES ($1, $2, 'https://example.com', 'We help teams grow')`,
          [TENANT, PROJECT],
        );
        const signals = await computeAllJourneyStageSignals(client, TENANT, PROJECT);
        const stage = signals.find((s) => s.key === "business_setup");
        expect(stage?.status).toBe("completed");
        expect(stage?.evidence).toContain("website URL");
      });
    } finally {
      client.release();
    }
  });

  // Nine-stage visual Growth Journey redesign — business_setup's new
  // in_progress tier: a real project_profiles row exists (real work
  // started) but is still missing one of the two required fields. Uses a
  // dedicated tenant/project so it never collides with the "flips to
  // completed" test above (that test's PROJECT already has a complete
  // profile by this point).
  it("business_setup shows in_progress (not not_started) once a project_profiles row exists but is missing a required field", async () => {
    const client = await realPool.connect();
    const PARTIAL_TENANT = randomUUID();
    const PARTIAL_PROJECT = randomUUID();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO tenants (id, slug, name) VALUES ($1, $2, $3)`, [
        PARTIAL_TENANT,
        `journey-partial-test-${PARTIAL_TENANT.slice(0, 8)}`,
        "Journey Partial Setup Test Tenant",
      ]);
      await client.query(`INSERT INTO projects (id, tenant_id, name, slug) VALUES ($1, $2, $3, $4)`, [
        PARTIAL_PROJECT,
        PARTIAL_TENANT,
        "Journey Partial Setup Test Project",
        `journey-partial-test-${PARTIAL_PROJECT.slice(0, 8)}`,
      ]);
      await client.query("COMMIT");

      await withTenantContext(client, PARTIAL_TENANT, async () => {
        await client.query(
          `INSERT INTO project_profiles (tenant_id, project_id, website_url) VALUES ($1, $2, 'https://example.com')`,
          [PARTIAL_TENANT, PARTIAL_PROJECT],
        );
        const signals = await computeAllJourneyStageSignals(client, PARTIAL_TENANT, PARTIAL_PROJECT);
        const stage = signals.find((s) => s.key === "business_setup");
        expect(stage?.status).toBe("in_progress");
        expect(stage?.evidence).toContain("value proposition");
      });
    } finally {
      await realPool.query(`DELETE FROM tenants WHERE id = $1`, [PARTIAL_TENANT]);
      client.release();
    }
  });

  it("market_intelligence flips to completed once a competitor is tracked", async () => {
    const client = await realPool.connect();
    try {
      await withTenantContext(client, TENANT, async () => {
        await client.query(`INSERT INTO competitors (tenant_id, project_id, name, domain) VALUES ($1, $2, $3, $4)`, [
          TENANT,
          PROJECT,
          "Acme Competitor",
          "acme-competitor.example.com",
        ]);
        const signals = await computeAllJourneyStageSignals(client, TENANT, PROJECT);
        const stage = signals.find((s) => s.key === "market_intelligence");
        expect(stage?.status).toBe("completed");
        expect(stage?.evidence).toContain("competitor");
      });
    } finally {
      client.release();
    }
  });

  it("icp flips to completed once a primary icp_profiles row exists", async () => {
    const client = await realPool.connect();
    try {
      await withTenantContext(client, TENANT, async () => {
        await client.query(
          `INSERT INTO icp_profiles (tenant_id, project_id, name, is_primary) VALUES ($1, $2, $3, true)`,
          [TENANT, PROJECT, "Primary ICP"],
        );
        const signals = await computeAllJourneyStageSignals(client, TENANT, PROJECT);
        const stage = signals.find((s) => s.key === "icp");
        expect(stage?.status).toBe("completed");
        expect(stage?.evidence).toContain("primary");
      });
    } finally {
      client.release();
    }
  });

  // Nine-stage visual Growth Journey redesign — icp's new in_progress tier:
  // a real draft ICP profile exists but none is marked primary yet. Uses a
  // dedicated tenant/project so it never collides with the "flips to
  // completed" test above.
  it("icp shows in_progress (not not_started) once a draft ICP profile exists but none is marked primary", async () => {
    const client = await realPool.connect();
    const DRAFT_TENANT = randomUUID();
    const DRAFT_PROJECT = randomUUID();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO tenants (id, slug, name) VALUES ($1, $2, $3)`, [
        DRAFT_TENANT,
        `journey-draft-icp-test-${DRAFT_TENANT.slice(0, 8)}`,
        "Journey Draft ICP Test Tenant",
      ]);
      await client.query(`INSERT INTO projects (id, tenant_id, name, slug) VALUES ($1, $2, $3, $4)`, [
        DRAFT_PROJECT,
        DRAFT_TENANT,
        "Journey Draft ICP Test Project",
        `journey-draft-icp-test-${DRAFT_PROJECT.slice(0, 8)}`,
      ]);
      await client.query("COMMIT");

      await withTenantContext(client, DRAFT_TENANT, async () => {
        await client.query(
          `INSERT INTO icp_profiles (tenant_id, project_id, name, is_primary) VALUES ($1, $2, $3, false)`,
          [DRAFT_TENANT, DRAFT_PROJECT, "Draft ICP"],
        );
        const signals = await computeAllJourneyStageSignals(client, DRAFT_TENANT, DRAFT_PROJECT);
        const stage = signals.find((s) => s.key === "icp");
        expect(stage?.status).toBe("in_progress");
        expect(stage?.evidence).toContain("none marked primary");
      });
    } finally {
      await realPool.query(`DELETE FROM tenants WHERE id = $1`, [DRAFT_TENANT]);
      client.release();
    }
  });

  it("visitor_analytics flips to completed once a site_sessions row is recorded", async () => {
    const client = await realPool.connect();
    try {
      await withTenantContext(client, TENANT, async () => {
        await client.query(
          `INSERT INTO site_sessions (tenant_id, project_id, visitor_id, session_id) VALUES ($1, $2, $3, $4)`,
          [TENANT, PROJECT, `visitor-${randomUUID()}`, `session-${randomUUID()}`],
        );
        const signals = await computeAllJourneyStageSignals(client, TENANT, PROJECT);
        const stage = signals.find((s) => s.key === "visitor_analytics");
        expect(stage?.status).toBe("completed");
        expect(stage?.evidence).toContain("tracked session");
      });
    } finally {
      client.release();
    }
  });

  // Growth Journey Stage 3 fix — the key behavior change: a real diagnostic
  // tracking event being verified (project_profiles.tracking_verified_at)
  // must complete this stage on its own, with ZERO real visitor
  // sessions/visitors ever recorded. Uses a separate, dedicated
  // tenant/project so it never collides with the "visitor_analytics flips to
  // completed once a site_sessions row is recorded" case (which intentionally
  // tests the OTHER, independent path to completion).
  it("visitor_analytics flips to completed once tracking setup is verified, even with zero real visitor sessions ever", async () => {
    const client = await realPool.connect();
    const VERIFY_TENANT = randomUUID();
    const VERIFY_PROJECT = randomUUID();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO tenants (id, slug, name) VALUES ($1, $2, $3)`, [
        VERIFY_TENANT,
        `journey-verify-test-${VERIFY_TENANT.slice(0, 8)}`,
        "Journey Tracking Verify Test Tenant",
      ]);
      await client.query(`INSERT INTO projects (id, tenant_id, name, slug) VALUES ($1, $2, $3, $4)`, [
        VERIFY_PROJECT,
        VERIFY_TENANT,
        "Journey Tracking Verify Test Project",
        `journey-verify-test-${VERIFY_PROJECT.slice(0, 8)}`,
      ]);
      await client.query("COMMIT");

      await withTenantContext(client, VERIFY_TENANT, async () => {
        const before = await computeAllJourneyStageSignals(client, VERIFY_TENANT, VERIFY_PROJECT);
        expect(before.find((s) => s.key === "visitor_analytics")?.status).toBe("not_started");

        await client.query(
          `INSERT INTO project_profiles (tenant_id, project_id, tracking_verified_at) VALUES ($1, $2, now())`,
          [VERIFY_TENANT, VERIFY_PROJECT],
        );

        const after = await computeAllJourneyStageSignals(client, VERIFY_TENANT, VERIFY_PROJECT);
        const stage = after.find((s) => s.key === "visitor_analytics");
        expect(stage?.status).toBe("completed");
        expect(stage?.evidence).toContain("tracking setup verified");
      });
    } finally {
      await realPool.query(`DELETE FROM tenants WHERE id = $1`, [VERIFY_TENANT]);
      client.release();
    }
  });

  it("outreach flips to completed once an outreach sequence exists", async () => {
    const client = await realPool.connect();
    try {
      await withTenantContext(client, TENANT, async () => {
        await client.query(`INSERT INTO sequences (tenant_id, project_id, name) VALUES ($1, $2, $3)`, [
          TENANT,
          PROJECT,
          "Test Sequence",
        ]);
        const signals = await computeAllJourneyStageSignals(client, TENANT, PROJECT);
        const stage = signals.find((s) => s.key === "outreach");
        expect(stage?.status).toBe("completed");
        expect(stage?.evidence).toContain("outreach sequence");
      });
    } finally {
      client.release();
    }
  });

  it("lead_generation flips to completed once a lead has a lead_scores row", async () => {
    const client = await realPool.connect();
    try {
      await withTenantContext(client, TENANT, async () => {
        const lead = await client.query<{ id: string }>(
          `INSERT INTO leads (tenant_id, project_id, name, email) VALUES ($1, $2, $3, $4) RETURNING id`,
          [TENANT, PROJECT, "Test Lead", `lead-${randomUUID()}@example.com`],
        );
        await client.query(
          `INSERT INTO lead_scores (tenant_id, project_id, lead_id, total_score, why_summary)
           VALUES ($1, $2, $3, 75, 'real why summary')`,
          [TENANT, PROJECT, lead.rows[0].id],
        );
        const signals = await computeAllJourneyStageSignals(client, TENANT, PROJECT);
        const stage = signals.find((s) => s.key === "lead_generation");
        expect(stage?.status).toBe("completed");
        expect(stage?.evidence).toBe("1 scored lead(s)");
      });
    } finally {
      client.release();
    }
  });

  // Nine-stage visual Growth Journey redesign — lead_generation's new
  // in_progress tier: weekly discovery automation is turned on, but no
  // organization has been discovered/scored yet. Uses a dedicated
  // tenant/project so it never collides with the "flips to completed" test
  // above.
  it("lead_generation shows in_progress (not not_started) once weekly discovery automation is enabled, with zero discovered/scored leads", async () => {
    const client = await realPool.connect();
    const AUTOMATION_TENANT = randomUUID();
    const AUTOMATION_PROJECT = randomUUID();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO tenants (id, slug, name) VALUES ($1, $2, $3)`, [
        AUTOMATION_TENANT,
        `journey-automation-test-${AUTOMATION_TENANT.slice(0, 8)}`,
        "Journey Discovery Automation Test Tenant",
      ]);
      await client.query(`INSERT INTO projects (id, tenant_id, name, slug) VALUES ($1, $2, $3, $4)`, [
        AUTOMATION_PROJECT,
        AUTOMATION_TENANT,
        "Journey Discovery Automation Test Project",
        `journey-automation-test-${AUTOMATION_PROJECT.slice(0, 8)}`,
      ]);
      await client.query("COMMIT");

      await withTenantContext(client, AUTOMATION_TENANT, async () => {
        await client.query(
          `INSERT INTO discovery_automation_settings (tenant_id, project_id, enabled) VALUES ($1, $2, true)`,
          [AUTOMATION_TENANT, AUTOMATION_PROJECT],
        );
        const signals = await computeAllJourneyStageSignals(client, AUTOMATION_TENANT, AUTOMATION_PROJECT);
        const stage = signals.find((s) => s.key === "lead_generation");
        expect(stage?.status).toBe("in_progress");
        expect(stage?.evidence).toContain("automation is enabled");
      });
    } finally {
      await realPool.query(`DELETE FROM tenants WHERE id = $1`, [AUTOMATION_TENANT]);
      client.release();
    }
  });

  it("marketing_engagement flips to completed once a campaign exists", async () => {
    const client = await realPool.connect();
    try {
      await withTenantContext(client, TENANT, async () => {
        await client.query(`INSERT INTO campaigns (tenant_id, project_id, name) VALUES ($1, $2, $3)`, [
          TENANT,
          PROJECT,
          "Test Campaign",
        ]);
        const signals = await computeAllJourneyStageSignals(client, TENANT, PROJECT);
        const stage = signals.find((s) => s.key === "marketing_engagement");
        expect(stage?.status).toBe("completed");
        expect(stage?.evidence).toContain("campaign");
      });
    } finally {
      client.release();
    }
  });

  it("sales_conversion flips to completed once a deal exists", async () => {
    const client = await realPool.connect();
    try {
      await withTenantContext(client, TENANT, async () => {
        const lead = await client.query<{ id: string }>(
          `INSERT INTO leads (tenant_id, project_id, name, email) VALUES ($1, $2, $3, $4) RETURNING id`,
          [TENANT, PROJECT, "Deal Lead", `deal-lead-${randomUUID()}@example.com`],
        );
        await client.query(`INSERT INTO deals (tenant_id, project_id, lead_id) VALUES ($1, $2, $3)`, [
          TENANT,
          PROJECT,
          lead.rows[0].id,
        ]);
        const signals = await computeAllJourneyStageSignals(client, TENANT, PROJECT);
        const stage = signals.find((s) => s.key === "sales_conversion");
        expect(stage?.status).toBe("completed");
        expect(stage?.evidence).toBe("1 deal(s) in the pipeline");
      });
    } finally {
      client.release();
    }
  });

  // Growth Journey Stage 8/9 fix — the key behavior change: completing
  // "sales setup" (sales_pipeline_setup activated) must be enough on its
  // own, with ZERO deals/conversations/tasks, no activity required. Uses a
  // separate, dedicated tenant/project so it never collides with the
  // "sales_conversion flips to completed once a deal exists" case above
  // (that test's PROJECT already has a real deal by this point in the
  // suite).
  it("sales_conversion flips to completed once the sales pipeline is activated, even with zero deals/conversations/tasks", async () => {
    const client = await realPool.connect();
    const SETUP_TENANT = randomUUID();
    const SETUP_PROJECT = randomUUID();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO tenants (id, slug, name) VALUES ($1, $2, $3)`, [
        SETUP_TENANT,
        `journey-setup-test-${SETUP_TENANT.slice(0, 8)}`,
        "Journey Pipeline Setup Test Tenant",
      ]);
      await client.query(`INSERT INTO projects (id, tenant_id, name, slug) VALUES ($1, $2, $3, $4)`, [
        SETUP_PROJECT,
        SETUP_TENANT,
        "Journey Pipeline Setup Test Project",
        `journey-setup-test-${SETUP_PROJECT.slice(0, 8)}`,
      ]);
      await client.query("COMMIT");

      await withTenantContext(client, SETUP_TENANT, async () => {
        const before = await computeAllJourneyStageSignals(client, SETUP_TENANT, SETUP_PROJECT);
        expect(before.find((s) => s.key === "sales_conversion")?.status).toBe("not_started");

        await client.query(
          `INSERT INTO sales_pipeline_setup (tenant_id, project_id, activated_by) VALUES ($1, $2, NULL)`,
          [SETUP_TENANT, SETUP_PROJECT],
        );

        const after = await computeAllJourneyStageSignals(client, SETUP_TENANT, SETUP_PROJECT);
        const stage = after.find((s) => s.key === "sales_conversion");
        expect(stage?.status).toBe("completed");
        expect(stage?.evidence).toContain("sales pipeline set up and ready");
      });
    } finally {
      await realPool.query(`DELETE FROM tenants WHERE id = $1`, [SETUP_TENANT]);
      client.release();
    }
  });

  it("growth_optimization flips to completed once a growth experiment exists", async () => {
    const client = await realPool.connect();
    try {
      await withTenantContext(client, TENANT, async () => {
        await client.query(
          `INSERT INTO growth_experiments
             (tenant_id, project_id, name, target_entity_type, target_entity_id, variants, primary_metric_event)
           VALUES ($1, $2, $3, 'landing_page', $4,
                   '[{"key":"control","label":"Control","weight":50},{"key":"variant_b","label":"B","weight":50}]'::jsonb,
                   'form_submit')`,
          [TENANT, PROJECT, "Test Experiment", randomUUID()],
        );
        const signals = await computeAllJourneyStageSignals(client, TENANT, PROJECT);
        const stage = signals.find((s) => s.key === "growth_optimization");
        expect(stage?.status).toBe("completed");
        expect(stage?.evidence).toContain("growth experiment");
      });
    } finally {
      client.release();
    }
  });
});

if (!schemaReady) {
  describe("Growth Journey stage signals — real DB tests skipped", () => {
    it("documents why (real DB not reachable, or migration 650 not applied)", () => {
      expect(schemaReadyReason.length).toBeGreaterThan(0);
    });
  });
}
