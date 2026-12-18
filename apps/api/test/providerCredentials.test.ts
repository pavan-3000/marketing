import { describe, it, expect, vi, afterEach } from "vitest";

const TENANT_1 = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "22222222-2222-2222-2222-222222222222";

afterEach(() => {
  vi.resetModules();
  vi.doUnmock("../src/lib/integrationCredentials.js");
  vi.doUnmock("../src/config/env.js");
  delete process.env.APOLLO_API_KEY;
  delete process.env.GOOGLE_SEARCH_API_KEY;
  delete process.env.GOOGLE_SEARCH_ENGINE_ID;
});

describe("resolveApolloApiKey", () => {
  it("prefers the tenant's own stored credential over the env fallback", async () => {
    vi.doMock("../src/lib/integrationCredentials.js", () => ({
      getIntegrationCredential: vi.fn(async () => ({ config: {}, secret: "tenant-apollo-key", status: "connected" })),
    }));
    process.env.APOLLO_API_KEY = "env-fallback-key";
    const { resolveApolloApiKey } = await import("../src/lib/providerCredentials.js");

    const key = await resolveApolloApiKey({ query: vi.fn() } as never, TENANT_1, PROJECT_1);
    expect(key).toBe("tenant-apollo-key");
  });

  it("falls back to env.apolloApiKey when no tenant credential exists", async () => {
    vi.doMock("../src/lib/integrationCredentials.js", () => ({
      getIntegrationCredential: vi.fn(async () => null),
    }));
    process.env.APOLLO_API_KEY = "env-fallback-key";
    const { resolveApolloApiKey } = await import("../src/lib/providerCredentials.js");

    const key = await resolveApolloApiKey({ query: vi.fn() } as never, TENANT_1, PROJECT_1);
    expect(key).toBe("env-fallback-key");
  });

  it("returns null (never throws, never guesses) when neither a tenant credential nor an env fallback exists", async () => {
    vi.doMock("../src/lib/integrationCredentials.js", () => ({
      getIntegrationCredential: vi.fn(async () => null),
    }));
    const { resolveApolloApiKey } = await import("../src/lib/providerCredentials.js");

    const key = await resolveApolloApiKey({ query: vi.fn() } as never, TENANT_1, PROJECT_1);
    expect(key).toBeNull();
  });

  // Sprint 1.3 ("Complete Decision-Maker Discovery and Qualification
  // Waterfall") REAL live-test finding: a live run found APOLLO_API_KEY
  // resolving to an empty string — treated by some code paths as if it were
  // a genuinely-configured credential rather than "not configured". The
  // root cause is `resolved?.secret ?? env.apolloApiKey` only falling
  // through on null/undefined, never on an empty string (`?? ` does not
  // treat "" as nullish) — fixed by the `nonEmpty` helper in
  // providerCredentials.ts.
  it("an empty-string tenant secret is NEVER treated as configured — falls through to the env fallback exactly like a null secret would (the specific empty-credential bug)", async () => {
    vi.doMock("../src/lib/integrationCredentials.js", () => ({
      getIntegrationCredential: vi.fn(async () => ({ config: {}, secret: "", status: "connected" })),
    }));
    process.env.APOLLO_API_KEY = "env-fallback-key";
    const { resolveApolloApiKey } = await import("../src/lib/providerCredentials.js");

    const key = await resolveApolloApiKey({ query: vi.fn() } as never, TENANT_1, PROJECT_1);
    expect(key).toBe("env-fallback-key");
  });

  it("an empty-string tenant secret AND an empty-string env fallback both resolve to null (never '') — never a blank credential masquerading as configured", async () => {
    vi.doMock("../src/lib/integrationCredentials.js", () => ({
      getIntegrationCredential: vi.fn(async () => ({ config: {}, secret: "   ", status: "connected" })),
    }));
    // Simulates docker-compose's `${APOLLO_API_KEY:-}` substitution when the
    // host .env defines `APOLLO_API_KEY=` with no value: process.env.APOLLO_API_KEY
    // is a defined empty string, not unset.
    process.env.APOLLO_API_KEY = "";
    const { resolveApolloApiKey } = await import("../src/lib/providerCredentials.js");

    const key = await resolveApolloApiKey({ query: vi.fn() } as never, TENANT_1, PROJECT_1);
    expect(key).toBeNull();
  });
});

describe("resolveGoogleSearchCredential", () => {
  it("requires BOTH an api key and an engine id — returns null, never a half-populated object, when only one is resolvable", async () => {
    vi.doMock("../src/lib/integrationCredentials.js", () => ({
      getIntegrationCredential: vi.fn(async () => ({ config: {}, secret: "tenant-google-key", status: "connected" })),
    }));
    const { resolveGoogleSearchCredential } = await import("../src/lib/providerCredentials.js");

    const credential = await resolveGoogleSearchCredential({ query: vi.fn() } as never, TENANT_1, PROJECT_1);
    expect(credential).toBeNull();
  });

  it("resolves both fields from the tenant's own stored row (secret + config.engineId)", async () => {
    vi.doMock("../src/lib/integrationCredentials.js", () => ({
      getIntegrationCredential: vi.fn(async () => ({
        config: { engineId: "abc123:cx" },
        secret: "tenant-google-key",
        status: "connected",
      })),
    }));
    const { resolveGoogleSearchCredential } = await import("../src/lib/providerCredentials.js");

    const credential = await resolveGoogleSearchCredential({ query: vi.fn() } as never, TENANT_1, PROJECT_1);
    expect(credential).toEqual({ apiKey: "tenant-google-key", engineId: "abc123:cx" });
  });

  it("falls back to env.googleSearchApiKey/googleSearchEngineId when no tenant row exists", async () => {
    vi.doMock("../src/lib/integrationCredentials.js", () => ({
      getIntegrationCredential: vi.fn(async () => null),
    }));
    process.env.GOOGLE_SEARCH_API_KEY = "env-google-key";
    process.env.GOOGLE_SEARCH_ENGINE_ID = "env-engine-id";
    const { resolveGoogleSearchCredential } = await import("../src/lib/providerCredentials.js");

    const credential = await resolveGoogleSearchCredential({ query: vi.fn() } as never, TENANT_1, PROJECT_1);
    expect(credential).toEqual({ apiKey: "env-google-key", engineId: "env-engine-id" });
  });
});
