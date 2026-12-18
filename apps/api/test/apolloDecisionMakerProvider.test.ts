import { describe, it, expect, vi, afterEach } from "vitest";
import {
  ApolloDecisionMakerProvider,
  NotConfiguredError,
  RateLimitedError,
  MalformedResponseError,
  AuthenticationError,
  TimeoutError,
  ProviderUnavailableError,
  resolveDecisionMakerJobTitles,
  DECISION_MAKER_TITLE_GROUPS,
} from "../src/lib/apolloDecisionMakerProvider.js";

// Same fakeFetch(status, body) helper convention as
// apps/api/test/emailVerificationProvider.test.ts /
// packages/agent-sdk/test/{googleSearchConnector,apolloConnector}.test.ts.
function fakeFetch(status: number, body: unknown): typeof fetch {
  return (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
}

/** Instant no-op sleep so retry tests don't wait out the real backoff delays. */
const instantSleep = async () => {};

afterEach(() => {
  vi.useRealTimers();
});

describe("ApolloDecisionMakerProvider", () => {
  it("reports not_configured (never fabricates a contact) when no API key is given", async () => {
    const provider = new ApolloDecisionMakerProvider(null, fakeFetch(200, { people: [] }));
    await expect(
      provider.findDecisionMakers({ organizationName: "Acme Inc", domain: "acme.com" }),
    ).rejects.toThrow(NotConfiguredError);
  });

  it("maps a real Apollo people-search response into DecisionMakerCandidate[], leaving missing fields null", async () => {
    const fetchImpl = fakeFetch(200, {
      people: [
        {
          first_name: "Jane",
          last_name: "Doe",
          title: "Owner",
          email: "jane@acme.com",
          linkedin_url: "https://linkedin.com/in/janedoe",
        },
        {
          // No title/email/phone/linkedin at all — every missing field
          // must come back null, never fabricated.
          name: "Pat Smith",
        },
      ],
    });
    const provider = new ApolloDecisionMakerProvider("key", fetchImpl);
    const candidates = await provider.findDecisionMakers({ organizationName: "Acme Inc", domain: "acme.com" });

    expect(candidates).toHaveLength(2);
    expect(candidates[0]).toMatchObject({
      name: "Jane Doe",
      title: "Owner",
      email: "jane@acme.com",
      sourceUrl: "https://linkedin.com/in/janedoe",
      sourceConfidence: "verified",
    });
    expect(candidates[1]).toMatchObject({
      name: "Pat Smith",
      title: null,
      email: null,
      phone: null,
      sourceUrl: null,
    });
  });

  it("discards Apollo's locked/un-revealed email placeholder rather than surfacing a fake-looking address", async () => {
    const fetchImpl = fakeFetch(200, {
      people: [{ name: "Jane Doe", email: "email_not_unlocked@domain.com" }],
    });
    const provider = new ApolloDecisionMakerProvider("key", fetchImpl);
    const candidates = await provider.findDecisionMakers({ organizationName: "Acme Inc", domain: null });
    expect(candidates[0].email).toBeNull();
  });

  it("skips a person record with no usable name at all, never fabricating a placeholder name", async () => {
    const fetchImpl = fakeFetch(200, { people: [{ title: "CEO", email: "x@acme.com" }] });
    const provider = new ApolloDecisionMakerProvider("key", fetchImpl);
    const candidates = await provider.findDecisionMakers({ organizationName: "Acme Inc", domain: null });
    expect(candidates).toHaveLength(0);
  });

  it("throws RateLimitedError on HTTP 429", async () => {
    const provider = new ApolloDecisionMakerProvider("key", fakeFetch(429, {}));
    await expect(
      provider.findDecisionMakers({ organizationName: "Acme Inc", domain: "acme.com" }),
    ).rejects.toThrow(RateLimitedError);
  });

  it("throws ProviderUnavailableError (not a generic Error) for a persistent 5xx response, after exhausting transient retries", async () => {
    const provider = new ApolloDecisionMakerProvider(
      "key",
      fakeFetch(500, { error: "internal error" }),
      Date.now,
      50,
      {},
      instantSleep,
    );
    await expect(
      provider.findDecisionMakers({ organizationName: "Acme Inc", domain: "acme.com" }),
    ).rejects.toThrow(/internal error/);
    await expect(
      provider.findDecisionMakers({ organizationName: "Acme Inc", domain: "acme.com" }),
    ).rejects.toBeInstanceOf(ProviderUnavailableError);
  });

  it("throws ProviderUnavailableError (not a generic Error) when every attempt hits a network-level failure", async () => {
    const fetchImpl = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const provider = new ApolloDecisionMakerProvider("key", fetchImpl, Date.now, 50, {}, instantSleep);
    await expect(
      provider.findDecisionMakers({ organizationName: "Acme Inc", domain: "acme.com" }),
    ).rejects.toBeInstanceOf(ProviderUnavailableError);
  });

  it("throws TimeoutError (not ProviderUnavailableError) when every attempt is aborted for timing out", async () => {
    const fetchImpl = (async () => {
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      throw err;
    }) as unknown as typeof fetch;
    const provider = new ApolloDecisionMakerProvider("key", fetchImpl, Date.now, 50, {}, instantSleep);
    await expect(
      provider.findDecisionMakers({ organizationName: "Acme Inc", domain: "acme.com" }),
    ).rejects.toBeInstanceOf(TimeoutError);
  });

  it("throws AuthenticationError (not a generic Error) on HTTP 401, without retrying", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response(JSON.stringify({}), { status: 401 });
    }) as unknown as typeof fetch;
    const provider = new ApolloDecisionMakerProvider("bad-key", fetchImpl, Date.now, 50, {}, instantSleep);
    await expect(
      provider.findDecisionMakers({ organizationName: "Acme Inc", domain: "acme.com" }),
    ).rejects.toBeInstanceOf(AuthenticationError);
    expect(calls).toBe(1);
  });

  it("retries a transient 503 and succeeds on a later attempt", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls < 3) return new Response(JSON.stringify({}), { status: 503 });
      return new Response(JSON.stringify({ people: [{ name: "Jane Doe" }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const provider = new ApolloDecisionMakerProvider("key", fetchImpl, Date.now, 50, {}, instantSleep);
    const candidates = await provider.findDecisionMakers({ organizationName: "Acme Inc", domain: "acme.com" });
    expect(calls).toBe(3);
    expect(candidates).toHaveLength(1);
  });

  it("falls back to DEFAULT_DECISION_MAKER_TITLES when no jobTitles filter is given (never an unscoped/empty search)", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      capturedBody = JSON.parse(init?.body as string);
      return new Response(JSON.stringify({ people: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    const provider = new ApolloDecisionMakerProvider("key", fetchImpl);
    await provider.findDecisionMakers({ organizationName: "Acme Inc", domain: "acme.com" });
    expect(Array.isArray(capturedBody?.person_titles)).toBe(true);
    expect((capturedBody?.person_titles as string[]).length).toBeGreaterThan(0);
  });

  it("uses caller-supplied filters (jobTitles/seniorities/departments/locations/companySizeRanges) instead of the hardcoded default — never one forced ICP", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      capturedBody = JSON.parse(init?.body as string);
      return new Response(JSON.stringify({ people: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    const provider = new ApolloDecisionMakerProvider("key", fetchImpl, Date.now, 50, {
      jobTitles: ["CTO", "VP Engineering", "Head of Engineering"],
      seniorities: ["c_suite", "vp"],
      departments: ["engineering"],
      locations: ["California, US"],
      companySizeRanges: ["11,50"],
    });
    await provider.findDecisionMakers({ organizationName: "Acme Inc", domain: "acme.com" });
    expect(capturedBody).toMatchObject({
      person_titles: ["CTO", "VP Engineering", "Head of Engineering"],
      person_seniorities: ["c_suite", "vp"],
      person_departments: ["engineering"],
      person_locations: ["California, US"],
      organization_num_employees_ranges: ["11,50"],
    });
  });

  it("throws MalformedResponseError when the response body isn't valid JSON", async () => {
    const fetchImpl = (async () => new Response("not json", { status: 200 })) as unknown as typeof fetch;
    const provider = new ApolloDecisionMakerProvider("key", fetchImpl);
    await expect(
      provider.findDecisionMakers({ organizationName: "Acme Inc", domain: "acme.com" }),
    ).rejects.toThrow(MalformedResponseError);
  });

  it("requires organizationName or domain rather than making an unscoped request", async () => {
    const provider = new ApolloDecisionMakerProvider("key", fakeFetch(200, { people: [] }));
    await expect(
      provider.findDecisionMakers({ organizationName: "", domain: null }),
    ).rejects.toThrow(/requires organizationName or domain/);
  });

  it("self-throttles via the injected clock (SlidingWindowRateLimiter reused, not reinvented)", async () => {
    let clockCalls = 0;
    const clock = () => {
      clockCalls += 1;
      return 12_345;
    };
    const provider = new ApolloDecisionMakerProvider("key", fakeFetch(200, { people: [] }), clock);
    await provider.findDecisionMakers({ organizationName: "Acme Inc", domain: "acme.com" });
    expect(clockCalls).toBeGreaterThan(0);
  });
});

describe("resolveDecisionMakerJobTitles (spec Phase 6: let the user choose relevant titles per product)", () => {
  it("returns undefined when neither titleGroups nor jobTitles is supplied, preserving the provider's own default", () => {
    expect(resolveDecisionMakerJobTitles({})).toBeUndefined();
  });

  it("resolves the 'technology' group to CTO/CIO/VP Engineering/IT Director titles, for an infra product", () => {
    const titles = resolveDecisionMakerJobTitles({ titleGroups: ["technology"] });
    expect(titles).toEqual(DECISION_MAKER_TITLE_GROUPS.technology);
  });

  it("resolves the 'sales' group to CRO/VP Sales/Sales Director titles, for a CRM product — never the same titles as 'technology'", () => {
    const salesTitles = resolveDecisionMakerJobTitles({ titleGroups: ["sales"] });
    const techTitles = resolveDecisionMakerJobTitles({ titleGroups: ["technology"] });
    expect(salesTitles).toEqual(DECISION_MAKER_TITLE_GROUPS.sales);
    expect(salesTitles).not.toEqual(techTitles);
  });

  it("merges multiple named groups and de-duplicates against custom jobTitles", () => {
    const titles = resolveDecisionMakerJobTitles({
      titleGroups: ["sales", "marketing"],
      jobTitles: ["cro", "Head of Partnerships"],
    });
    expect(titles).toEqual(
      expect.arrayContaining([...DECISION_MAKER_TITLE_GROUPS.sales, ...DECISION_MAKER_TITLE_GROUPS.marketing, "Head of Partnerships"]),
    );
    // "cro" is already in the sales group — never duplicated.
    expect(titles!.filter((t) => t === "cro")).toHaveLength(1);
  });

  it("ignores an unknown group name rather than throwing", () => {
    expect(() => resolveDecisionMakerJobTitles({ titleGroups: ["not_a_real_group"] })).not.toThrow();
    expect(resolveDecisionMakerJobTitles({ titleGroups: ["not_a_real_group"] })).toBeUndefined();
  });
});
