import { describe, it, expect, vi, beforeEach } from "vitest";

// Mirrors discovery.test.ts's mocking pattern: fake the connector registry
// so these are true unit tests of the waterfall/persistence orchestration,
// independent of any one connector's real implementation. Every
// public_directory source maps to the same connector id, so a single
// discoverMock is queued (mockResolvedValueOnce/mockRejectedValueOnce) in
// the order the waterfall is actually expected to invoke it — a disabled or
// unsupported source never reaches connector.discover at all (it throws
// inside buildDiscoveryWaterfallProviders before that call), so it never
// consumes a slot in that queue.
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
      if (id === "apollo-company-search") {
        return {
          id: "apollo-company-search",
          type: "licensed_api",
          termsNote: "apollo test terms",
          defaultRateLimitPerMinute: 20,
          discover: discoverMock,
        };
      }
      if (id === "google-search") {
        return {
          id: "google-search",
          type: "licensed_api",
          termsNote: "google search test terms",
          defaultRateLimitPerMinute: 10,
          discover: discoverMock,
        };
      }
      if (id === "tavily-search") {
        return {
          id: "tavily-search",
          type: "licensed_api",
          termsNote: "tavily test terms",
          defaultRateLimitPerMinute: 10,
          discover: discoverMock,
        };
      }
      return undefined;
    }),
  };
});

const {
  buildDiscoveryWaterfallProviders,
  runDiscoveryWaterfall,
  persistDiscoveryResult,
  lookupAndCacheDecisionMakers,
  DiscoverySourceUnavailableError,
  classifyDiscoveryWaterfallOutcome,
  categorizeAttemptError,
  redactSecrets,
  persistDiscoverySourceAttempts,
} = await import("../src/lib/discoveryRun.js");

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";
const SOURCE_1 = "77777777-7777-7777-7777-777777777777";
const SOURCE_2 = "88888888-8888-8888-8888-888888888888";
const CAMPAIGN_1 = "55555555-5555-5555-5555-555555555555";
const ORG_1 = "66666666-6666-6666-6666-666666666666";

beforeEach(() => {
  discoverMock.mockReset();
});

function baseSource(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: SOURCE_1,
    connector_type: "public_directory",
    name: "Public directory A",
    enabled: true,
    rate_limit_per_minute: 10,
    terms_note: null,
    config: {},
    ...overrides,
  };
}

