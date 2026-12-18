import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { verifyOrganizationWebsite } from "../src/agents/companyVerification.js";
import { CrawlServiceUnreachableError, type CrawlBackend, type CrawlFetchResult } from "../src/agents/websiteCrawler.js";

/**
 * Real-Postgres integration test for the never-downgrade state-transition
 * guard in companyVerification.ts. Same convention as apps/api/test/
 * integrationTenantIsolation.test.ts: a genuine pg.Client against the real,
 * running database (no mocked query), gracefully SKIPPED (not faked) if
 * organization_verification_evidence/verification_state
 * (741_create_organization_verification_evidence.sql) isn't present yet.
 *
 * This exists because the mocked-query unit tests in companyVerification.test.ts
 * can only assert what PARAMETERS were sent into the UPDATE statement — they
 * cannot catch a bug in the SQL CASE expression itself (the actual guard
 * logic), since a mock never evaluates SQL. A real regression WAS found this
 * way during live validation: a second consecutive transient failure moved
 * verification_state from 'reverification_required' down to
 * 'verification_failed' — state "flapping" on repeated identical failures,
 * which the spec's never-downgrade rule forbids just as much as a one-shot
 * downgrade. Fixed by treating 'reverification_required' as itself a
 * protected, stable bucket against further transient failures.
 */
const REAL_DB_URL = process.env.DATABASE_URL ?? "postgres://devlaunch:devlaunch@localhost:5432/devlaunch_dev";

const TENANT_ID = "00000000-0000-4000-8000-000000000001";
const PROJECT_ID = "00000000-0000-4000-8000-000000000002";
const DISCOVERY_SOURCE_ID = "00000000-0000-4000-8000-000000000003";

let client: pg.Client;
let schemaReady = false;
let orgId = "";

const transientFailureBackend: CrawlBackend = {
  async fetchPage(): Promise<CrawlFetchResult> {
    throw new CrawlServiceUnreachableError("http://crawl4ai.invalid", new Error("simulated transient failure"));
  },
};

const successBackend: CrawlBackend = {
  async fetchPage(url: string): Promise<CrawlFetchResult> {
    return { url, statusCode: 200, html: "<h1>Integration Test Org</h1><p>Real content.</p>", title: "Home" };
  },
};

beforeAll(async () => {
  client = new pg.Client({ connectionString: REAL_DB_URL });
  await client.connect();
  const check = await client.query<{ col: string | null }>(
    `SELECT column_name AS col FROM information_schema.columns
     WHERE table_name = 'discovered_organizations' AND column_name = 'verification_state'`,
  );
  schemaReady = check.rowCount === 1;
  if (!schemaReady) {
    // eslint-disable-next-line no-console
    console.warn(
      "[companyVerificationNeverDowngrade.integration.test.ts] SKIPPED: discovered_organizations.verification_state " +
        "does not exist on this database yet — migration 741_create_organization_verification_evidence has not been applied.",
    );
    return;
  }

  // Self-contained fixtures: a disposable tenant/project/discovery_source/
  // organization, created and torn down entirely within this test file, so
  // it never depends on (or pollutes) any real tenant's data.
  await client.query(`INSERT INTO tenants (id, slug, name) VALUES ($1, 'never-downgrade-it-test', 'Never Downgrade IT Test') ON CONFLICT (id) DO NOTHING`, [
    TENANT_ID,
  ]);
  await client.query(`INSERT INTO projects (id, tenant_id, name, slug) VALUES ($1, $2, 'IT Test Project', 'never-downgrade-it-test-project') ON CONFLICT (id) DO NOTHING`, [
    PROJECT_ID,
    TENANT_ID,
  ]);
  await client.query(
    `INSERT INTO discovery_sources (id, tenant_id, project_id, connector_type, name, config) VALUES ($1, $2, $3, 'public_directory', 'IT Test Source', '{}'::jsonb) ON CONFLICT (id) DO NOTHING`,
    [DISCOVERY_SOURCE_ID, TENANT_ID, PROJECT_ID],
  );
  const org = await client.query<{ id: string }>(
    `INSERT INTO discovered_organizations
       (tenant_id, project_id, discovery_source_id, name, domain, normalized_domain, normalized_name, source_url, verification_state, website_status)
     VALUES ($1, $2, $3, 'Integration Test Org', 'neverdowngradeittest.invalid', 'neverdowngradeittest.invalid', 'integration test org', 'https://neverdowngradeittest.invalid', 'verified', 'verified')
     RETURNING id`,
    [TENANT_ID, PROJECT_ID, DISCOVERY_SOURCE_ID],
  );
  orgId = org.rows[0].id;
});

afterAll(async () => {
  if (schemaReady) {
    // discovered_organizations -> tenants/projects/discovery_sources all
    // CASCADE on delete (027/720's FKs), so deleting the tenant alone is
    // enough to clean up every fixture row this test created.
    await client.query(`DELETE FROM tenants WHERE id = $1`, [TENANT_ID]);
  }
  await client.end();
});

