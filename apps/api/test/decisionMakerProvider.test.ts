import { describe, it, expect, vi, afterEach } from "vitest";
import {
  NotConfiguredDecisionMakerProvider,
  NotConfiguredError,
  findDecisionMakers,
  buildDecisionMakerWaterfall,
  type DecisionMakerProvider,
  type DecisionMakerCandidate,
} from "../src/lib/decisionMakerProvider.js";

const TENANT_1 = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "22222222-2222-2222-2222-222222222222";

afterEach(() => {
  vi.resetModules();
  vi.doUnmock("../src/lib/integrationCredentials.js");
  vi.doUnmock("../src/lib/hunterProvider.js");
  vi.doUnmock("../src/lib/clearbitProvider.js");
  vi.doUnmock("../src/lib/peopleDataLabsProvider.js");
  vi.doUnmock("../src/lib/providerCredentials.js");
  vi.doUnmock("../src/lib/apolloDecisionMakerProvider.js");
  delete process.env.APOLLO_API_KEY;
});

function fakeCandidate(name: string, title: string | null, email: string | null): DecisionMakerCandidate {
  return { name, title, email, phone: null, sourceUrl: null, sourceConfidence: "verified" };
}

/** A NotConfigured*Provider stand-in — mirrors every real
 * NotConfiguredHunterProvider/NotConfiguredClearbitProvider/etc.'s own
 * convention (always throws, names itself "<provider>_not_configured"). */
function notConfiguredStub(name: string): DecisionMakerProvider {
  return {
    name,
    findDecisionMakers: vi.fn(async () => {
      throw new Error(`${name.replace("_not_configured", "")} is not configured`);
    }),
  };
}

describe("NotConfiguredDecisionMakerProvider", () => {
  it("always throws NotConfiguredError — never returns a fabricated contact", async () => {
    const provider = new NotConfiguredDecisionMakerProvider();
    await expect(provider.findDecisionMakers({ organizationName: "Acme Inc", domain: "acme.com" })).rejects.toThrow(
      NotConfiguredError,
    );
  });

  it("names the provider it stands in for in its error message", async () => {
    const provider = new NotConfiguredDecisionMakerProvider();
    await expect(provider.findDecisionMakers({ organizationName: "Acme Inc", domain: null })).rejects.toThrow(
      /not configured/i,
    );
  });
});

describe("buildDecisionMakerWaterfall", () => {
  it("with no tenant context, returns just the NotConfigured stub (nothing to resolve a credential against)", async () => {
    const providers = await buildDecisionMakerWaterfall();
    expect(providers).toHaveLength(1);
    expect(providers[0]?.name).toBe("not_configured");
  });

  it("with tenant context but no resolvable Apollo credential, still returns just the NotConfigured stub", async () => {
    vi.doMock("../src/lib/integrationCredentials.js", () => ({
      getIntegrationCredential: vi.fn(async () => null),
    }));
    const { buildDecisionMakerWaterfall: build } = await import("../src/lib/decisionMakerProvider.js");
    const providers = await build({ query: vi.fn() } as never, TENANT_1, PROJECT_1);
    expect(providers).toHaveLength(1);
    expect(providers[0]?.name).toBe("not_configured");
  });

  it("prepends a real ApolloDecisionMakerProvider ahead of the stub when a tenant Apollo credential resolves", async () => {
    vi.doMock("../src/lib/integrationCredentials.js", () => ({
      getIntegrationCredential: vi.fn(async () => ({ config: {}, secret: "tenant-apollo-key", status: "connected" })),
    }));
    const { buildDecisionMakerWaterfall: build } = await import("../src/lib/decisionMakerProvider.js");
    const providers = await build({ query: vi.fn() } as never, TENANT_1, PROJECT_1);
    expect(providers).toHaveLength(2);
    expect(providers[0]?.name).toBe("apollo");
    expect(providers[1]?.name).toBe("not_configured");
  });
});

