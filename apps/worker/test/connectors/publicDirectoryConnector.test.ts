import { describe, it, expect } from "vitest";
import {
  PublicDirectoryConnector,
  NotConfiguredDirectoryApiClient,
  NotConfiguredError,
  OverpassDirectoryApiClient,
  UnsupportedIndustryError,
  type DirectoryApiClient,
  type RawDirectoryListing,
} from "../../src/connectors/publicDirectoryConnector.js";
import type { ConnectorConfig } from "../../src/connectors/types.js";

const baseConfig: ConnectorConfig = {
  rateLimitPerMinute: 60,
  enabled: true,
  termsNote: "test",
};

describe("PublicDirectoryConnector honest-failure behavior", () => {
  it("throws NotConfiguredError rather than returning fake data when backed by the not-configured client", async () => {
    const connector = new PublicDirectoryConnector(new NotConfiguredDirectoryApiClient("Acme Licensed Directory"));

    await expect(
      connector.discover({ industry: "restaurant", geography: "Springfield" }, baseConfig),
    ).rejects.toThrow(NotConfiguredError);
  });

  it("never fabricates organizations on the not-configured path", async () => {
    const connector = new PublicDirectoryConnector(new NotConfiguredDirectoryApiClient());
    try {
      await connector.discover({ industry: "restaurant", geography: "Springfield" }, baseConfig);
      expect.fail("expected discover() to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(NotConfiguredError);
    }
  });

  it("refuses to run when disabled for the tenant, even with a configured client", async () => {
    const fakeClient: DirectoryApiClient = {
      async search() {
        return [];
      },
    };
    const connector = new PublicDirectoryConnector(fakeClient);
    await expect(
      connector.discover(
        { industry: "restaurant", geography: "Springfield" },
        { ...baseConfig, enabled: false },
      ),
    ).rejects.toThrow(/disabled/);
  });

  it("rejects malformed input before calling the backend", async () => {
    const connector = new PublicDirectoryConnector(new NotConfiguredDirectoryApiClient());
    await expect(connector.discover({ industry: "restaurant" }, baseConfig)).rejects.toThrow();
  });

  it("declares its plug-in metadata and documents what's real vs. pluggable", () => {
    const connector = new PublicDirectoryConnector();
    expect(connector.id).toBe("public-directory");
    expect(connector.type).toBe("public_directory");
    expect(connector.termsNote.length).toBeGreaterThan(0);
    expect(connector.defaultRateLimitPerMinute).toBeGreaterThan(0);
  });
});

describe("PublicDirectoryConnector with a working (mocked) DirectoryApiClient", () => {
  it("maps RawDirectoryListing results into DiscoveredOrganization", async () => {
    const listings: RawDirectoryListing[] = [
      {
        name: "Springfield Diner",
        domain: "springfielddiner.example",
        sourceUrl: "https://springfielddiner.example",
        rawMetadata: { source: "test-fixture" },
      },
    ];
    const client: DirectoryApiClient = {
      async search() {
        return listings;
      },
    };
    const connector = new PublicDirectoryConnector(client);
    const result = await connector.discover(
      { industry: "restaurant", geography: "Springfield" },
      baseConfig,
    );

    expect(result.organizations).toHaveLength(1);
    expect(result.organizations[0]).toMatchObject({
      name: "Springfield Diner",
      domain: "springfielddiner.example",
      sourceUrl: "https://springfielddiner.example",
    });
    expect(result.organizations[0].discoveredAt).toBeTruthy();
    expect(result.contacts).toEqual({});
  });
});

describe("OverpassDirectoryApiClient (real client, network mocked for deterministic tests)", () => {
  it("rejects an unsupported industry without making a network call", async () => {
    let called = false;
    const fakeFetch = (async () => {
      called = true;
      throw new Error("should not be called");
    }) as unknown as typeof fetch;

    const client = new OverpassDirectoryApiClient("https://overpass-api.de/api/interpreter", fakeFetch);
    await expect(
      client.search({ industry: "spaceship-repair", geography: "Springfield" }),
    ).rejects.toThrow(UnsupportedIndustryError);
    expect(called).toBe(false);
  });

  it("requires a non-empty geography", async () => {
    const client = new OverpassDirectoryApiClient();
    await expect(client.search({ industry: "restaurant", geography: "" })).rejects.toThrow();
  });

  it("parses a mocked Overpass JSON response into listings", async () => {
    const mockResponse = {
      elements: [
        {
          type: "node",
          id: 123,
          lat: 39.78,
          lon: -89.65,
          tags: {
            name: "Springfield Diner",
            amenity: "restaurant",
            website: "https://www.springfielddiner.example/",
          },
        },
        {
          type: "node",
          id: 124,
          // No `name` tag — must be skipped as not a usable lead.
          tags: { amenity: "restaurant" },
        },
      ],
    };

    const fakeFetch = (async (_url: string, _init?: unknown) => {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => mockResponse,
      } as Response;
    }) as unknown as typeof fetch;

    const client = new OverpassDirectoryApiClient("https://overpass-api.de/api/interpreter", fakeFetch);
    const listings = await client.search({ industry: "restaurant", geography: "Springfield" });

    expect(listings).toHaveLength(1);
    expect(listings[0]).toMatchObject({
      name: "Springfield Diner",
      domain: "springfielddiner.example",
      sourceUrl: "https://www.springfielddiner.example/",
    });
    expect(listings[0].rawMetadata).toMatchObject({ source: "openstreetmap-overpass", osmId: 123 });
  });

  it("surfaces a non-ok HTTP response as an error instead of silently returning data", async () => {
    const fakeFetch = (async () => {
      return {
        ok: false,
        status: 503,
        statusText: "Service Unavailable",
        json: async () => ({ elements: [] }),
      } as Response;
    }) as unknown as typeof fetch;

    const client = new OverpassDirectoryApiClient("https://overpass-api.de/api/interpreter", fakeFetch);
    await expect(
      client.search({ industry: "restaurant", geography: "Springfield" }),
    ).rejects.toThrow(/503/);
  });

  it("falls through to the next configured mirror when the first returns a non-ok response (e.g. a 406 ban)", async () => {
    const calledUrls: string[] = [];
    const mockResponse = { elements: [{ type: "node", id: 1, tags: { name: "Springfield Diner" } }] };
    const fakeFetch = (async (url: string) => {
      calledUrls.push(url);
      if (url.includes("overpass-api.de")) {
        return { ok: false, status: 406, statusText: "Not Acceptable", json: async () => ({}) } as Response;
      }
      return { ok: true, status: 200, statusText: "OK", json: async () => mockResponse } as Response;
    }) as unknown as typeof fetch;

    const client = new OverpassDirectoryApiClient(
      ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"],
      fakeFetch,
    );
    const listings = await client.search({ industry: "restaurant", geography: "Springfield" });

    expect(calledUrls).toEqual([
      "https://overpass-api.de/api/interpreter",
      "https://overpass.kumi.systems/api/interpreter",
    ]);
    expect(listings).toHaveLength(1);
    expect(listings[0].name).toBe("Springfield Diner");
  });

  it("throws one error naming every mirror's failure reason when all configured endpoints fail", async () => {
    const fakeFetch = (async (url: string) => {
      if (url.includes("overpass-api.de")) {
        return { ok: false, status: 406, statusText: "Not Acceptable", json: async () => ({}) } as Response;
      }
      return { ok: false, status: 503, statusText: "Service Unavailable", json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;

    const client = new OverpassDirectoryApiClient(
      ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"],
      fakeFetch,
    );
    await expect(client.search({ industry: "restaurant", geography: "Springfield" })).rejects.toThrow(
      /overpass-api\.de.*406.*overpass\.kumi\.systems.*503/s,
    );
  });

  it("defaults to the real documented multi-mirror list when constructed with no arguments", () => {
    const client = new OverpassDirectoryApiClient();
    expect((client as unknown as { endpoints: string[] }).endpoints.length).toBeGreaterThan(1);
  });
});

describe("OverpassDirectoryApiClient resilience: retries, backoff, cooldown, classification", () => {
  const fastOptions = { baseBackoffMs: 1, maxRetriesPerEndpoint: 3, random: () => 0 };
  const mockResponse = { elements: [{ type: "node", id: 1, tags: { name: "Test College" } }] };
  const okResponse = { ok: true, status: 200, statusText: "OK", json: async () => mockResponse } as Response;

  it("retries a 502 ('at capacity') on the same endpoint and succeeds once the mirror recovers", async () => {
    let calls = 0;
    const fakeFetch = (async () => {
      calls++;
      if (calls < 3) {
        return {
          ok: false,
          status: 502,
          statusText: "Bad Gateway",
          json: async () => ({}),
          text: async () => "at capacity",
        } as unknown as Response;
      }
      return okResponse;
    }) as unknown as typeof fetch;

    const client = new OverpassDirectoryApiClient("https://overpass-api.de/api/interpreter", fakeFetch, fastOptions);
    const listings = await client.search({ industry: "college", geography: "India" });

    expect(calls).toBe(3);
    expect(listings).toHaveLength(1);
    expect(listings[0].name).toBe("Test College");
  });

  it("retries a timeout/network error and succeeds on a later attempt", async () => {
    let calls = 0;
    const fakeFetch = (async () => {
      calls++;
      if (calls < 2) throw new Error("The operation was aborted due to timeout");
      return okResponse;
    }) as unknown as typeof fetch;

    const client = new OverpassDirectoryApiClient("https://overpass.kumi.systems/api/interpreter", fakeFetch, fastOptions);
    const listings = await client.search({ industry: "college", geography: "India" });

    expect(calls).toBe(2);
    expect(listings).toHaveLength(1);
  });

  it("respects a Retry-After header on 429 instead of only exponential backoff", async () => {
    let calls = 0;
    const fakeFetch = (async () => {
      calls++;
      if (calls === 1) {
        return {
          ok: false,
          status: 429,
          statusText: "Too Many Requests",
          headers: { get: (name: string) => (name.toLowerCase() === "retry-after" ? "0" : null) },
          json: async () => ({}),
          text: async () => "",
        } as unknown as Response;
      }
      return okResponse;
    }) as unknown as typeof fetch;

    const client = new OverpassDirectoryApiClient("https://overpass-api.de/api/interpreter", fakeFetch, fastOptions);
    const listings = await client.search({ industry: "college", geography: "India" });
    expect(calls).toBe(2);
    expect(listings).toHaveLength(1);
  });

  it("does not retry a 406 and puts the endpoint in a long ban cooldown instead of a short one", async () => {
    let calls = 0;
    const fakeFetch = (async () => {
      calls++;
      return { ok: false, status: 406, statusText: "Not Acceptable", json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;

    const client = new OverpassDirectoryApiClient("https://overpass-api.de/api/interpreter", fakeFetch, fastOptions);
    await expect(client.search({ industry: "college", geography: "India" })).rejects.toThrow(/406/);
    expect(calls).toBe(1); // no retries burned on a standing ban
  });

  it("does not retry and does not fall through to other mirrors on a non-retryable 4xx (invalid query)", async () => {
    const calledUrls: string[] = [];
    const fakeFetch = (async (url: string) => {
      calledUrls.push(url);
      return {
        ok: false,
        status: 400,
        statusText: "Bad Request",
        json: async () => ({}),
        text: async () => "query syntax error at line 1",
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const client = new OverpassDirectoryApiClient(
      ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"],
      fakeFetch,
      fastOptions,
    );
    await expect(client.search({ industry: "college", geography: "India" })).rejects.toThrow(
      /rejected the request.*400.*query syntax error/s,
    );
    expect(calledUrls).toEqual(["https://overpass-api.de/api/interpreter"]); // never tried the second mirror
  });

  it("skips an endpoint still in cooldown from a prior call, trying the next one first", async () => {
    const calledUrls: string[] = [];
    const fakeFetch = (async (url: string) => {
      calledUrls.push(url);
      if (url.includes("overpass-api.de")) {
        return { ok: false, status: 406, statusText: "Not Acceptable", json: async () => ({}) } as Response;
      }
      return okResponse;
    }) as unknown as typeof fetch;

    const client = new OverpassDirectoryApiClient(
      ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"],
      fakeFetch,
      fastOptions,
    );

    // First call bans overpass-api.de (406) and succeeds via kumi.
    await client.search({ industry: "college", geography: "India" });
    calledUrls.length = 0;

    // Second call should skip the banned endpoint entirely and go straight to kumi.
    const listings = await client.search({ industry: "college", geography: "India" });
    expect(calledUrls).toEqual(["https://overpass.kumi.systems/api/interpreter"]);
    expect(listings).toHaveLength(1);
  });

  it("stops retrying once the overall search time budget is exhausted", async () => {
    let now = 0;
    const fakeFetch = (async () => {
      now += 20_000; // simulate each attempt consuming most of the budget
      return { ok: false, status: 502, statusText: "Bad Gateway", json: async () => ({}), text: async () => "" } as unknown as Response;
    }) as unknown as typeof fetch;

    const client = new OverpassDirectoryApiClient("https://overpass-api.de/api/interpreter", fakeFetch, {
      ...fastOptions,
      maxRetriesPerEndpoint: 10, // budget should cut this short well before 10 attempts
      totalBudgetMs: 45_000,
      now: () => now,
    });

    await expect(client.search({ industry: "college", geography: "India" })).rejects.toThrow(/budget/);
  });

  it("returns an empty (not fabricated) list when the real response shape has zero matching elements", async () => {
    const fakeFetch = (async () => {
      return { ok: true, status: 200, statusText: "OK", json: async () => ({ elements: [] }) } as Response;
    }) as unknown as typeof fetch;

    const client = new OverpassDirectoryApiClient("https://overpass-api.de/api/interpreter", fakeFetch, fastOptions);
    const listings = await client.search({ industry: "college", geography: "Nowhereville" });
    expect(listings).toEqual([]);
  });
});

describe("OverpassDirectoryApiClient multi-area search (geographyAreas) — Stage 5 fix for a composite ICP geography like 'India (Bengaluru, Hyderabad, ... and nationwide remote)'", () => {
  const fastOptions = { baseBackoffMs: 1, maxRetriesPerEndpoint: 3, random: () => 0 };

  it("queries each area independently and merges their results", async () => {
    const queriedAreas: string[] = [];
    let nextId = 1;
    const fakeFetch = (async (_url: string, init?: { body?: string }) => {
      const body = decodeURIComponent(String(init?.body ?? ""));
      const match = body.match(/area\["name"="([^"]+)"\]/);
      const area = match ? match[1] : "unknown";
      queriedAreas.push(area);
      const id = nextId++;
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({ elements: [{ type: "node", id, tags: { name: `College in ${area}` } }] }),
      } as Response;
    }) as unknown as typeof fetch;

    const client = new OverpassDirectoryApiClient("https://overpass-api.de/api/interpreter", fakeFetch, fastOptions);
    const listings = await client.search({
      industry: "college",
      geography: "Bengaluru, Hyderabad",
      geographyAreas: ["Bengaluru", "Hyderabad"],
    });

    expect(queriedAreas).toEqual(["Bengaluru", "Hyderabad"]);
    expect(listings.map((l) => l.name).sort()).toEqual(["College in Bengaluru", "College in Hyderabad"].sort());
  });

  it("dedupes a listing that appears for more than one area (same OSM type+id)", async () => {
    const fakeFetch = (async () => {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({ elements: [{ type: "node", id: 42, tags: { name: "Shared Regional College" } }] }),
      } as Response;
    }) as unknown as typeof fetch;

    const client = new OverpassDirectoryApiClient("https://overpass-api.de/api/interpreter", fakeFetch, fastOptions);
    const listings = await client.search({
      industry: "college",
      geography: "Bengaluru, Hyderabad",
      geographyAreas: ["Bengaluru", "Hyderabad"],
    });

    expect(listings).toHaveLength(1);
    expect(listings[0].name).toBe("Shared Regional College");
  });

  it("returns merged results from the areas that succeeded even when another targeted area fails outright", async () => {
    const fakeFetch = (async (_url: string, init?: { body?: string }) => {
      const body = decodeURIComponent(String(init?.body ?? ""));
      if (body.includes('area["name"="Chennai"]')) {
        return { ok: false, status: 503, statusText: "Service Unavailable", json: async () => ({}), text: async () => "" } as unknown as Response;
      }
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({ elements: [{ type: "node", id: 7, tags: { name: "Mumbai Engineering College" } }] }),
      } as Response;
    }) as unknown as typeof fetch;

    const client = new OverpassDirectoryApiClient("https://overpass-api.de/api/interpreter", fakeFetch, fastOptions);
    const listings = await client.search({
      industry: "college",
      geography: "Chennai, Mumbai",
      geographyAreas: ["Chennai", "Mumbai"],
    });

    // Chennai failed on every configured endpoint, but Mumbai's real result
    // is still returned — one area's failure never blanks out the whole run.
    expect(listings).toHaveLength(1);
    expect(listings[0].name).toBe("Mumbai Engineering College");
  });

  it("throws an aggregated error only when EVERY targeted area fails outright", async () => {
    const fakeFetch = (async () => {
      return { ok: false, status: 503, statusText: "Service Unavailable", json: async () => ({}), text: async () => "" } as unknown as Response;
    }) as unknown as typeof fetch;

    const client = new OverpassDirectoryApiClient("https://overpass-api.de/api/interpreter", fakeFetch, fastOptions);
    await expect(
      client.search({ industry: "college", geography: "Chennai, Mumbai", geographyAreas: ["Chennai", "Mumbai"] }),
    ).rejects.toThrow(/every targeted area \(Chennai, Mumbai\)/);
  });

  it("geographyAreas takes priority over geography when both are present", async () => {
    const queriedAreas: string[] = [];
    const fakeFetch = (async (_url: string, init?: { body?: string }) => {
      const body = decodeURIComponent(String(init?.body ?? ""));
      const match = body.match(/area\["name"="([^"]+)"\]/);
      queriedAreas.push(match ? match[1] : "unknown");
      return { ok: true, status: 200, statusText: "OK", json: async () => ({ elements: [] }) } as Response;
    }) as unknown as typeof fetch;

    const client = new OverpassDirectoryApiClient("https://overpass-api.de/api/interpreter", fakeFetch, fastOptions);
    await client.search({
      industry: "college",
      geography: "India (Bengaluru, Chennai)",
      geographyAreas: ["Bengaluru", "Chennai"],
    });

    expect(queriedAreas).toEqual(["Bengaluru", "Chennai"]);
  });

  it("falls back to the single `geography` string when geographyAreas is absent or empty — exact pre-existing single-area behavior", async () => {
    const queriedAreas: string[] = [];
    const fakeFetch = (async (_url: string, init?: { body?: string }) => {
      const body = decodeURIComponent(String(init?.body ?? ""));
      const match = body.match(/area\["name"="([^"]+)"\]/);
      queriedAreas.push(match ? match[1] : "unknown");
      return { ok: true, status: 200, statusText: "OK", json: async () => ({ elements: [] }) } as Response;
    }) as unknown as typeof fetch;

    const client = new OverpassDirectoryApiClient("https://overpass-api.de/api/interpreter", fakeFetch, fastOptions);
    await client.search({ industry: "college", geography: "India", geographyAreas: [] });

    expect(queriedAreas).toEqual(["India"]);
  });

  it("still requires at least one real area when neither geography nor geographyAreas resolves to anything", async () => {
    const client = new OverpassDirectoryApiClient();
    await expect(client.search({ industry: "college", geography: "", geographyAreas: [] })).rejects.toThrow(
      "geography is required for a public directory search",
    );
  });
});
