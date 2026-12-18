import { describe, it, expect, vi } from "vitest";

vi.mock("../src/lib/ssrfGuard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/ssrfGuard.js")>();
  return { ...actual, assertSafeUrl: vi.fn(async () => {}) };
});

import { verifyOrganizationWebsite, detectParkedDomainEvidence, checkDomainReachability } from "../src/agents/companyVerification.js";
import { CrawlServiceUnreachableError, type CrawlBackend, type CrawlFetchResult } from "../src/agents/websiteCrawler.js";
import type { SafeFetchResponse } from "../src/lib/ssrfGuard.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_ID = "22222222-2222-2222-2222-222222222222";
const ORG_ID = "33333333-3333-3333-3333-333333333333";

function fakeHeaders(map: Record<string, string> = {}): SafeFetchResponse["headers"] {
  return { get: (name: string) => map[name.toLowerCase()] ?? null };
}

/** Default reachability stub for tests that don't care about it: reports the
 * domain reachable with no redirect, and never makes a real network call —
 * existing tests pass this (or `null` to skip the probe outright) so none of
 * them depend on real DNS resolution of fake ".test" domains. */
function sameHostReachabilityProbe(url: string): Promise<SafeFetchResponse> {
  return Promise.resolve({
    ok: true,
    status: 200,
    statusText: "OK",
    url,
    headers: fakeHeaders(),
    text: async () => "",
    json: async () => ({}),
  });
}

function buildTenantDb() {
  const rowsByQuery = { rowCount: 1, rows: [{ verification_state: undefined }] };
  const query = vi.fn().mockResolvedValue(rowsByQuery);
  return { query };
}

function updateCalls(tenantDb: ReturnType<typeof buildTenantDb>) {
  return tenantDb.query.mock.calls.filter((c) => (c[0] as string).includes("UPDATE discovered_organizations SET"));
}

function evidenceCalls(tenantDb: ReturnType<typeof buildTenantDb>) {
  return tenantDb.query.mock.calls.filter((c) => (c[0] as string).includes("INSERT INTO organization_verification_evidence"));
}

const fakeFetch = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;

