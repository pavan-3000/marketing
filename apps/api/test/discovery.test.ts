import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

// Same mocking pattern as campaigns.test.ts / projects.test.ts /
// tenantMiddleware.test.ts: fake the pg pool so these are true unit tests
// with no real Postgres, and no real DNS calls either (verifyEmail takes
// an injectable resolver for the route-level tests).
const queryMock = vi.fn();
const releaseMock = vi.fn();
const connectMock = vi.fn(async () => ({ query: queryMock, release: releaseMock }));

vi.mock("../src/db/pool.js", () => ({
  pool: { connect: connectMock },
}));

const discoverMock = vi.fn();
vi.mock("@devlaunch/agent-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@devlaunch/agent-sdk")>();
  return {
    ...actual,
    getConnector: vi.fn((id: string) => {
      if (id === "public-directory") {
        return {
          id: "public-directory",
          type: "public_directory",
          termsNote: "test terms",
          defaultRateLimitPerMinute: 10,
          discover: discoverMock,
        };
      }
      if (id === "apollo-company-search" || id === "google-search") {
        return {
          id,
          type: "licensed_api",
          termsNote: "test terms",
          defaultRateLimitPerMinute: 10,
          discover: discoverMock,
        };
      }
      return undefined;
    }),
  };
});

// promote-to-lead's P0 fix routes through the single shared qualification
// gate + ingestion path (same convention as chatwootWebhooks.test.ts) —
// their own internals are already covered by leadQualification.test.ts /
// leadIngestion.test.ts, so this file tests only promote-to-lead's own
// orchestration: does it call the gate, does it block on failure, does it
// route a real success through ingestLead.
const ingestLeadMock = vi.fn(async () => ({ id: "lead-1", createdAt: "2026-01-01T00:00:00.000Z" }));
vi.mock("../src/lib/leadIngestion.js", () => ({
  ingestLead: (...args: unknown[]) => ingestLeadMock(...args),
}));

const checkLeadQualificationGateMock = vi.fn(async () => ({
  gated: true,
  qualified: true,
  organizationId: null,
  status: "qualified" as const,
  reasons: [] as string[],
}));
vi.mock("../src/lib/leadQualification.js", () => ({
  checkLeadQualificationGate: (...args: unknown[]) => checkLeadQualificationGateMock(...args),
}));

const { discoverySourcesRouter, discoveredOrganizationsRouter, rankContactsForPromotion } = await import(
  "../src/routes/discovery.js"
);
const { errorHandler } = await import("../src/middleware/errorHandler.js");
const { verifyEmail, isSyntaxValid, isRoleBasedLocalPart } = await import("../src/lib/emailVerification.js");
const { normalizePhone, isPlausibleE164 } = await import("../src/lib/phoneVerification.js");
const { normalizeDomain, normalizeOrgName, normalizeEmail } = await import("../src/lib/dedup.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(
    "/api/v1/tenants/:tenantId/projects/:projectId/discovery-sources",
    discoverySourcesRouter,
  );
  app.use(
    "/api/v1/tenants/:tenantId/projects/:projectId/discovered-organizations",
    discoveredOrganizationsRouter,
  );
  app.use(errorHandler);
  return app;
}

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";
const ORG_1 = "66666666-6666-6666-6666-666666666666";
const USER_1 = "user-1";

beforeEach(() => {
  queryMock.mockReset();
  releaseMock.mockReset();
  connectMock.mockClear();
  discoverMock.mockReset();
  ingestLeadMock.mockReset();
  ingestLeadMock.mockResolvedValue({ id: "lead-1", createdAt: "2026-01-01T00:00:00.000Z" });
  checkLeadQualificationGateMock.mockReset();
  checkLeadQualificationGateMock.mockResolvedValue({
    gated: true,
    qualified: true,
    organizationId: null,
    status: "qualified",
    reasons: [],
  });
});

function mockMembership(role = "owner") {
  return [
    undefined, // BEGIN
    undefined, // set_config
    { rowCount: 1, rows: [{ id: "m1", role, status: "active" }] }, // membership
  ];
}

function queueResponses(responses: unknown[]) {
  for (const r of responses) {
    queryMock.mockResolvedValueOnce(r);
  }
}

describe("emailVerification", () => {
  it("flags syntactically invalid emails as invalid", async () => {
    const result = await verifyEmail("not-an-email");
    expect(result.syntaxValid).toBe(false);
    expect(result.verificationStatus).toBe("invalid");
  });

  it("accepts well-formed addresses as syntax-valid", () => {
    expect(isSyntaxValid("jane.doe+tag@example.com")).toBe(true);
    expect(isSyntaxValid("bad..dots@example.com")).toBe(false);
    expect(isSyntaxValid("missing-at-sign.com")).toBe(false);
    expect(isSyntaxValid("spaced out@example.com")).toBe(false);
  });

  it("detects common role-based local-parts", () => {
    expect(isRoleBasedLocalPart("info")).toBe(true);
    expect(isRoleBasedLocalPart("support")).toBe(true);
    expect(isRoleBasedLocalPart("jane.doe")).toBe(false);
  });

  it("returns verified when MX records are found and the local-part isn't role-based", async () => {
    const resolver = { resolveMx: vi.fn(async () => [{ exchange: "mx.example.com", priority: 10 }]) };
    const result = await verifyEmail("jane.doe@example.com", { resolver });
    expect(result.mxFound).toBe(true);
    expect(result.isRoleBased).toBe(false);
    expect(result.verificationStatus).toBe("verified");
  });

  it("returns role_based when MX is found but the local-part is a generic inbox", async () => {
    const resolver = { resolveMx: vi.fn(async () => [{ exchange: "mx.example.com", priority: 10 }]) };
    const result = await verifyEmail("info@example.com", { resolver });
    expect(result.verificationStatus).toBe("role_based");
  });

  it("handles DNS lookup failure gracefully (no throw) and returns risky, not a crash", async () => {
    const resolver = {
      resolveMx: vi.fn(async () => {
        throw new Error("ENOTFOUND flaky-dns.example");
      }),
    };
    await expect(verifyEmail("someone@flaky-dns.example", { resolver })).resolves.toMatchObject({
      mxFound: false,
      verificationStatus: "risky",
    });
  });
});