describe("buildDiscoveryWaterfallProviders / runDiscoveryWaterfall", () => {
  it("falls through to the second source when the first returns no organizations", async () => {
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

    const sources = [baseSource(), baseSource({ id: SOURCE_2, name: "Public directory B" })];
    const outcome = await runDiscoveryWaterfall(sources, { industry: "restaurant" });

    expect(outcome.answeredBySourceId).toBe(SOURCE_2);
    expect(outcome.answeredBySourceName).toBe("Public directory B");
    expect(outcome.result?.organizations).toHaveLength(1);
    expect(outcome.attempts).toHaveLength(2);
    expect(outcome.attempts[0]).toMatchObject({ provider: "Public directory A", status: "no_result" });
    expect(outcome.attempts[1]).toMatchObject({ provider: "Public directory B", status: "success" });
  });

  it("records a disabled source as an error attempt and keeps going", async () => {
    discoverMock.mockResolvedValueOnce({
      organizations: [
        { name: "Acme Inc", sourceUrl: "https://acme.com", discoveredAt: new Date().toISOString(), rawMetadata: {} },
      ],
      contacts: {},
    });

    const sources = [
      baseSource({ enabled: false }),
      baseSource({ id: SOURCE_2, name: "Public directory B" }),
    ];
    const outcome = await runDiscoveryWaterfall(sources, {});

    expect(outcome.attempts[0].status).toBe("error");
    expect(outcome.answeredBySourceId).toBe(SOURCE_2);
    // The disabled source never reaches connector.discover at all — only
    // one call was made, and it was for the second (enabled) source.
    expect(discoverMock).toHaveBeenCalledTimes(1);
  });

  it("returns null/empty attempts-exhausted when every source is unsupported", async () => {
    const sources = [baseSource({ connector_type: "website_crawl" })];
    const outcome = await runDiscoveryWaterfall(sources, {});

    expect(outcome.result).toBeNull();
    expect(outcome.answeredBySourceId).toBeNull();
    expect(outcome.attempts[0].status).toBe("error");
  });

  it("treats a licensed_api source with no (or an unknown) provider configured as unavailable", async () => {
    const sources = [
      baseSource({ connector_type: "licensed_api", config: {} }),
      baseSource({ id: SOURCE_2, connector_type: "licensed_api", config: { provider: "not_a_real_provider" } }),
    ];
    const outcome = await runDiscoveryWaterfall(sources, {});

    expect(outcome.result).toBeNull();
    expect(outcome.answeredBySourceId).toBeNull();
    expect(outcome.attempts.every((a) => a.status === "error")).toBe(true);
    expect(discoverMock).not.toHaveBeenCalled();
  });

  it("routes a licensed_api source with provider 'apollo' to the apollo-company-search connector with a query/industries/locations input", async () => {
    discoverMock.mockResolvedValueOnce({
      organizations: [
        { name: "Acme Inc", domain: "acme.com", sourceUrl: "https://acme.com", discoveredAt: new Date().toISOString(), rawMetadata: {} },
      ],
      contacts: {},
    });

    const sources = [baseSource({ connector_type: "licensed_api", config: { provider: "apollo" } })];
    const outcome = await runDiscoveryWaterfall(sources, { industry: "fintech", geography: "Austin, TX", limit: 5 });

    expect(outcome.answeredBySourceId).toBe(SOURCE_1);
    expect(discoverMock).toHaveBeenCalledWith(
      expect.objectContaining({
        query: "fintech Austin, TX",
        limit: 5,
        industries: ["fintech"],
        locations: ["Austin, TX"],
      }),
      expect.anything(),
    );
  });

  it("routes a licensed_api source with provider 'google_search' to the google-search connector with a query input", async () => {
    discoverMock.mockResolvedValueOnce({ organizations: [], contacts: {} });

    const sources = [baseSource({ connector_type: "licensed_api", config: { provider: "google_search" } })];
    await runDiscoveryWaterfall(sources, { industry: "fintech", geography: "Austin, TX" });

    expect(discoverMock).toHaveBeenCalledWith(
      expect.objectContaining({ query: "fintech Austin, TX" }),
      expect.anything(),
    );
  });

  it("merges request overrides over a source's own stored config, overrides winning", async () => {
    discoverMock.mockResolvedValueOnce({ organizations: [], contacts: {} });
    const sources = [baseSource({ config: { industry: "stored-industry", geography: "stored-geo" } })];

    await runDiscoveryWaterfall(sources, { industry: "override-industry" });

    expect(discoverMock).toHaveBeenCalledWith(
      expect.objectContaining({ industry: "override-industry", geography: "stored-geo" }),
      expect.anything(),
    );
  });

  it("Sprint 1.4: a licensed_api source with an explicit config.query uses that ICP-specific search intent instead of a generic industry+geography join", async () => {
    discoverMock.mockResolvedValueOnce({ organizations: [], contacts: {} });
    const sources = [
      baseSource({
        connector_type: "licensed_api",
        config: { provider: "tavily", industry: "education", geography: "India", query: "private engineering colleges in India with placement cell" },
      }),
    ];

    await runDiscoveryWaterfall(sources, {});

    expect(discoverMock).toHaveBeenCalledWith(
      expect.objectContaining({ query: "private engineering colleges in India with placement cell" }),
      expect.anything(),
    );
  });

  it("Sprint 1.4: falls back to the industry+geography join when no config.query is set (no behavior change for existing sources)", async () => {
    discoverMock.mockResolvedValueOnce({ organizations: [], contacts: {} });
    const sources = [baseSource({ connector_type: "licensed_api", config: { provider: "tavily", industry: "school", geography: "India" } })];

    await runDiscoveryWaterfall(sources, {});

    expect(discoverMock).toHaveBeenCalledWith(expect.objectContaining({ query: "school India" }), expect.anything());
  });
});