describe("verifyOrganizationWebsite", () => {
  it("records not_configured and never claims verification when CRAWL4AI_BASE_URL is unset", async () => {
    const tenantDb = buildTenantDb();
    const outcome = await verifyOrganizationWebsite(
      tenantDb,
      { tenantId: TENANT_ID, projectId: PROJECT_ID, organizationId: ORG_ID, organizationName: "Acme Co", domain: "acme.test" },
      undefined,
    );
    expect(outcome.status).toBe("not_configured");
    expect(outcome.verificationState).toBeNull();
    expect(tenantDb.query).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO company_verifications"), expect.arrayContaining(["not_configured"]));
  });

  it("records unverified and website_status 'unavailable' when the organization has no domain", async () => {
    const tenantDb = buildTenantDb();
    const outcome = await verifyOrganizationWebsite(
      tenantDb,
      { tenantId: TENANT_ID, projectId: PROJECT_ID, organizationId: ORG_ID, organizationName: "Acme Co", domain: null },
      "http://crawl4ai.invalid",
    );
    expect(outcome.status).toBe("unverified");
    expect(outcome.reason).toContain("no domain");
    const calls = updateCalls(tenantDb);
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toEqual([false, "unavailable", "discovered", ORG_ID, TENANT_ID, null]);
  });

  it("records verified with a real extracted description when pages are actually crawled", async () => {
    const backend: CrawlBackend = {
      async fetchPage(url: string): Promise<CrawlFetchResult> {
        return { url, statusCode: 200, html: "<h1>About Acme</h1><p>We build cloud infrastructure automation tools.</p>", title: "About" };
      },
    };
    const tenantDb = buildTenantDb();
    const outcome = await verifyOrganizationWebsite(
      tenantDb,
      { tenantId: TENANT_ID, projectId: PROJECT_ID, organizationId: ORG_ID, organizationName: "Acme Co", domain: "acme.test" },
      "http://crawl4ai.invalid",
      { paths: ["/about"], backend, fetchImpl: fakeFetch, requestsPerSecond: 1000, reachabilityProbe: sameHostReachabilityProbe },
    );
    expect(outcome.status).toBe("verified");
    expect(outcome.extractedDescription).toContain("cloud infrastructure automation");
    expect(outcome.pagesCrawled).toHaveLength(1);
  });

  it("records needs_review (not a rejection) when the crawl runs but finds no accessible pages", async () => {
    const backend: CrawlBackend = {
      async fetchPage(): Promise<CrawlFetchResult> {
        return { url: "http://acme.test/about", statusCode: 404, html: "" };
      },
    };
    const tenantDb = buildTenantDb();
    const outcome = await verifyOrganizationWebsite(
      tenantDb,
      { tenantId: TENANT_ID, projectId: PROJECT_ID, organizationId: ORG_ID, organizationName: "Acme Co", domain: "acme.test" },
      "http://crawl4ai.invalid",
      { paths: ["/about"], backend, fetchImpl: fakeFetch, requestsPerSecond: 1000, reachabilityProbe: null },
    );
    expect(outcome.status).toBe("needs_review");

    // Gap closed (docs/PROSPECT_DISCOVERY_PRODUCTION_READINESS.md): this is
    // the single most common real-world verification outcome (every
    // candidate URL skipped/unreachable) and previously the only outcome in
    // this function that recorded NO organization_verification_evidence row
    // at all — a strong candidate for why that table had 0 rows despite
    // dozens of real attempts live. A failed crawl attempt IS evidence.
    const evidence = evidenceCalls(tenantDb);
    expect(evidence).toHaveLength(1);
    expect(evidence[0][1]).toEqual(
      expect.arrayContaining([TENANT_ID, PROJECT_ID, ORG_ID, "official_site_crawl", "crawl4ai", "failed_attempt", "low"]),
    );
  });

  it("records needs_review (Phase 1 website-identity check) when the crawled site never mentions the organization's own name", async () => {
    // Regression for the root cause behind the live "Intero Restaurant"
    // bug: a reachable domain that crawls fine is NOT sufficient evidence it
    // actually represents this organization — it must independently mention
    // the organization's own name somewhere in the crawled content.
    const backend: CrawlBackend = {
      async fetchPage(url: string): Promise<CrawlFetchResult> {
        return { url, statusCode: 200, html: "<h1>Welcome to Totally Unrelated Co</h1><p>We sell widgets.</p>", title: "Home" };
      },
    };
    const tenantDb = buildTenantDb();
    const outcome = await verifyOrganizationWebsite(
      tenantDb,
      { tenantId: TENANT_ID, projectId: PROJECT_ID, organizationId: ORG_ID, organizationName: "Intero Restaurant", domain: "interorestaurant.test" },
      "http://crawl4ai.invalid",
      { paths: ["/"], backend, fetchImpl: fakeFetch, requestsPerSecond: 1000, reachabilityProbe: sameHostReachabilityProbe },
    );
    expect(outcome.status).toBe("needs_review");
    expect(outcome.reason).toContain("may not actually represent this organization");
    // A real evidence row documenting the contradiction must exist.
    const evidence = evidenceCalls(tenantDb);
    expect(evidence.some((c) => (c[1] as unknown[])[3] === "name_domain_match" && (c[1] as unknown[])[8] === "contradicts")).toBe(true);
  });

  it("flags a parked/for-sale domain as needs_review even when the page text happens to overlap the org name", async () => {
    const backend: CrawlBackend = {
      async fetchPage(url: string): Promise<CrawlFetchResult> {
        return {
          url,
          statusCode: 200,
          html: "<h1>acme.test</h1><p>This domain is for sale. Buy this domain today via Sedo.com.</p>",
          title: "acme.test is parked by GoDaddy",
        };
      },
    };
    const tenantDb = buildTenantDb();
    const outcome = await verifyOrganizationWebsite(
      tenantDb,
      { tenantId: TENANT_ID, projectId: PROJECT_ID, organizationId: ORG_ID, organizationName: "Acme Co", domain: "acme.test" },
      "http://crawl4ai.invalid",
      { paths: ["/"], backend, fetchImpl: fakeFetch, requestsPerSecond: 1000, reachabilityProbe: sameHostReachabilityProbe },
    );
    expect(outcome.status).toBe("needs_review");
    expect(outcome.reason).toContain("parked");
    const evidence = evidenceCalls(tenantDb);
    expect(evidence.some((c) => (c[1] as unknown[])[3] === "parked_domain_check")).toBe(true);
  });

  it("flags a redirect to a different registrable domain as needs_review", async () => {
    const backend: CrawlBackend = {
      async fetchPage(url: string): Promise<CrawlFetchResult> {
        return { url, statusCode: 200, html: "<h1>Acme Co</h1><p>Acme builds tools.</p>", title: "About" };
      },
    };
    const redirectProbe = (url: string): Promise<SafeFetchResponse> =>
      Promise.resolve({
        ok: true,
        status: 200,
        statusText: "OK",
        url: "https://totally-different-company.example/",
        headers: fakeHeaders(),
        text: async () => "",
        json: async () => ({}),
      });
    const tenantDb = buildTenantDb();
    const outcome = await verifyOrganizationWebsite(
      tenantDb,
      { tenantId: TENANT_ID, projectId: PROJECT_ID, organizationId: ORG_ID, organizationName: "Acme Co", domain: "acme.test" },
      "http://crawl4ai.invalid",
      { paths: ["/about"], backend, fetchImpl: fakeFetch, requestsPerSecond: 1000, reachabilityProbe: redirectProbe },
    );
    expect(outcome.status).toBe("needs_review");
    expect(outcome.reason).toContain("redirects to a different domain");
    const evidence = evidenceCalls(tenantDb);
    expect(evidence.some((c) => (c[1] as unknown[])[3] === "redirect_check")).toBe(true);
  });

  it("mirrors a verified outcome onto discovered_organizations.website_status and .verification_state", async () => {
    const backend: CrawlBackend = {
      async fetchPage(url: string): Promise<CrawlFetchResult> {
        return { url, statusCode: 200, html: "<h1>Acme Co</h1><p>Acme builds tools.</p>", title: "About" };
      },
    };
    const tenantDb = buildTenantDb();
    await verifyOrganizationWebsite(
      tenantDb,
      { tenantId: TENANT_ID, projectId: PROJECT_ID, organizationId: ORG_ID, organizationName: "Acme Co", domain: "acme.test" },
      "http://crawl4ai.invalid",
      { paths: ["/about"], backend, fetchImpl: fakeFetch, requestsPerSecond: 1000, reachabilityProbe: sameHostReachabilityProbe },
    );
    const calls = updateCalls(tenantDb);
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toEqual([false, "verified", "verified", ORG_ID, TENANT_ID, null]);
  });

  it("does NOT touch discovered_organizations.website_status/verification_state when verification was not_configured", async () => {
    const tenantDb = buildTenantDb();
    await verifyOrganizationWebsite(
      tenantDb,
      { tenantId: TENANT_ID, projectId: PROJECT_ID, organizationId: ORG_ID, organizationName: "Acme Co", domain: "acme.test" },
      undefined,
    );
    expect(updateCalls(tenantDb)).toHaveLength(0);
  });

  it("records unverified (never 'rejected') when the crawl backend is unreachable, and never-downgrades an already-verified organization", async () => {
    const backend: CrawlBackend = {
      async fetchPage(): Promise<CrawlFetchResult> {
        throw new CrawlServiceUnreachableError("http://crawl4ai.invalid", new Error("fetch failed"));
      },
    };
    const tenantDb = buildTenantDb();
    const outcome = await verifyOrganizationWebsite(
      tenantDb,
      { tenantId: TENANT_ID, projectId: PROJECT_ID, organizationId: ORG_ID, organizationName: "Acme Co", domain: "acme.test" },
      "http://crawl4ai.invalid",
      { paths: ["/about"], backend, fetchImpl: fakeFetch, requestsPerSecond: 1000, reachabilityProbe: null },
    );
    expect(outcome.status).toBe("unverified");
    expect(outcome.reason).toContain("unreachable");

    // Never-downgrade guard: the UPDATE's own CASE expressions (re-evaluated
    // against the real current row, not asserted via a second mocked SELECT)
    // are what protect a previously-verified row — this asserts the params
    // this attempt sent in carry `transient: true` and a non-'verified'
    // candidate, which is exactly what the SQL's CASE needs to trigger
    // 'reverification_required' instead of clobbering 'verified'.
    const calls = updateCalls(tenantDb);
    expect(calls).toHaveLength(1);
    const [transient, websiteStatusCandidate, verificationStateCandidate] = calls[0][1] as [boolean, string, string];
    expect(transient).toBe(true);
    expect(websiteStatusCandidate).toBe("unverified");
    expect(verificationStateCandidate).toBe("verification_failed");
    expect(calls[0][0]).toContain("website_status = 'verified' AND $1::boolean AND $2::text != 'verified' THEN website_status");
    expect(calls[0][0]).toContain("verification_state IN ('verified', 'reverification_required') AND $1::boolean AND $3::text != 'verified' THEN 'reverification_required'");
  });

  it("does NOT flap a second consecutive transient failure down to 'verification_failed' once already in 'reverification_required' (mocked-query regression guard — the real behavior is proven against a real Postgres row in companyVerificationNeverDowngrade.integration.test.ts)", async () => {
    const backend: CrawlBackend = {
      async fetchPage(): Promise<CrawlFetchResult> {
        throw new CrawlServiceUnreachableError("http://crawl4ai.invalid", new Error("fetch failed"));
      },
    };
    const tenantDb = buildTenantDb();
    await verifyOrganizationWebsite(
      tenantDb,
      { tenantId: TENANT_ID, projectId: PROJECT_ID, organizationId: ORG_ID, organizationName: "Acme Co", domain: "acme.test" },
      "http://crawl4ai.invalid",
      { paths: ["/about"], backend, fetchImpl: fakeFetch, requestsPerSecond: 1000, reachabilityProbe: null },
    );
    const calls = updateCalls(tenantDb);
    const sql = calls[0][0] as string;
    // The CASE's own protected-bucket set must include 'reverification_required',
    // not just 'verified' — this is the exact condition the real-Postgres
    // integration test exercises end-to-end.
    expect(sql).toContain("verification_state IN ('verified', 'reverification_required')");
  });
});