describe("phoneVerification", () => {
  it("normalizes formatted numbers into E.164 shape", () => {
    expect(normalizePhone("+1 (415) 555-0132")).toBe("+14155550132");
    expect(normalizePhone("00 44 20 7946 0958")).toBe("+442079460958");
  });

  it("rejects numbers without a usable country code or plus prefix", () => {
    expect(normalizePhone("5550132")).toBeNull();
    expect(normalizePhone("")).toBeNull();
  });

  it("flags implausible lengths", () => {
    expect(isPlausibleE164("+1234")).toBe(false);
    expect(isPlausibleE164("+14155550132")).toBe(true);
  });
});

describe("dedup normalization", () => {
  it("normalizes domains, stripping protocol/www/trailing slash", () => {
    expect(normalizeDomain("https://www.Example.com/")).toBe("example.com");
    expect(normalizeDomain("Example.COM")).toBe("example.com");
    expect(normalizeDomain("not a domain")).toBeNull();
    expect(normalizeDomain(undefined)).toBeNull();
  });

  it("normalizes org names, stripping common legal suffixes", () => {
    expect(normalizeOrgName("Acme Corp, Inc.")).toBe("acme");
    expect(normalizeOrgName("Beta Solutions Pvt Ltd")).toBe("beta solutions");
    expect(normalizeOrgName("  Gamma   LLC  ")).toBe("gamma");
  });

  it("strips the combined 'Pty Ltd' suffix (AU/NZ/ZA) as one unit instead of leaving 'pty' dangling", () => {
    // Before the fix, only the trailing "ltd" was recognized as a suffix,
    // so "Acme Pty Ltd" normalized to "acme pty" — one word short of
    // matching the same company listed elsewhere as plain "Acme", which
    // meant findDuplicateOrganization's name-fallback match silently missed
    // real duplicates for every AU/NZ/ZA-incorporated company.
    expect(normalizeOrgName("Acme Pty Ltd")).toBe("acme");
    expect(normalizeOrgName("Acme Pty. Ltd.")).toBe("acme");
    expect(normalizeOrgName("Acme")).toBe("acme");
  });

  it("normalizes emails to lowercase+trimmed", () => {
    expect(normalizeEmail("  Jane.Doe@Example.COM ")).toBe("jane.doe@example.com");
    expect(normalizeEmail(null)).toBeNull();
  });
});