describe("findDecisionMakers", () => {
  it("with only the real (production) waterfall, classifies the outcome as 'not_configured', not 'no_result'", async () => {
    const outcome = await findDecisionMakers({ organizationName: "Acme Inc", domain: "acme.com" });

    expect(outcome.status).toBe("not_configured");
    expect(outcome.provider).toBeNull();
    expect(outcome.contacts).toEqual([]);
  });

  it("reports 'found' with real candidates when a provider in the waterfall actually returns some", async () => {
    const candidate: DecisionMakerCandidate = {
      name: "Jane Doe",
      title: "Owner",
      email: "jane@acme.com",
      phone: null,
      sourceUrl: "https://example.com/jane",
      sourceConfidence: "verified",
    };
    const fakeRealProvider: DecisionMakerProvider = {
      name: "fake-real-provider",
      findDecisionMakers: async () => [candidate],
    };

    const outcome = await findDecisionMakers({ organizationName: "Acme Inc", domain: "acme.com" }, [
      new NotConfiguredDecisionMakerProvider(),
      fakeRealProvider,
    ]);

    expect(outcome.status).toBe("found");
    expect(outcome.provider).toBe("fake-real-provider");
    expect(outcome.contacts).toEqual([candidate]);
    // Proves the waterfall really did try (and record) the first provider
    // before falling through, rather than skipping straight to the second.
    expect(outcome.attempts[0]).toMatchObject({ provider: "not_configured", status: "error" });
  });

  it("categorizes a failed attempt's errorCategory from its thrown error's class name (item 6, provider failure categorization)", async () => {
    class RateLimitedError extends Error {
      constructor(message: string) {
        super(message);
        this.name = "RateLimitedError";
      }
    }
    const limitedProvider: DecisionMakerProvider = {
      name: "limited-provider",
      findDecisionMakers: async () => {
        throw new RateLimitedError("too many requests");
      },
    };
    const emptyRealProvider: DecisionMakerProvider = { name: "fake-real-provider", findDecisionMakers: async () => [] };

    const outcome = await findDecisionMakers({ organizationName: "Acme Inc", domain: "acme.com" }, [
      limitedProvider,
      emptyRealProvider,
    ]);

    expect(outcome.attempts[0]).toMatchObject({
      provider: "limited-provider",
      status: "error",
      errorKind: "RateLimitedError",
      errorCategory: "rate_limited",
    });
  });

  it("reports 'no_result' (not 'not_configured') when a real-but-empty provider genuinely finds nobody", async () => {
    const emptyRealProvider: DecisionMakerProvider = {
      name: "fake-real-provider",
      findDecisionMakers: async () => [],
    };

    const outcome = await findDecisionMakers({ organizationName: "Acme Inc", domain: "acme.com" }, [
      emptyRealProvider,
    ]);

    expect(outcome.status).toBe("no_result");
    expect(outcome.contacts).toEqual([]);
  });
});