describe("detectParkedDomainEvidence", () => {
  it("matches known parked-domain phrasing", () => {
    const result = detectParkedDomainEvidence("This domain is for sale. Buy this domain now.", ["acme.test is parked by GoDaddy"]);
    expect(result.matched).toBe(true);
    expect(result.matchedPhrases.length).toBeGreaterThan(0);
  });

  it("does not match ordinary business content", () => {
    const result = detectParkedDomainEvidence("Acme builds cloud infrastructure automation tools for engineering teams.", ["About Acme"]);
    expect(result.matched).toBe(false);
  });
});

describe("checkDomainReachability", () => {
  it("reports no redirect when the final URL's registrable domain matches the requested one", async () => {
    const result = await checkDomainReachability("acme.test", (url) => sameHostReachabilityProbe(url));
    expect(result.reachable).toBe(true);
    expect(result.redirectedToDifferentDomain).toBeNull();
  });

  it("reports a redirect when the final URL lands on a different registrable domain", async () => {
    const result = await checkDomainReachability("acme.test", async () => ({
      ok: true,
      status: 200,
      statusText: "OK",
      url: "https://totally-different-company.example/",
      headers: fakeHeaders(),
      text: async () => "",
      json: async () => ({}),
    }));
    expect(result.redirectedToDifferentDomain).toBe("totally-different-company.example");
  });

  it("reports not reachable (never throws) when the probe itself fails", async () => {
    const result = await checkDomainReachability("dead-domain.test", async () => {
      throw new Error("could not resolve any DNS A/AAAA records");
    });
    expect(result.reachable).toBe(false);
    expect(result.failureReason).toContain("DNS");
  });
});