describe("tenant isolation", () => {
  it("denies GET /discovery-sources when the caller has no active membership in the requested tenant", async () => {
    const app = buildApp();
    queueResponses([
      undefined, // BEGIN
      undefined, // set_config
      { rowCount: 0, rows: [] }, // no active membership row
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-sources`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(403);
  });

  it("denies GET /discovered-organizations the same way", async () => {
    const app = buildApp();
    queueResponses([undefined, undefined, { rowCount: 0, rows: [] }]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovered-organizations`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(403);
  });

  it("denies running a discovery source the same way (never reaches the connector)", async () => {
    const app = buildApp();
    queueResponses([undefined, undefined, { rowCount: 0, rows: [] }]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-sources/77777777-7777-7777-7777-777777777777/run`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(403);
    expect(discoverMock).not.toHaveBeenCalled();
  });
});

describe("GET /discovery-sources — Sprint 1.4 customer-facing category abstraction", () => {
  it("maps each connector_type/provider to a customer-facing category without removing the internal fields", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      {
        rowCount: 3,
        rows: [
          { id: "s1", connector_type: "public_directory", config: {}, name: "college in India" },
          { id: "s2", connector_type: "licensed_api", config: { provider: "tavily" }, name: "Tavily source" },
          { id: "s3", connector_type: "licensed_api", config: { provider: "apollo" }, name: "Apollo source" },
        ],
      },
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-sources`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    const categories = res.body.discoverySources.map((s: { category: string }) => s.category);
    expect(categories).toEqual(["Business directories", "Public web research", "Connected business data"]);
    // Internal fields stay present — this is an additive abstraction, not a
    // replacement; an admin/diagnostics view still has everything it needs.
    expect(res.body.discoverySources[1].connector_type).toBe("licensed_api");
    expect(res.body.discoverySources[1].config.provider).toBe("tavily");
  });

  it("Sprint 1.5: a non-admin caller (viewer) never receives connector_type/config.provider/health internals in the response body", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership("viewer"),
      { rowCount: 1, rows: [{}] }, // project exists
      {
        rowCount: 1,
        rows: [
          {
            id: "s2",
            connector_type: "licensed_api",
            config: { provider: "tavily", industry: "education", geography: "India" },
            name: "Engineering colleges in India (Tavily)",
            enabled: true,
            health_status: "degraded",
            consecutive_failures: 2,
            last_health_checked_at: "2026-11-27T00:00:00Z",
          },
        ],
      },
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-sources`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    const source = res.body.discoverySources[0];
    expect(source.category).toBe("Public web research");
    expect(source.availability).toBe("unavailable"); // degraded -> unavailable, never the raw circuit-breaker state
    expect(source.connector_type).toBeUndefined();
    expect(source.health_status).toBeUndefined();
    expect(source.consecutive_failures).toBeUndefined();
    expect(source.last_health_checked_at).toBeUndefined();
    expect(source.config.provider).toBeUndefined(); // "tavily" never reaches a non-admin caller
    expect(JSON.stringify(res.body)).not.toContain("tavily");
  });

  it("Sprint 1.5: an admin caller (owner/admin) still receives the full diagnostics shape", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership("admin"),
      { rowCount: 1, rows: [{}] },
      {
        rowCount: 1,
        rows: [{ id: "s2", connector_type: "licensed_api", config: { provider: "tavily" }, name: "Tavily source", health_status: "healthy", consecutive_failures: 0 }],
      },
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-sources`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.body.discoverySources[0].connector_type).toBe("licensed_api");
    expect(res.body.discoverySources[0].health_status).toBe("healthy");
  });
});

describe("discovery-sources route validation", () => {
  it("rejects creating a discovery source with an invalid connector_type", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-sources`)
      .set("X-Dev-User-Id", USER_1)
      .send({ connectorType: "not_a_real_type", name: "Bad source" });

    expect(res.status).toBe(400);
  });

  it("creates a discovery source with valid fields", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ plan: "free" }] }, // enforceQuota: SELECT plan
      { rowCount: 1, rows: [{ count: 0 }] }, // enforceQuota: SELECT COUNT(*) discovery_sources
      {
        rowCount: 1,
        rows: [
          {
            id: "src-1",
            tenant_id: TENANT_A,
            project_id: PROJECT_1,
            connector_type: "public_directory",
            name: "Local restaurants",
            enabled: true,
          },
        ],
      },
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-sources`)
      .set("X-Dev-User-Id", USER_1)
      .send({ connectorType: "public_directory", name: "Local restaurants" });

    expect(res.status).toBe(201);
    expect(res.body.discoverySource.connector_type).toBe("public_directory");
  });

  it("rejects a schema-valid but not-yet-approved connector_type (website_crawl) with a clear 400", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-sources`)
      .set("X-Dev-User-Id", USER_1)
      .send({ connectorType: "website_crawl", name: "Crawl4AI seed list" });

    expect(res.status).toBe(400);
    expect(res.body.message ?? res.body.error).toBeTruthy();

    const insertCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO discovery_sources"),
    );
    expect(insertCall).toBeUndefined();
  });

  it("rejects csv_upload (no upload UI/route wiring yet)", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), { rowCount: 1, rows: [{}] }]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-sources`)
      .set("X-Dev-User-Id", USER_1)
      .send({ connectorType: "csv_upload", name: "x" });

    expect(res.status).toBe(400);
  });

  it("rejects a licensed_api source with no config.provider", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), { rowCount: 1, rows: [{}] }]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-sources`)
      .set("X-Dev-User-Id", USER_1)
      .send({ connectorType: "licensed_api", name: "x" });

    expect(res.status).toBe(400);
  });

  it("rejects a licensed_api source with an unrecognized config.provider", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), { rowCount: 1, rows: [{}] }]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-sources`)
      .set("X-Dev-User-Id", USER_1)
      .send({ connectorType: "licensed_api", name: "x", config: { provider: "not_a_real_provider" } });

    expect(res.status).toBe(400);
  });

  it("accepts a licensed_api source with a valid config.provider (apollo)", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ plan: "free" }] }, // enforceQuota: SELECT plan
      { rowCount: 1, rows: [{ count: 0 }] }, // enforceQuota: SELECT COUNT(*) discovery_sources
      {
        rowCount: 1,
        rows: [
          {
            id: "src-2",
            tenant_id: TENANT_A,
            project_id: PROJECT_1,
            connector_type: "licensed_api",
            name: "Apollo company search",
            enabled: true,
            config: { provider: "apollo" },
          },
        ],
      },
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-sources`)
      .set("X-Dev-User-Id", USER_1)
      .send({ connectorType: "licensed_api", name: "Apollo company search", config: { provider: "apollo" } });

    expect(res.status).toBe(201);
    expect(res.body.discoverySource.connector_type).toBe("licensed_api");
  });
});

describe("discovery-sources run endpoint", () => {
  const SOURCE_1 = "77777777-7777-7777-7777-777777777777";

  it("rejects running a disabled source with 409", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      {
        rowCount: 1,
        rows: [
          { id: SOURCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, connector_type: "public_directory", enabled: false, rate_limit_per_minute: 10, config: {} },
        ],
      },
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-sources/${SOURCE_1}/run`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(409);
    expect(discoverMock).not.toHaveBeenCalled();
  });

  it("runs the public-directory connector and persists a discovered organization", async () => {
    const app = buildApp();
    discoverMock.mockResolvedValueOnce({
      organizations: [
        {
          name: "Springfield Diner",
          domain: "springfielddiner.example",
          sourceUrl: "https://springfielddiner.example",
          discoveredAt: new Date().toISOString(),
          rawMetadata: { source: "openstreetmap-overpass" },
        },
      ],
      contacts: {},
    });

    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      {
        rowCount: 1,
        rows: [
          {
            id: SOURCE_1,
            tenant_id: TENANT_A,
            project_id: PROJECT_1,
            connector_type: "public_directory",
            enabled: true,
            rate_limit_per_minute: 10,
            terms_note: null,
            config: { industry: "restaurant", geography: "Springfield" },
          },
        ],
      },
      undefined, // UPDATE discovery_sources health (real success attempt)
      { rowCount: 0, rows: [] }, // findDuplicateOrganization: by domain -> none
      { rowCount: 0, rows: [] }, // findDuplicateOrganization: by name fallback -> none
      {
        rowCount: 1,
        rows: [{ id: ORG_1, name: "Springfield Diner", domain: "springfielddiner.example" }],
      }, // INSERT discovered_organizations
      { rowCount: 0, rows: [] }, // findPossibleDuplicateOrganization: fuzzy-name candidate scan (none found)
      { rowCount: 0, rows: [] }, // lookupAndCacheDecisionMakers: existing decision_maker_cache row (none yet)
      { rowCount: 0, rows: [] }, // resolveTargetDecisionMakerRoles: no approved icp_profiles row
      { rowCount: 0, rows: [] }, // getIntegrationCredential (hunter) -- not configured
      { rowCount: 0, rows: [] }, // getIntegrationCredential (clearbit) -- not configured
      { rowCount: 0, rows: [] }, // getIntegrationCredential (people_data_labs) -- not configured
      { rowCount: 0, rows: [] }, // getIntegrationCredential (apollo) -- no tenant credential configured
      {
        rowCount: 1,
        rows: [{ id: "dmc-1", organization_id: ORG_1, status: "not_configured", provider: null, contacts: [] }],
      }, // decision_maker_cache upsert
      undefined, // INSERT audit_events
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-sources/${SOURCE_1}/run`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.organizationsFound).toBe(1);
    expect(res.body.organizationsCreated).toBe(1);
    expect(discoverMock).toHaveBeenCalledWith(
      expect.objectContaining({ industry: "restaurant", geography: "Springfield" }),
      expect.objectContaining({ enabled: true }),
    );

    const insertCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO discovered_organizations"),
    );
    expect(insertCall).toBeDefined();

    // Every persisted organization from a /run gets a real connector-sourced
    // row (source_confidence = 'verified') and a real (even if "not
    // configured") decision-maker lookup outcome recorded against it —
    // never silently skipped.
    expect(insertCall?.[1]).toContain("verified");
    expect(res.body.organizations[0].decisionMakerLookup).toMatchObject({ status: "not_configured" });

    const decisionMakerCacheCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO decision_maker_cache"),
    );
    expect(decisionMakerCacheCall).toBeDefined();
  });
});

describe("POST /discovery-sources/run (multi-provider waterfall)", () => {
  const SOURCE_1 = "77777777-7777-7777-7777-777777777777";
  const SOURCE_2 = "99999999-9999-9999-9999-999999999999";
  const ICP_1 = "44444444-4444-4444-4444-444444444444";

  it("tries configured sources in priority order and reports which one answered", async () => {
    const app = buildApp();
    // First source (SOURCE_1) comes back empty, second (SOURCE_2) answers.
    discoverMock
      .mockResolvedValueOnce({ organizations: [], contacts: {} })
      .mockResolvedValueOnce({
        organizations: [
          {
            name: "Acme Inc",
            domain: "acme.com",
            sourceUrl: "https://acme.com",
            discoveredAt: new Date().toISOString(),
            rawMetadata: {},
          },
        ],
        contacts: {},
      });

    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      {
        rowCount: 2,
        rows: [
          { id: SOURCE_1, connector_type: "public_directory", name: "Source A", enabled: true, rate_limit_per_minute: 10, terms_note: null, config: {} },
          { id: SOURCE_2, connector_type: "public_directory", name: "Source B", enabled: true, rate_limit_per_minute: 10, terms_note: null, config: {} },
        ],
      }, // sources by id, in requested order
      undefined, // UPDATE discovery_sources health for Source A (empty result, no throw -> "success")
      undefined, // UPDATE discovery_sources health for Source B (real success)
      { rowCount: 0, rows: [] }, // findDuplicateOrganization: by domain
      { rowCount: 0, rows: [] }, // findDuplicateOrganization: by name fallback
      { rowCount: 1, rows: [{ id: ORG_1, name: "Acme Inc", domain: "acme.com" }] }, // INSERT discovered_organizations
      { rowCount: 0, rows: [] }, // findPossibleDuplicateOrganization: fuzzy-name candidate scan (none found)
      { rowCount: 0, rows: [] }, // lookupAndCacheDecisionMakers: existing decision_maker_cache row (none yet)
      { rowCount: 0, rows: [] }, // resolveTargetDecisionMakerRoles: no approved icp_profiles row
      { rowCount: 0, rows: [] }, // getIntegrationCredential (hunter) -- not configured
      { rowCount: 0, rows: [] }, // getIntegrationCredential (clearbit) -- not configured
      { rowCount: 0, rows: [] }, // getIntegrationCredential (people_data_labs) -- not configured
      { rowCount: 0, rows: [] }, // getIntegrationCredential (apollo) -- no tenant credential configured
      { rowCount: 1, rows: [{ id: "dmc-1", status: "not_configured" }] }, // decision_maker_cache upsert
      undefined, // INSERT audit_events
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-sources/run`)
      .set("X-Dev-User-Id", USER_1)
      .send({ sourceIds: [SOURCE_1, SOURCE_2] });

    expect(res.status).toBe(200);
    expect(res.body.answeredBySourceId).toBe(SOURCE_2);
    expect(res.body.answeredBySourceName).toBe("Source B");
    expect(res.body.attempts).toHaveLength(2);
    expect(res.body.organizationsCreated).toBe(1);
  });

  it("returns a zeroed, honest summary (never fabricated) when every source comes back empty", async () => {
    const app = buildApp();
    discoverMock.mockResolvedValueOnce({ organizations: [], contacts: {} });

    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      {
        rowCount: 1,
        rows: [{ id: SOURCE_1, connector_type: "public_directory", name: "Source A", enabled: true, rate_limit_per_minute: 10, terms_note: null, config: {} }],
      },
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-sources/run`)
      .set("X-Dev-User-Id", USER_1)
      .send({ sourceIds: [SOURCE_1] });

    expect(res.status).toBe(200);
    expect(res.body.answeredBySourceId).toBeNull();
    expect(res.body.organizationsCreated).toBe(0);
    expect(res.body.organizationsFound).toBe(0);
  });

  it("rejects a run with zero enabled sources configured", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 0, rows: [] }, // no enabled sources in the project
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-sources/run`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(400);
  });

  it("targets the search using an accepted ICP profile's firmographics when industry/geography aren't supplied", async () => {
    const app = buildApp();
    discoverMock.mockResolvedValueOnce({ organizations: [], contacts: {} });

    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      {
        rowCount: 1,
        rows: [{ id: SOURCE_1, connector_type: "public_directory", name: "Source A", enabled: true, rate_limit_per_minute: 10, terms_note: null, config: {} }],
      },
      {
        rowCount: 1,
        rows: [{ firmographics: { industries: ["restaurant"], geographies: ["Global (no specific geography detected)"] } }],
      }, // icp_profiles lookup
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-sources/run`)
      .set("X-Dev-User-Id", USER_1)
      .send({ sourceIds: [SOURCE_1], icpProfileId: ICP_1 });

    expect(res.status).toBe(200);
    expect(discoverMock).toHaveBeenCalledWith(
      expect.objectContaining({ industry: "restaurant", geography: undefined }),
      expect.anything(),
    );
  });

  it("expands a composite singular-shape ICP geography into geographyAreas for the public_directory connector (live bug fix: 'geography is required for a public directory search')", async () => {
    const app = buildApp();
    discoverMock.mockResolvedValueOnce({ organizations: [], contacts: {} });

    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      {
        rowCount: 1,
        rows: [{ id: SOURCE_1, connector_type: "public_directory", name: "Source A", enabled: true, rate_limit_per_minute: 10, terms_note: null, config: {} }],
      },
      {
        rowCount: 1,
        rows: [
          {
            firmographics: {
              industries: ["engineering college"],
              geography: "India (Bengaluru, Hyderabad, Chennai, Mumbai, Pune, Delhi NCR, and nationwide remote)",
            },
          },
        ],
      }, // icp_profiles lookup
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-sources/run`)
      .set("X-Dev-User-Id", USER_1)
      .send({ sourceIds: [SOURCE_1], icpProfileId: ICP_1 });

    expect(res.status).toBe(200);
    expect(discoverMock).toHaveBeenCalledWith(
      expect.objectContaining({
        industry: "engineering college",
        geographyAreas: ["Bengaluru", "Hyderabad", "Chennai", "Mumbai", "Pune", "Delhi NCR"],
      }),
      expect.anything(),
    );
  });
});