describe("persistDiscoveryResult", () => {
  function fakeTenantDb(responses: unknown[]) {
    const query = vi.fn();
    for (const r of responses) query.mockResolvedValueOnce(r);
    return { query } as unknown as import("pg").PoolClient;
  }

  it("tags a newly-created organization with prospectingCampaignId when supplied", async () => {
    const tenantDb = fakeTenantDb([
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
    ]);

    const discovery = {
      organizations: [
        { name: "Acme Inc", domain: "acme.com", sourceUrl: "https://acme.com", discoveredAt: new Date().toISOString(), rawMetadata: {} },
      ],
      contacts: {},
    };

    const summary = await persistDiscoveryResult(tenantDb, TENANT_A, PROJECT_1, SOURCE_1, discovery, {
      prospectingCampaignId: CAMPAIGN_1,
    });

    expect(summary.organizationsCreated).toBe(1);
    const insertCall = (tenantDb.query as ReturnType<typeof vi.fn>).mock.calls.find(
      ([sql]: [string]) => sql.includes("INSERT INTO discovered_organizations"),
    );
    expect(insertCall?.[1]).toContain(CAMPAIGN_1);
  });

  it("passes null for prospectingCampaignId when not running under a campaign", async () => {
    const tenantDb = fakeTenantDb([
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 1, rows: [{ id: ORG_1, name: "Acme Inc", domain: "acme.com" }] },
      { rowCount: 0, rows: [] }, // findPossibleDuplicateOrganization: fuzzy-name candidate scan (none found)
      { rowCount: 0, rows: [] }, // lookupAndCacheDecisionMakers: existing decision_maker_cache row (none yet)
      { rowCount: 0, rows: [] }, // resolveTargetDecisionMakerRoles: no approved icp_profiles row
      { rowCount: 0, rows: [] }, // getIntegrationCredential (hunter) -- not configured
      { rowCount: 0, rows: [] }, // getIntegrationCredential (clearbit) -- not configured
      { rowCount: 0, rows: [] }, // getIntegrationCredential (people_data_labs) -- not configured
      { rowCount: 0, rows: [] }, // getIntegrationCredential (apollo) -- no tenant credential configured
      { rowCount: 1, rows: [{ id: "dmc-1", status: "not_configured" }] },
    ]);

    const discovery = {
      organizations: [
        { name: "Acme Inc", domain: "acme.com", sourceUrl: "https://acme.com", discoveredAt: new Date().toISOString(), rawMetadata: {} },
      ],
      contacts: {},
    };

    await persistDiscoveryResult(tenantDb, TENANT_A, PROJECT_1, SOURCE_1, discovery);

    const insertCall = (tenantDb.query as ReturnType<typeof vi.fn>).mock.calls.find(
      ([sql]: [string]) => sql.includes("INSERT INTO discovered_organizations"),
    );
    // prospecting_campaign_id is followed by website_status/
    // website_source_classification/status/rejection_reason/verification_state
    // (Phase 1 + Sprint 1.4 + Phase 3 evidence-model additions) — no longer
    // the last param.
    expect(insertCall?.[1]?.[insertCall[1].length - 6]).toBeNull();
  });

  it("Phase 1: a domain-bearing organization is persisted with website_status 'unverified' and preserves rawMetadata.sourceUrlClassification", async () => {
    const tenantDb = fakeTenantDb([
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 1, rows: [{ id: ORG_1, name: "Acme Inc", domain: "acme.com" }] },
      { rowCount: 0, rows: [] }, // findPossibleDuplicateOrganization: fuzzy-name candidate scan (none found)
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 1, rows: [{ id: "dmc-1", status: "not_configured" }] },
    ]);

    const discovery = {
      organizations: [
        {
          name: "Acme Inc",
          domain: "acme.com",
          sourceUrl: "https://acme.com",
          discoveredAt: new Date().toISOString(),
          rawMetadata: { sourceUrlClassification: "unknown" },
        },
      ],
      contacts: {},
    };

    await persistDiscoveryResult(tenantDb, TENANT_A, PROJECT_1, SOURCE_1, discovery);

    const insertCall = (tenantDb.query as ReturnType<typeof vi.fn>).mock.calls.find(
      ([sql]: [string]) => sql.includes("INSERT INTO discovered_organizations"),
    );
    const params = insertCall![1] as unknown[];
    expect(params[params.length - 5]).toBe("unverified"); // website_status
    expect(params[params.length - 4]).toBe("unknown"); // website_source_classification
    expect(params[params.length - 3]).toBe("new"); // status — no candidateDisposition in rawMetadata -> default
    expect(params[params.length - 2]).toBeNull(); // rejection_reason
    expect(params[params.length - 1]).toBe("pending_verification"); // verification_state — domain present, not yet crawled
  });

  it("Phase 1: an organization with no domain (directory-only, e.g. a Yelp listing) is persisted with website_status 'unavailable'", async () => {
    const tenantDb = fakeTenantDb([
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 1, rows: [{ id: ORG_1, name: "Intero Restaurant - Austin, TX", domain: null }] },
      { rowCount: 0, rows: [] }, // findPossibleDuplicateOrganization: fuzzy-name candidate scan (none found)
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 1, rows: [{ id: "dmc-1", status: "not_configured" }] },
    ]);

    const discovery = {
      organizations: [
        {
          name: "Intero Restaurant - Austin, TX",
          domain: undefined,
          sourceUrl: "https://www.yelp.com/biz/intero-restaurant-austin",
          discoveredAt: new Date().toISOString(),
          rawMetadata: { sourceUrlClassification: "directory_listing" },
        },
      ],
      contacts: {},
    };

    await persistDiscoveryResult(tenantDb, TENANT_A, PROJECT_1, SOURCE_1, discovery);

    const insertCall = (tenantDb.query as ReturnType<typeof vi.fn>).mock.calls.find(
      ([sql]: [string]) => sql.includes("INSERT INTO discovered_organizations"),
    );
    const params = insertCall![1] as unknown[];
    expect(params[4]).toBeNull(); // domain stays null — never yelp.com
    expect(params[params.length - 5]).toBe("unavailable"); // website_status
    expect(params[params.length - 4]).toBe("directory_listing"); // website_source_classification
    expect(params[params.length - 3]).toBe("new"); // status — rawMetadata has no candidateDisposition here
    expect(params[params.length - 2]).toBeNull(); // rejection_reason
    expect(params[params.length - 1]).toBe("discovered"); // verification_state — no domain at all, nothing to verify yet
  });

  it("Sprint 1.4: a connector-flagged 'needs_review' candidate (directory/social listing) is persisted with status='needs_review' and the classifier's own reason, never silently 'new'", async () => {
    const tenantDb = fakeTenantDb([
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 1, rows: [{ id: ORG_1, name: "Springdales School, India Information", domain: null }] },
      { rowCount: 0, rows: [] }, // findPossibleDuplicateOrganization: fuzzy-name candidate scan (none found)
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 1, rows: [{ id: "dmc-1", status: "not_configured" }] },
    ]);

    const discovery = {
      organizations: [
        {
          name: "Springdales School, India Information",
          domain: undefined,
          sourceUrl: "https://rocketreach.co/springdales-school-india-profile_b4537636fc81dd60",
          discoveredAt: new Date().toISOString(),
          rawMetadata: {
            sourceUrlClassification: "directory_listing",
            sourceUrlClassificationReason: "rocketreach.co is a known business-directory/review-aggregator host.",
            candidateDisposition: "needs_review",
          },
        },
      ],
      contacts: {},
    };

    await persistDiscoveryResult(tenantDb, TENANT_A, PROJECT_1, SOURCE_1, discovery);

    const insertCall = (tenantDb.query as ReturnType<typeof vi.fn>).mock.calls.find(
      ([sql]: [string]) => sql.includes("INSERT INTO discovered_organizations"),
    );
    const params = insertCall![1] as unknown[];
    expect(params[params.length - 3]).toBe("needs_review"); // status
    expect(params[params.length - 2]).toBe("rocketreach.co is a known business-directory/review-aggregator host."); // rejection_reason
    expect(params[params.length - 1]).toBe("needs_review"); // verification_state — connector flagged it needs_review too
  });

  it("Sprint 1.4: a connector result with no candidateDisposition at all (e.g. Overpass, which never classifies) defaults to status='new' exactly as before", async () => {
    const tenantDb = fakeTenantDb([
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 1, rows: [{ id: ORG_1, name: "VIT Chennai", domain: "vit.ac.in" }] },
      { rowCount: 0, rows: [] }, // findPossibleDuplicateOrganization: fuzzy-name candidate scan (none found)
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 1, rows: [{ id: "dmc-1", status: "not_configured" }] },
    ]);

    const discovery = {
      organizations: [
        {
          name: "VIT Chennai",
          domain: "vit.ac.in",
          sourceUrl: "https://www.openstreetmap.org/node/123",
          discoveredAt: new Date().toISOString(),
          rawMetadata: { source: "openstreetmap-overpass" },
        },
      ],
      contacts: {},
    };

    await persistDiscoveryResult(tenantDb, TENANT_A, PROJECT_1, SOURCE_1, discovery);

    const insertCall = (tenantDb.query as ReturnType<typeof vi.fn>).mock.calls.find(
      ([sql]: [string]) => sql.includes("INSERT INTO discovered_organizations"),
    );
    const params = insertCall![1] as unknown[];
    expect(params[params.length - 3]).toBe("new");
    expect(params[params.length - 2]).toBeNull();
    expect(params[params.length - 1]).toBe("pending_verification"); // verification_state — domain present
  });
});