describe("buildDecisionMakerWaterfallForTenant (Sprint 1.3: the richer Hunter/Clearbit/Apollo/PDL waterfall, now actually wired into the discovery-to-qualification persistence path via discoveryRun.ts)", () => {
  function mockProviders(opts: {
    hunter?: DecisionMakerProvider;
    clearbit?: DecisionMakerProvider;
    peopleDataLabs?: DecisionMakerProvider;
    apolloApiKey?: string | null;
  }) {
    vi.doMock("../src/lib/hunterProvider.js", () => ({
      buildHunterProvider: vi.fn(async () => opts.hunter ?? notConfiguredStub("hunter_not_configured")),
    }));
    vi.doMock("../src/lib/clearbitProvider.js", () => ({
      buildClearbitProvider: vi.fn(async () => opts.clearbit ?? notConfiguredStub("clearbit_not_configured")),
    }));
    vi.doMock("../src/lib/peopleDataLabsProvider.js", () => ({
      buildPeopleDataLabsProvider: vi.fn(async () => opts.peopleDataLabs ?? notConfiguredStub("people_data_labs_not_configured")),
    }));
    vi.doMock("../src/lib/providerCredentials.js", () => ({
      resolveApolloApiKey: vi.fn(async () => opts.apolloApiKey ?? null),
    }));
  }

  it("Hunter-only enrichment: a relevant Hunter hit, with Clearbit/Apollo/PDL all unconfigured, reports 'found' via hunter", async () => {
    mockProviders({
      hunter: {
        name: "hunter",
        findDecisionMakers: vi.fn(async () => [fakeCandidate("Jane Doe", "Head of Sales", "jane@acme.com")]),
      },
    });
    const { buildDecisionMakerWaterfallForTenant, findDecisionMakers: find } = await import("../src/lib/decisionMakerProvider.js");
    const providers = await buildDecisionMakerWaterfallForTenant({ query: vi.fn() } as never, TENANT_1, PROJECT_1, [
      "Head of Sales",
    ]);
    const outcome = await find({ organizationName: "Acme Inc", domain: "acme.com" }, providers);

    expect(outcome.status).toBe("found");
    expect(outcome.provider).toBe("hunter");
    expect(outcome.contacts).toEqual([fakeCandidate("Jane Doe", "Head of Sales", "jane@acme.com")]);
  });

  it("Apollo-only enrichment: Hunter/Clearbit/PDL unconfigured, a resolvable Apollo credential reports 'found' via apollo", async () => {
    mockProviders({ apolloApiKey: "tenant-apollo-key" });
    vi.doMock("../src/lib/apolloDecisionMakerProvider.js", () => ({
      ApolloDecisionMakerProvider: class {
        readonly name = "apollo";
        async findDecisionMakers() {
          return [fakeCandidate("Sam CEO", "CEO", "sam@acme.com")];
        }
      },
    }));

    const { buildDecisionMakerWaterfallForTenant, findDecisionMakers: find } = await import("../src/lib/decisionMakerProvider.js");
    const providers = await buildDecisionMakerWaterfallForTenant({ query: vi.fn() } as never, TENANT_1, PROJECT_1, ["CEO"]);
    const outcome = await find({ organizationName: "Acme Inc", domain: "acme.com" }, providers);

    expect(outcome.status).toBe("found");
    expect(outcome.provider).toBe("apollo");
    expect(outcome.contacts).toEqual([fakeCandidate("Sam CEO", "CEO", "sam@acme.com")]);
  });

  it("multiple-provider waterfall: Hunter's hit is irrelevant (filtered to no_result) — falls through to Clearbit, which genuinely answers", async () => {
    mockProviders({
      hunter: {
        name: "hunter",
        findDecisionMakers: vi.fn(async () => [fakeCandidate("Bob Lee", "Intern", "bob@acme.com")]),
      },
      clearbit: {
        name: "clearbit",
        findDecisionMakers: vi.fn(async () => [fakeCandidate("Cara CMO", "CMO", "cara@acme.com")]),
      },
    });

    const { buildDecisionMakerWaterfallForTenant, findDecisionMakers: find } = await import("../src/lib/decisionMakerProvider.js");
    const providers = await buildDecisionMakerWaterfallForTenant({ query: vi.fn() } as never, TENANT_1, PROJECT_1, ["CMO"]);
    const outcome = await find({ organizationName: "Acme Inc", domain: "acme.com" }, providers);

    expect(outcome.status).toBe("found");
    expect(outcome.provider).toBe("clearbit");
    expect(outcome.contacts).toEqual([fakeCandidate("Cara CMO", "CMO", "cara@acme.com")]);
    expect(outcome.attempts[0]).toMatchObject({ provider: "hunter", status: "no_result" });
  });

  it("missing Apollo credential: resolveApolloApiKey returning null means Apollo is never even added to the waterfall (not an 'apollo' attempt at all)", async () => {
    mockProviders({ apolloApiKey: null });

    const { buildDecisionMakerWaterfallForTenant, findDecisionMakers: find } = await import("../src/lib/decisionMakerProvider.js");
    const providers = await buildDecisionMakerWaterfallForTenant({ query: vi.fn() } as never, TENANT_1, PROJECT_1);
    const outcome = await find({ organizationName: "Acme Inc", domain: "acme.com" }, providers);

    expect(outcome.status).toBe("not_configured");
    expect(outcome.attempts.some((a) => a.provider === "apollo")).toBe(false);
  });

  it("empty-string Apollo credential (the specific live-test bug) behaves IDENTICALLY to a missing one — never added to the waterfall as if it were configured", async () => {
    mockProviders({ apolloApiKey: "" });

    const { buildDecisionMakerWaterfallForTenant, findDecisionMakers: find } = await import("../src/lib/decisionMakerProvider.js");
    const providers = await buildDecisionMakerWaterfallForTenant({ query: vi.fn() } as never, TENANT_1, PROJECT_1);
    const outcome = await find({ organizationName: "Acme Inc", domain: "acme.com" }, providers);

    expect(outcome.status).toBe("not_configured");
    expect(outcome.attempts.some((a) => a.provider === "apollo")).toBe(false);
  });

  it("tenant isolation: resolves each provider's credential for the SPECIFIC tenantId/projectId passed in, never a different tenant's", async () => {
    const TENANT_2 = "33333333-3333-3333-3333-333333333333";
    const PROJECT_2 = "44444444-4444-4444-4444-444444444444";
    const buildHunterProvider = vi.fn(async () => notConfiguredStub("hunter_not_configured"));
    vi.doMock("../src/lib/hunterProvider.js", () => ({ buildHunterProvider }));
    vi.doMock("../src/lib/clearbitProvider.js", () => ({
      buildClearbitProvider: vi.fn(async () => notConfiguredStub("clearbit_not_configured")),
    }));
    vi.doMock("../src/lib/peopleDataLabsProvider.js", () => ({
      buildPeopleDataLabsProvider: vi.fn(async () => notConfiguredStub("people_data_labs_not_configured")),
    }));
    const resolveApolloApiKey = vi.fn(async () => null);
    vi.doMock("../src/lib/providerCredentials.js", () => ({ resolveApolloApiKey }));

    const { buildDecisionMakerWaterfallForTenant } = await import("../src/lib/decisionMakerProvider.js");
    const tenantDb = { query: vi.fn() } as never;
    await buildDecisionMakerWaterfallForTenant(tenantDb, TENANT_2, PROJECT_2);

    expect(buildHunterProvider).toHaveBeenCalledWith(tenantDb, TENANT_2, PROJECT_2);
    expect(resolveApolloApiKey).toHaveBeenCalledWith(tenantDb, TENANT_2, PROJECT_2);
  });

  it("provider timeout/error does not abort the whole lookup — a later provider still gets a genuine chance", async () => {
    mockProviders({
      hunter: {
        name: "hunter",
        findDecisionMakers: vi.fn(async () => {
          throw new Error("Hunter domain-search request timed out after 15000ms");
        }),
      },
      clearbit: {
        name: "clearbit",
        findDecisionMakers: vi.fn(async () => [fakeCandidate("Dana Director", "Director", "dana@acme.com")]),
      },
    });

    const { buildDecisionMakerWaterfallForTenant, findDecisionMakers: find } = await import("../src/lib/decisionMakerProvider.js");
    const providers = await buildDecisionMakerWaterfallForTenant({ query: vi.fn() } as never, TENANT_1, PROJECT_1, ["Director"]);
    const outcome = await find({ organizationName: "Acme Inc", domain: "acme.com" }, providers);

    expect(outcome.status).toBe("found");
    expect(outcome.provider).toBe("clearbit");
    expect(outcome.attempts[0]).toMatchObject({ provider: "hunter", status: "error" });
  });
});