describe("promote-to-lead", () => {
  const SOURCE_1 = "77777777-7777-7777-7777-777777777777";
  const CONTACT_1 = "88888888-8888-8888-8888-888888888888";

  it("creates a correctly-shaped lead row (routed through the shared ingestLead path) and marks the organization researched", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      {
        rowCount: 1,
        rows: [
          {
            id: ORG_1,
            tenant_id: TENANT_A,
            project_id: PROJECT_1,
            discovery_source_id: SOURCE_1,
            name: "Acme Inc",
            domain: "acme.com",
            source_url: "https://acme.com",
            status: "new",
          },
        ],
      }, // loadOrganizationOr404
      {
        rowCount: 1,
        rows: [
          {
            id: CONTACT_1,
            name: "Jane Doe",
            email: "jane@acme.com",
            role_title: "Owner",
            verification_status: "verified",
            contact_channel: "named_person",
            created_at: new Date().toISOString(),
          },
        ],
      }, // discovered_contacts lookup
      {
        rowCount: 1,
        rows: [
          {
            id: "lead-1",
            tenant_id: TENANT_A,
            project_id: PROJECT_1,
            name: "Jane Doe",
            email: "jane@acme.com",
            company: "acme.com",
            source: "discovery",
            status: "new",
          },
        ],
      }, // SELECT leads (re-fetch after ingestLead)
      { rowCount: 1, rows: [{ id: ORG_1, status: "researched" }] }, // UPDATE discovered_organizations
      undefined, // INSERT audit_events
      { rowCount: 1, rows: [] }, // UPDATE qualified_leads (connects promotion to the qualification gate)
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovered-organizations/${ORG_1}/promote-to-lead`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(201);
    expect(res.body.lead).toMatchObject({ source: "discovery", name: "Jane Doe", email: "jane@acme.com" });
    expect(res.body.organization.status).toBe("researched");

    // P0 fix verification: the strict qualification gate is checked
    // (server-side, from persisted evidence) before any lead is created...
    expect(checkLeadQualificationGateMock).toHaveBeenCalledWith(
      expect.anything(),
      TENANT_A,
      expect.objectContaining({ discoveredOrganizationId: ORG_1 }),
    );
    // ...and the real, shared ingestion path is used instead of a raw
    // INSERT INTO leads, so lead_captured actually fires for this lead too.
    expect(ingestLeadMock).toHaveBeenCalledTimes(1);
    const [ingestCall] = ingestLeadMock.mock.calls;
    expect(ingestCall[0]).toMatchObject({
      tenantId: TENANT_A,
      projectId: PROJECT_1,
      source: "discovery",
      input: expect.objectContaining({ name: "Jane Doe", email: "jane@acme.com" }),
    });

    // Confirmed sprint-audit gap fix: promoting an organization must update
    // any existing qualified_leads row for it to status='promoted' with the
    // real new lead's id — previously these were two disconnected systems.
    const updateQualifiedLeadsCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("UPDATE qualified_leads"),
    );
    expect(updateQualifiedLeadsCall).toBeDefined();
    expect(updateQualifiedLeadsCall?.[1]).toEqual(["lead-1", ORG_1, TENANT_A]);
  });

  it("P0: blocks promotion of an organization that has not passed the strict qualification gate, never calling ingestLead", async () => {
    checkLeadQualificationGateMock.mockResolvedValueOnce({
      gated: true,
      qualified: false,
      organizationId: ORG_1,
      status: "disqualified",
      reasons: ["No decision-maker provider found anyone relevant."],
    });
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      {
        rowCount: 1,
        rows: [{ id: ORG_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Acme Inc", status: "new" }],
      }, // loadOrganizationOr404
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovered-organizations/${ORG_1}/promote-to-lead`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(400);
    expect(res.body.error.message).toContain("No decision-maker provider found anyone relevant.");
    expect(ingestLeadMock).not.toHaveBeenCalled();
    expect(queryMock.mock.calls.some(([sql]) => typeof sql === "string" && sql.includes("UPDATE discovered_organizations"))).toBe(false);
  });

  it("refuses to promote an organization that isn't in status 'new'", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      {
        rowCount: 1,
        rows: [{ id: ORG_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Acme Inc", status: "researched" }],
      },
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovered-organizations/${ORG_1}/promote-to-lead`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(409);
  });
});

describe("POST /discovered-organizations/b2c-contacts (Phase 3 — B2C prospect foundation)", () => {
  it("creates a standalone individual prospect with no organization_id and prospect_type='b2c'", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      {
        rowCount: 1,
        rows: [
          {
            id: "contact-b2c-1",
            tenant_id: TENANT_A,
            project_id: PROJECT_1,
            organization_id: null,
            name: "Jordan Rivera",
            email: null,
            prospect_type: "b2c",
          },
        ],
      }, // INSERT discovered_contacts
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovered-organizations/b2c-contacts`)
      .set("X-Dev-User-Id", USER_1)
      .send({ name: "Jordan Rivera" }); // no email -> verifyEmail (DNS) is never reached

    expect(res.status).toBe(201);
    expect(res.body.contact).toMatchObject({ organization_id: null, prospect_type: "b2c", name: "Jordan Rivera" });

    const insertCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO discovered_contacts"),
    );
    expect(insertCall?.[0]).toContain("'b2c'");
    expect(insertCall?.[1]).toContain(PROJECT_1); // never fabricates a company — organization_id is NULL, only project_id scopes it
  });

  it("rejects a body with no name/email/phone — never collects an unidentifiable prospect", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), { rowCount: 1, rows: [{}] }]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovered-organizations/b2c-contacts`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(400);
  });

  it("dedups an existing B2C contact by email within the tenant (no organization to scope the lookup by)", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ id: "contact-b2c-1", name: "Jordan Rivera", email: "jordan@example.com" }] }, // existing B2C contact lookup
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovered-organizations/b2c-contacts`)
      .set("X-Dev-User-Id", USER_1)
      .send({ name: "Jordan Rivera", email: "jordan@example.com" });

    expect(res.status).toBe(200);
    expect(res.body.duplicate).toBe(true);
    // verifyEmail (real DNS) must never be reached once a duplicate is found.
    const insertCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO discovered_contacts"),
    );
    expect(insertCall).toBeUndefined();
  });
});