describe("lookupAndCacheDecisionMakers never-downgrade guard", () => {
  function fakeTenantDb(responses: unknown[]) {
    const query = vi.fn();
    for (const r of responses) query.mockResolvedValueOnce(r);
    return { query } as unknown as import("pg").PoolClient;
  }

  it("keeps a previously-'found' cache row untouched when a later attempt comes back worse (e.g. a credential that stopped resolving) — never downgrades an already-qualified lead's evidence", async () => {
    const existingFoundRow = {
      id: "dmc-1",
      organization_id: ORG_1,
      tenant_id: TENANT_A,
      status: "found",
      provider: "apollo",
      contacts: [{ name: "Jane Doe", title: "VP Sales", email: "jane@acme.com", phone: null, sourceConfidence: "verified" }],
      attempts: [],
    };
    const tenantDb = fakeTenantDb([
      { rowCount: 1, rows: [existingFoundRow] }, // SELECT existing decision_maker_cache -> previously found
      { rowCount: 0, rows: [] }, // resolveTargetDecisionMakerRoles: no approved icp_profiles row
      { rowCount: 0, rows: [] }, // getIntegrationCredential (hunter) -- not configured
      { rowCount: 0, rows: [] }, // getIntegrationCredential (clearbit) -- not configured
      { rowCount: 0, rows: [] }, // getIntegrationCredential (people_data_labs) -- not configured
      { rowCount: 0, rows: [] }, // getIntegrationCredential (apollo) -- credential no longer resolves this run
    ]);

    const result = await lookupAndCacheDecisionMakers(tenantDb, TENANT_A, PROJECT_1, ORG_1, "Acme Inc", "acme.com");

    expect(result).toEqual(existingFoundRow);
    // Exactly 6 queries happened (the existing-row SELECT, the ICP
    // approved-title lookup, then one real provider-credential check per
    // provider in the richer Hunter/Clearbit/PDL/Apollo waterfall — Sprint
    // 1.3 wired this in in place of the old Apollo-only waterfall, which
    // only ever did 1 credential check) — the guard still returns before
    // ever reaching the decision_maker_cache UPSERT, so the previously-found
    // row in the database was never overwritten.
    expect((tenantDb.query as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(6);
    const upsertCall = (tenantDb.query as ReturnType<typeof vi.fn>).mock.calls.find(([sql]: [string]) =>
      String(sql).includes("INSERT INTO decision_maker_cache"),
    );
    expect(upsertCall).toBeUndefined();
  });

  it("still writes the cache normally when there is no existing row yet (first-ever lookup for this organization)", async () => {
    const tenantDb = fakeTenantDb([
      { rowCount: 0, rows: [] }, // SELECT existing decision_maker_cache -> none yet
      { rowCount: 0, rows: [] }, // resolveTargetDecisionMakerRoles: no approved icp_profiles row
      { rowCount: 0, rows: [] }, // getIntegrationCredential (hunter) -- not configured
      { rowCount: 0, rows: [] }, // getIntegrationCredential (clearbit) -- not configured
      { rowCount: 0, rows: [] }, // getIntegrationCredential (people_data_labs) -- not configured
      { rowCount: 0, rows: [] }, // getIntegrationCredential (apollo) -- not configured
      { rowCount: 1, rows: [{ id: "dmc-2", status: "not_configured" }] }, // INSERT ... decision_maker_cache
    ]);

    const result = await lookupAndCacheDecisionMakers(tenantDb, TENANT_A, PROJECT_1, ORG_1, "Acme Inc", "acme.com");

    expect(result).toEqual({ id: "dmc-2", status: "not_configured" });
    const upsertCall = (tenantDb.query as ReturnType<typeof vi.fn>).mock.calls.find(([sql]: [string]) =>
      String(sql).includes("INSERT INTO decision_maker_cache"),
    );
    expect(upsertCall).toBeDefined();
  });

  it("P0 (company-identity-resolution): does NOT protect a previously-'found' cache row when its cached contact's email belongs to a directory/social host — the live 'Yelp employee returned for Intero Restaurant' bug must actually get overwritten by a fresh (even if emptier) attempt, not echoed back forever", async () => {
    const contaminatedFoundRow = {
      id: "dmc-1",
      organization_id: ORG_1,
      tenant_id: TENANT_A,
      status: "found",
      provider: "hunter",
      contacts: [
        {
          name: "Ryan Nemetz",
          title: "Partner Sales Manager",
          email: "rnemetz@yelp.com",
          phone: null,
          sourceConfidence: "verified",
          roleClassification: { category: "influencer", reason: "partial overlap", score: 30 },
        },
      ],
      attempts: [],
    };
    const tenantDb = fakeTenantDb([
      { rowCount: 1, rows: [contaminatedFoundRow] }, // SELECT existing decision_maker_cache -> previously found (contaminated)
      { rowCount: 0, rows: [] }, // resolveTargetDecisionMakerRoles: no approved icp_profiles row
      { rowCount: 0, rows: [] }, // getIntegrationCredential (hunter) -- not configured this run
      { rowCount: 0, rows: [] }, // getIntegrationCredential (clearbit) -- not configured
      { rowCount: 0, rows: [] }, // getIntegrationCredential (people_data_labs) -- not configured
      { rowCount: 0, rows: [] }, // getIntegrationCredential (apollo) -- not configured
      { rowCount: 1, rows: [{ id: "dmc-1", status: "not_configured" }] }, // INSERT ... decision_maker_cache (overwrite, not skipped)
    ]);

    const result = await lookupAndCacheDecisionMakers(tenantDb, TENANT_A, PROJECT_1, ORG_1, "Intero Restaurant", "yelp.com");

    expect(result).toEqual({ id: "dmc-1", status: "not_configured" });
    const upsertCall = (tenantDb.query as ReturnType<typeof vi.fn>).mock.calls.find(([sql]: [string]) =>
      String(sql).includes("INSERT INTO decision_maker_cache"),
    );
    expect(upsertCall).toBeDefined();
  });
});

describe("DiscoverySourceUnavailableError", () => {
  it("is exported for callers that want to distinguish it from a genuine connector failure", () => {
    expect(new DiscoverySourceUnavailableError("x")).toBeInstanceOf(Error);
  });
});

function attempt(overrides: Partial<{ provider: string; status: "success" | "no_result" | "error"; error?: string; durationMs: number }>) {
  return { provider: "source", status: "success" as const, durationMs: 10, ...overrides };
}

describe("classifyDiscoveryWaterfallOutcome", () => {
  it("every configured source erroring -> 'failed', with the real per-source reasons in error_message (regression for project 01c6d4da's zero-discovery run)", () => {
    const sources = [baseSource({ id: "s1", name: "school in India" }), baseSource({ id: "s2", name: "college in India" })];
    const attempts = [
      attempt({ provider: "school in India", status: "error", error: "Overpass API request failed on all 3 configured endpoint(s): ...(406 Not Acceptable)" }),
      attempt({ provider: "college in India", status: "error", error: "Overpass API request failed on all 3 configured endpoint(s): ...(timeout)" }),
    ];

    const result = classifyDiscoveryWaterfallOutcome(sources, attempts);

    expect(result.status).toBe("failed");
    expect(result.errorMessage).toContain("All 2 discovery source(s) failed");
    expect(result.errorMessage).toContain("school in India");
    expect(result.errorMessage).toContain("college in India");
  });

  it("every source executes cleanly and genuinely finds nothing -> 'completed', zero results, no error_message (an honest zero is not a failure)", () => {
    const sources = [baseSource({ id: "s1" })];
    const attempts = [attempt({ provider: "source", status: "no_result" })];

    const result = classifyDiscoveryWaterfallOutcome(sources, attempts);

    expect(result).toEqual({ status: "completed", errorMessage: null });
  });

  it("at least one source succeeds -> 'completed', regardless of other sources never being reached", () => {
    const sources = [baseSource({ id: "s1" })];
    const attempts = [attempt({ provider: "source", status: "success" })];

    const result = classifyDiscoveryWaterfallOutcome(sources, attempts);

    expect(result).toEqual({ status: "completed", errorMessage: null });
  });

  it("one source succeeds and another fails -> 'partial', with the failure surfaced as a warning (never a hard failure once real organizations exist)", () => {
    const sources = [baseSource({ id: "s1" }), baseSource({ id: "s2" })];
    const attempts = [
      attempt({ provider: "tavily", status: "success" }),
      attempt({ provider: "overpass", status: "error", error: "timeout" }),
    ];

    const result = classifyDiscoveryWaterfallOutcome(sources, attempts);

    expect(result.status).toBe("partial");
    expect(result.errorMessage).toContain("tavily");
    expect(result.errorMessage).toContain("overpass");
  });

  it("a mix of clean-empty and erroring sources with no success -> 'partial' (some real signal, but not fully reliable)", () => {
    const sources = [baseSource({ id: "s1" }), baseSource({ id: "s2" })];
    const attempts = [
      attempt({ provider: "a", status: "no_result" }),
      attempt({ provider: "b", status: "error", error: "rate limited" }),
    ];

    const result = classifyDiscoveryWaterfallOutcome(sources, attempts);

    expect(result.status).toBe("partial");
  });

  it("no enabled sources at all -> explicit configuration failure, never a fabricated successful discovery", () => {
    const result = classifyDiscoveryWaterfallOutcome([], []);

    expect(result).toEqual({
      status: "failed",
      errorMessage: "No enabled discovery_sources configured for this project.",
    });
  });
});

describe("categorizeAttemptError", () => {
  it("categorizes a 406 ban distinctly from a timeout, rate limit, auth failure, and not-configured provider", () => {
    expect(categorizeAttemptError("Overpass API rejected (406 Not Acceptable)")).toBe("banned");
    expect(categorizeAttemptError("The operation was aborted due to timeout")).toBe("timeout");
    expect(categorizeAttemptError("Tavily rate/quota limit exceeded (HTTP 429).")).toBe("rate_limited");
    expect(categorizeAttemptError("Tavily authentication failed (HTTP 401)")).toBe("auth_error");
    expect(categorizeAttemptError("Tavily is not configured (TAVILY_API_KEY is unset)")).toBe("not_configured");
    expect(categorizeAttemptError("geography is required for a public directory search")).toBe("missing_geography");
  });
});

describe("redactSecrets", () => {
  it("never lets a bearer token or key-shaped string survive into a persisted message", () => {
    const message = "Tavily auth failed: Authorization: Bearer sk-live-aBcDeFgH12345678ZyXw header rejected";
    const redacted = redactSecrets(message);

    expect(redacted).not.toContain("sk-live-aBcDeFgH12345678ZyXw");
    expect(redacted).toContain("[redacted]");
  });

  it("leaves ordinary URLs, hostnames and short words untouched", () => {
    const message = "Overpass API request failed on all 3 configured endpoint(s): https://overpass-api.de/api/interpreter (406 Not Acceptable)";
    expect(redactSecrets(message)).toBe(message);
  });
});

describe("persistDiscoverySourceAttempts", () => {
  it("persists one pipeline_stage_executions row per attempt, redacted, and never includes a raw secret", async () => {
    const queryMock = vi.fn().mockResolvedValue({ rows: [] });
    const tenantDb = { query: queryMock } as never;
    const sources = [baseSource({ id: "s1", name: "school in India" }), baseSource({ id: "s2", name: "college in India" })];
    const attempts = [
      attempt({ provider: "school in India", status: "error", error: "Overpass API rejected (406 Not Acceptable)" }),
      attempt({ provider: "college in India", status: "success" }),
    ];

    await persistDiscoverySourceAttempts(tenantDb, { tenantId: TENANT_A, projectId: PROJECT_1, weeklyDiscoveryRunId: "run-1" }, sources, attempts);

    // 2 attempts × (1 INSERT + 1 heartbeat UPDATE — see recordStage's own
    // doc comment in weeklyDiscoveryCron.ts for why every real stage write
    // also bumps weekly_discovery_runs.last_heartbeat_at).
    expect(queryMock).toHaveBeenCalledTimes(4);
    const [sql1, params1] = queryMock.mock.calls[0] as [string, unknown[]];
    expect(sql1).toContain("discovery_source_attempt");
    expect(params1[3]).toBe("failed"); // status
    expect(String(params1[5])).not.toContain("sk-live"); // no secret ever persisted
    const detail1 = JSON.parse(params1[4] as string);
    expect(detail1.sourceId).toBe("s1");
    expect(detail1.errorCategory).toBe("banned");

    const [heartbeatSql1] = queryMock.mock.calls[1] as [string, unknown[]];
    expect(heartbeatSql1).toContain("last_heartbeat_at");

    const [, params2] = queryMock.mock.calls[2] as [string, unknown[]];
    expect(params2[3]).toBe("succeeded");
  });

  it("never throws when the INSERT itself fails — a logging failure must not take down the pipeline run it describes", async () => {
    const queryMock = vi.fn().mockRejectedValue(new Error("db down"));
    const tenantDb = { query: queryMock } as never;

    await expect(
      persistDiscoverySourceAttempts(
        tenantDb,
        { tenantId: TENANT_A, projectId: PROJECT_1, weeklyDiscoveryRunId: "run-1" },
        [baseSource({ id: "s1" })],
        [attempt({ provider: "source", status: "error", error: "boom" })],
      ),
    ).resolves.toBeUndefined();
  });
});