describe("companyVerification.ts never-downgrade guard — real Postgres", () => {
  it("never downgrades 'verified', and never flaps between reverification_required and a weaker state across repeated transient failures", async () => {
    if (!schemaReady) return;

    const input = { tenantId: TENANT_ID, projectId: PROJECT_ID, organizationId: orgId, organizationName: "Integration Test Org", domain: "neverdowngradeittest.invalid" };

    // Sanity: starts 'verified'.
    const before = await client.query<{ verification_state: string; website_status: string }>(
      `SELECT verification_state, website_status FROM discovered_organizations WHERE id = $1`,
      [orgId],
    );
    expect(before.rows[0].verification_state).toBe("verified");

    // Attempt 1: transient failure. Must protect 'verified' -> 'reverification_required'.
    const outcome1 = await verifyOrganizationWebsite(client, input, "http://crawl4ai.invalid", {
      backend: transientFailureBackend,
      reachabilityProbe: null,
    });
    expect(outcome1.verificationState).toBe("reverification_required");

    const afterFirst = await client.query<{ verification_state: string; website_status: string }>(
      `SELECT verification_state, website_status FROM discovered_organizations WHERE id = $1`,
      [orgId],
    );
    expect(afterFirst.rows[0].verification_state).toBe("reverification_required");
    expect(afterFirst.rows[0].website_status).toBe("verified"); // never touched

    // Attempt 2: a SECOND consecutive transient failure. Must NOT flap down
    // to 'verification_failed' — this is the real bug found via live testing.
    const outcome2 = await verifyOrganizationWebsite(client, input, "http://crawl4ai.invalid", {
      backend: transientFailureBackend,
      reachabilityProbe: null,
    });
    expect(outcome2.verificationState).toBe("reverification_required");

    const afterSecond = await client.query<{ verification_state: string; website_status: string }>(
      `SELECT verification_state, website_status FROM discovered_organizations WHERE id = $1`,
      [orgId],
    );
    expect(afterSecond.rows[0].verification_state).toBe("reverification_required");
    expect(afterSecond.rows[0].website_status).toBe("verified");

    // Attempt 3: a genuine successful re-check must still be able to clear
    // 'reverification_required' back to 'verified' — the guard protects
    // against weaker/transient results, never against real confirmation.
    const outcome3 = await verifyOrganizationWebsite(client, input, "http://crawl4ai.invalid", {
      backend: successBackend,
      paths: ["/"],
      reachabilityProbe: null,
    });
    expect(outcome3.status).toBe("verified");
    expect(outcome3.verificationState).toBe("verified");

    // Real evidence trail: 2 failed attempts + 1 successful identity match,
    // all honestly persisted, nothing fabricated or deduped away.
    const evidence = await client.query<{ evidence_type: string; verification_result: string }>(
      `SELECT evidence_type, verification_result FROM organization_verification_evidence WHERE organization_id = $1 ORDER BY created_at`,
      [orgId],
    );
    expect(evidence.rows.filter((r) => r.verification_result === "failed_attempt")).toHaveLength(2);
    expect(evidence.rows.some((r) => r.evidence_type === "name_domain_match" && r.verification_result === "supports")).toBe(true);
  });

  it("two concurrent verification attempts on the same organization — a slow transient failure can't overwrite a faster, newer success that already committed 'verified'", async () => {
    if (!schemaReady) return;

    // Independent pg connections (not the shared `client`), so these two
    // calls genuinely run as concurrent transactions against Postgres, not
    // sequential calls on one connection — the real-world scenario (two
    // worker processes picking up the same re-verification job) this test
    // exists to prove the guard survives.
    const clientA = new pg.Client({ connectionString: REAL_DB_URL });
    const clientB = new pg.Client({ connectionString: REAL_DB_URL });
    await clientA.connect();
    await clientB.connect();

    const input = { tenantId: TENANT_ID, projectId: PROJECT_ID, organizationId: orgId, organizationName: "Integration Test Org", domain: "neverdowngradeittest.invalid" };

    try {
      // Job A: a transient failure, artificially slowed so its UPDATE lands
      // AFTER job B's success has already committed — the exact ordering
      // that would silently clobber 'verified' with a weaker result if the
      // guard only worked on "first write wins" rather than re-evaluating
      // the row's live value at UPDATE time.
      const jobA = (async () => {
        await clientA.query("BEGIN");
        await clientA.query("SELECT set_config('app.current_tenant_id', $1, true)", [TENANT_ID]);
        const outcome = await verifyOrganizationWebsite(clientA, input, "http://crawl4ai.invalid", {
          backend: {
            async fetchPage() {
              await new Promise((r) => setTimeout(r, 400));
              throw new CrawlServiceUnreachableError("http://crawl4ai.invalid", new Error("simulated slow transient failure"));
            },
          },
          reachabilityProbe: null,
        });
        await clientA.query("COMMIT");
        return outcome;
      })();

      // Job B: a real success, starts slightly after A but finishes well
      // before it.
      const jobB = (async () => {
        await new Promise((r) => setTimeout(r, 30));
        await clientB.query("BEGIN");
        await clientB.query("SELECT set_config('app.current_tenant_id', $1, true)", [TENANT_ID]);
        const outcome = await verifyOrganizationWebsite(clientB, input, "http://crawl4ai.invalid", {
          backend: successBackend,
          paths: ["/"],
          reachabilityProbe: null,
        });
        await clientB.query("COMMIT");
        return outcome;
      })();

      const [outcomeA, outcomeB] = await Promise.all([jobA, jobB]);
      expect(outcomeB.verificationState).toBe("verified"); // B's own view at the time it committed

      // The decisive assertion: after BOTH concurrent transactions have
      // committed, regardless of interleaving, the row must not be left
      // worse than B's confirmed 'verified' result just because A (weaker,
      // transient) happened to commit last.
      const final = await client.query<{ verification_state: string; website_status: string }>(
        `SELECT verification_state, website_status FROM discovered_organizations WHERE id = $1`,
        [orgId],
      );
      expect(final.rows[0].verification_state).toBe("verified");
      expect(final.rows[0].website_status).toBe("verified");
      expect(outcomeA.verificationState).not.toBe("verification_failed");
    } finally {
      await clientA.end();
      await clientB.end();
    }
  });
});