describe("POST /discovered-organizations/bulk-promote", () => {
  const ORG_2 = "99999999-9999-9999-9999-999999999999";

  it("promotes each item independently and reports a per-item result, not all-or-nothing", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      // --- item 1 (ORG_1): succeeds ---
      {
        rowCount: 1,
        rows: [
          {
            id: ORG_1,
            tenant_id: TENANT_A,
            project_id: PROJECT_1,
            name: "Acme Inc",
            domain: "acme.com",
            source_url: "https://acme.com",
            status: "new",
          },
        ],
      }, // loadOrganizationOr404
      { rowCount: 0, rows: [] }, // discovered_contacts lookup (none)
      {
        rowCount: 1,
        rows: [{ id: "lead-1", tenant_id: TENANT_A, project_id: PROJECT_1, name: "Acme Inc", source: "discovery", status: "new" }],
      }, // SELECT leads (re-fetch after ingestLead)
      { rowCount: 1, rows: [{ id: ORG_1, status: "researched" }] }, // UPDATE discovered_organizations
      undefined, // INSERT audit_events
      { rowCount: 0, rows: [] }, // UPDATE qualified_leads (no row exists for ORG_1 yet)
      // --- item 2 (ORG_2): already promoted -> 409, caught per-item ---
      {
        rowCount: 1,
        rows: [{ id: ORG_2, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Beta LLC", status: "researched" }],
      }, // loadOrganizationOr404
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovered-organizations/bulk-promote`)
      .set("X-Dev-User-Id", USER_1)
      .send({ items: [{ organizationId: ORG_1 }, { organizationId: ORG_2 }] });

    expect(res.status).toBe(200);
    expect(res.body.succeeded).toBe(1);
    expect(res.body.failed).toBe(1);
    expect(res.body.results).toEqual([
      { organizationId: ORG_1, success: true, leadId: "lead-1" },
      { organizationId: ORG_2, success: false, error: expect.stringContaining("already been") },
    ]);
  });

  it("rejects an empty items array", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), { rowCount: 1, rows: [{}] }]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovered-organizations/bulk-promote`)
      .set("X-Dev-User-Id", USER_1)
      .send({ items: [] });

    expect(res.status).toBe(400);
  });
});

describe("GET /discovered-organizations quality filters", () => {
  it("applies sourceConfidence/provider/minLeadScore filters as additional SQL conditions", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 0, rows: [] }, // list query
    ]);

    const res = await request(app)
      .get(
        `/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovered-organizations` +
          `?sourceConfidence=verified&provider=public_directory&minLeadScore=50`,
      )
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    const listCall = queryMock.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes("FROM discovered_organizations o"));
    expect(listCall).toBeDefined();
    const [sql, params] = listCall as [string, unknown[]];
    expect(sql).toContain("o.source_confidence =");
    expect(sql).toContain("ds.connector_type =");
    expect(sql).toContain("ls.total_score >=");
    expect(params).toContain("verified");
    expect(params).toContain("public_directory");
    expect(params).toContain(50);
  });

  it("rejects an out-of-range minLeadScore", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), { rowCount: 1, rows: [{}] }]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovered-organizations?minLeadScore=150`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(400);
  });

  it("applies maxLeadScore as an additional SQL condition, for the dashboard's fit-tier band filter", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 0, rows: [] }, // list query
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovered-organizations?minLeadScore=40&maxLeadScore=69`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    const listCall = queryMock.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes("FROM discovered_organizations o"));
    expect(listCall).toBeDefined();
    const [sql, params] = listCall as [string, unknown[]];
    expect(sql).toContain("ls.total_score >=");
    expect(sql).toContain("ls.total_score <=");
    expect(params).toContain(40);
    expect(params).toContain(69);
  });

  it("returns the lead's score explanation fields (why_summary/next_research_note/criteria_evidence) alongside lead_score, not just the raw number", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      {
        rowCount: 1,
        rows: [
          {
            id: "org-1",
            lead_score: 75,
            lead_id: "lead-1",
            lead_score_why_summary: "This lead scores 75/100 against the active rubric.",
            lead_score_next_research_note: "Next, look for evidence of: Budget confirmed.",
            lead_score_criteria_evidence: { industry_fit: { score: 75, maxScore: 75, hasEvidence: true } },
            lead_score_computed_at: "2026-01-01T00:00:00.000Z",
            contacts: [],
          },
        ],
      },
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovered-organizations`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    const org = res.body.discoveredOrganizations[0];
    expect(org.lead_score).toBe(75);
    expect(org.lead_score_why_summary).toContain("75/100");
    expect(org.lead_score_next_research_note).toContain("Budget confirmed");
    expect(org.lead_score_criteria_evidence.industry_fit.hasEvidence).toBe(true);
  });
});

describe("GET /discovered-organizations/contacts", () => {
  it("lists contacts across organizations filtered by verificationStatus", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      {
        rowCount: 1,
        rows: [
          {
            id: "contact-1",
            organization_id: ORG_1,
            verification_status: "risky",
            organization_name: "Acme Inc",
            organization_domain: "acme.com",
            organization_status: "new",
          },
        ],
      },
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovered-organizations/contacts?verificationStatus=risky`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.discoveredContacts).toHaveLength(1);
    expect(res.body.discoveredContacts[0].organization_name).toBe("Acme Inc");

    const listCall = queryMock.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes("FROM discovered_contacts c"));
    expect(listCall).toBeDefined();
    const [sql, params] = listCall as [string, unknown[]];
    expect(sql).toContain("c.verification_status =");
    expect(params).toContain("risky");
  });
});

describe("rankContactsForPromotion", () => {
  it("prefers a verified named person over an unverified role inbox", () => {
    const now = new Date().toISOString();
    const ranked = rankContactsForPromotion([
      { verification_status: "role_based", contact_channel: "role_based", created_at: now, id: "a" },
      { verification_status: "verified", contact_channel: "named_person", created_at: now, id: "b" },
    ] as never);
    expect((ranked[0] as { id: string }).id).toBe("b");
  });
});

describe("GET /discovered-organizations/export", () => {
  it("rejects a format other than csv", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), { rowCount: 1, rows: [{}] }]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovered-organizations/export?format=json`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(400);
  });

  it("exports organizations as a real CSV with a header row and one row per organization", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      {
        rowCount: 1,
        rows: [
          {
            name: "Springfield Diner",
            domain: "springfielddiner.example",
            status: "new",
            source_confidence: "verified",
            discovered_at: "2024-01-01T00:00:00.000Z",
            source_url: "https://springfielddiner.example",
          },
        ],
      },
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovered-organizations/export?format=csv`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/csv");
    expect(res.headers["content-disposition"]).toContain("attachment");
    expect(res.text.split("\r\n")[0]).toBe("Name,Domain,Status,Source Confidence,Discovered At,Source URL");
    expect(res.text).toContain("Springfield Diner,springfielddiner.example,new,verified");
  });

  it("exports contacts (joined to their organization) when type=contacts", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      {
        rowCount: 1,
        rows: [
          {
            organization_name: "Acme Inc",
            organization_domain: "acme.com",
            name: "Jane Doe",
            role_title: "Owner",
            email: "jane@acme.com",
            phone: null,
            contact_channel: "named_person",
            verification_status: "verified",
            source_confidence: "verified",
          },
        ],
      },
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovered-organizations/export?format=csv&type=contacts`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.text.split("\r\n")[0]).toBe(
      "Organization,Organization Domain,Contact Name,Role / Title,Email,Phone,Contact Channel,Verification Status,Source Confidence",
    );
    expect(res.text).toContain("Acme Inc,acme.com,Jane Doe,Owner,jane@acme.com");

    const queryCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("FROM discovered_contacts"),
    );
    expect(queryCall?.[0]).toContain("JOIN discovered_organizations");
  });
});

describe("POST /discovered-organizations/:id/decision-makers", () => {
  it("runs the decision-maker waterfall and reports status 'not_configured' (never a fabricated contact)", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      {
        rowCount: 1,
        rows: [{ id: ORG_1, project_id: PROJECT_1, name: "Acme Inc", domain: "acme.com" }],
      }, // loadOrganizationOr404
      { rowCount: 0, rows: [] }, // lookupAndCacheDecisionMakers: existing decision_maker_cache row (none yet)
      { rowCount: 0, rows: [] }, // resolveTargetDecisionMakerRoles: no approved icp_profiles row
      { rowCount: 0, rows: [] }, // getIntegrationCredential (hunter) -- not configured
      { rowCount: 0, rows: [] }, // getIntegrationCredential (clearbit) -- not configured
      { rowCount: 0, rows: [] }, // getIntegrationCredential (people_data_labs) -- not configured
      { rowCount: 0, rows: [] }, // getIntegrationCredential (apollo) -- no tenant credential configured
      {
        rowCount: 1,
        rows: [{ id: "dmc-1", organization_id: ORG_1, status: "not_configured", provider: null, contacts: [] }],
      }, // decision_maker_cache upsert
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovered-organizations/${ORG_1}/decision-makers`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.decisionMakerLookup.status).toBe("not_configured");
    expect(res.body.decisionMakerLookup.contacts).toEqual([]);

    const upsertCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO decision_maker_cache"),
    );
    expect(upsertCall).toBeDefined();
  });

  it("threads a named titleGroups selection through to the response's filtersApplied (spec Phase 6: let the user pick titles per product)", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      {
        rowCount: 1,
        rows: [{ id: ORG_1, project_id: PROJECT_1, name: "Acme Inc", domain: "acme.com" }],
      }, // loadOrganizationOr404
      { rowCount: 0, rows: [] }, // lookupAndCacheDecisionMakers: existing decision_maker_cache row (none yet)
      // NOTE: no resolveTargetDecisionMakerRoles icp_profiles query here — an
      // explicit non-empty titleGroups/jobTitles body always wins and skips it.
      { rowCount: 0, rows: [] }, // getIntegrationCredential (hunter) -- not configured
      { rowCount: 0, rows: [] }, // getIntegrationCredential (clearbit) -- not configured
      { rowCount: 0, rows: [] }, // getIntegrationCredential (people_data_labs) -- not configured
      { rowCount: 0, rows: [] }, // getIntegrationCredential (apollo) -- no tenant credential configured
      {
        rowCount: 1,
        rows: [{ id: "dmc-1", organization_id: ORG_1, status: "not_configured", provider: null, contacts: [] }],
      }, // decision_maker_cache upsert
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovered-organizations/${ORG_1}/decision-makers`)
      .set("X-Dev-User-Id", USER_1)
      .send({ titleGroups: ["technology"] });

    expect(res.status).toBe(200);
    expect(res.body.filtersApplied.jobTitles).toEqual(
      expect.arrayContaining(["cto", "cio", "vp engineering", "it director"]),
    );
  });

  it("falls back to no explicit filter (provider default) when the body is omitted entirely", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] },
      { rowCount: 1, rows: [{ id: ORG_1, project_id: PROJECT_1, name: "Acme Inc", domain: "acme.com" }] },
      { rowCount: 0, rows: [] }, // lookupAndCacheDecisionMakers: existing decision_maker_cache row (none yet)
      { rowCount: 0, rows: [] }, // resolveTargetDecisionMakerRoles: no approved icp_profiles row
      { rowCount: 0, rows: [] }, // getIntegrationCredential (hunter) -- not configured
      { rowCount: 0, rows: [] }, // getIntegrationCredential (clearbit) -- not configured
      { rowCount: 0, rows: [] }, // getIntegrationCredential (people_data_labs) -- not configured
      { rowCount: 0, rows: [] }, // getIntegrationCredential (apollo) -- no tenant credential configured
      { rowCount: 1, rows: [{ id: "dmc-1", organization_id: ORG_1, status: "not_configured", provider: null, contacts: [] }] },
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovered-organizations/${ORG_1}/decision-makers`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.filtersApplied.jobTitles).toBeUndefined();
  });
});

describe("GET /discovered-organizations/decision-maker-title-groups", () => {
  it("returns the named title groups for a dashboard checkbox UI, without needing a project/membership check", async () => {
    const app = buildApp();
    const res = await request(app).get(
      `/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovered-organizations/decision-maker-title-groups`,
    );
    // No membership mocked (this route is deliberately static/public-shaped within the router) — still, requireAuth/requireTenantMembership run first per router.use, so without X-Dev-User-Id this should 401, confirming the route is reached only after auth.
    expect(res.status).toBe(401);
  });

  it("returns executive/sales/marketing/technology groups once authenticated", async () => {
    const app = buildApp();
    queueResponses([...mockMembership()]);
    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovered-organizations/decision-maker-title-groups`)
      .set("X-Dev-User-Id", USER_1);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.titleGroups)).toEqual(
      expect.arrayContaining(["executive", "sales", "marketing", "technology"]),
    );
  });
});

describe("source_confidence on manual-create routes", () => {
  it("defaults a manually-created organization's source_confidence to 'unconfirmed'", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 0, rows: [] }, // no duplicate
      { rowCount: 1, rows: [{ id: ORG_1, name: "Acme Inc", source_confidence: "unconfirmed" }] }, // INSERT
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovered-organizations`)
      .set("X-Dev-User-Id", USER_1)
      .send({ name: "Acme Inc", sourceUrl: "https://directory.example/acme" });

    expect(res.status).toBe(201);
    const insertCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO discovered_organizations"),
    );
    expect(insertCall?.[1]).toContain("unconfirmed");
  });
});

describe("discovered-organizations route validation", () => {
  it("rejects creating an organization without a sourceUrl", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovered-organizations`)
      .set("X-Dev-User-Id", USER_1)
      .send({ name: "Acme Inc" });

    expect(res.status).toBe(400);
  });

  it("returns duplicate:true instead of inserting when a matching domain already exists", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ id: ORG_1, name: "Acme Inc", domain: "acme.com" }] }, // duplicate lookup by domain
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovered-organizations`)
      .set("X-Dev-User-Id", USER_1)
      .send({ name: "Acme Inc", domain: "https://www.acme.com/", sourceUrl: "https://directory.example/acme" });

    expect(res.status).toBe(200);
    expect(res.body.duplicate).toBe(true);
    expect(res.body.organization.id).toBe(ORG_1);

    const insertCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO discovered_organizations"),
    );
    expect(insertCall).toBeUndefined();
  });

  it("rejects creating a contact with neither email, phone, nor name", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ id: ORG_1, project_id: PROJECT_1 }] }, // organization exists
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovered-organizations/${ORG_1}/contacts`)
      .set("X-Dev-User-Id", USER_1)
      .send({ contactChannel: "named_person" });

    expect(res.status).toBe(400);
  });
});
