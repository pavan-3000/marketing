import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import request from "supertest";
import { createHash } from "node:crypto";

// Same mocking pattern as discovery.test.ts/seo.test.ts: fake the pg pool
// so these are true unit tests with no real Postgres, and stub global
// fetch for the route-level Crawl4AI calls (crawl4aiClient.ts/
// competitorChangeDetection.ts have their own pure-function unit tests
// below too).
const queryMock = vi.fn();
const releaseMock = vi.fn();
const connectMock = vi.fn(async () => ({ query: queryMock, release: releaseMock }));

// withTenantContext (used by the background competitor-discovery runner —
// see routes/competitors.ts's runCompetitorDiscoveryInBackground) is mocked
// as a no-op success by default so a POST /discover test's fire-and-forget
// background call never touches the route-level queryMock queue (which is
// reserved for the synchronous request path's own expected call sequence).
// Tests that care about the background runner's own behavior call
// runCompetitorDiscoveryInBackground directly and override this mock.
const withTenantContextMock = vi.fn(async (_tenantId: string, fn: (client: { query: ReturnType<typeof vi.fn> }) => unknown) =>
  fn({ query: vi.fn().mockResolvedValue(undefined) }),
);

vi.mock("../src/db/pool.js", () => ({
  pool: { connect: connectMock },
  withTenantContext: (...args: Parameters<typeof withTenantContextMock>) => withTenantContextMock(...args),
}));

// SSRF guard (../src/lib/ssrfGuard.js) does real DNS resolution + a pinned
// http/https connection by design (see docs/SECURITY_HARDENING_MILESTONE_1.md)
// — neutralize it here so these route-level tests keep intercepting outbound
// requests at the global-`fetch` layer, instead of hitting a real network.
// Real DNS/rebinding/private-IP behavior is covered for real in
// test/ssrfGuard.test.ts.
vi.mock("../src/lib/ssrfGuard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/ssrfGuard.js")>();
  return {
    ...actual,
    assertSafeUrl: vi.fn(async () => {}),
    safeFetch: vi.fn((url: string, init?: unknown) => (globalThis.fetch as typeof fetch)(url, init as RequestInit)),
  };
});

const { competitorsRouter, runCompetitorDiscoveryInBackground } = await import("../src/routes/competitors.js");
const { errorHandler } = await import("../src/middleware/errorHandler.js");
const { extractKeywords } = await import("../src/lib/keywordExtraction.js");
const { detectCompetitorChanges } = await import("../src/lib/competitorChangeDetection.js");
const { fetchCompetitorPage, Crawl4AINotConfiguredError, Crawl4AIUnreachableError } = await import(
  "../src/lib/crawl4aiClient.js"
);

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/tenants/:tenantId/projects/:projectId/competitors", competitorsRouter);
  app.use(errorHandler);
  return app;
}

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";
const COMPETITOR_1 = "66666666-6666-6666-6666-666666666666";
const USER_1 = "user-1";

beforeEach(() => {
  queryMock.mockReset();
  releaseMock.mockReset();
  connectMock.mockClear();
  withTenantContextMock.mockClear();
  withTenantContextMock.mockImplementation(async (_tenantId: string, fn: (client: { query: ReturnType<typeof vi.fn> }) => unknown) =>
    fn({ query: vi.fn().mockResolvedValue(undefined) }),
  );
  delete process.env.CRAWL4AI_BASE_URL;
});

afterEach(() => {
  vi.unstubAllGlobals();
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

function fakeResponse(opts: { ok: boolean; status: number; json?: unknown }) {
  return {
    ok: opts.ok,
    status: opts.status,
    statusText: "",
    json: async () => opts.json ?? {},
  } as unknown as Response;
}

// ---------------------------------------------------------------------------
// extractKeywords (pure)
// ---------------------------------------------------------------------------

describe("keywordExtraction.extractKeywords", () => {
  it("lowercases, strips stopwords, and ranks by frequency", () => {
    const result = extractKeywords("Pipeline pipeline Growth growth growth and the a plan", 10);
    expect(result[0]).toEqual({ keyword: "growth", frequency: 3 });
    expect(result.find((k) => k.keyword === "the")).toBeUndefined();
  });

  it("returns an empty array for empty text", () => {
    expect(extractKeywords("")).toEqual([]);
  });

  it("detects a real recurring multi-word phrase via n-gram counting", () => {
    const text =
      "Join our DevOps training program today. This DevOps training program covers real pipelines, " +
      "not just theory. Every DevOps training cohort ships a project.";
    const result = extractKeywords(text, 20);
    expect(result.find((k) => k.keyword === "devops training")).toEqual({ keyword: "devops training", frequency: 3 });
  });

  it("never counts a one-off phrase (appearing only once) as a keyword", () => {
    const text = "Developer academy opens enrollment soon. Nothing else in this text repeats at all here ever.";
    const result = extractKeywords(text, 20);
    expect(result.find((k) => k.keyword === "developer academy")).toBeUndefined();
  });

  it("never treats a stuttered repeated single word as a meaningful phrase", () => {
    const result = extractKeywords("growth growth growth pipeline pipeline", 20);
    expect(result.find((k) => k.keyword === "growth growth")).toBeUndefined();
    expect(result.find((k) => k.keyword === "pipeline pipeline")).toBeUndefined();
  });

  it("filters generic website-chrome filler words, not just classic stopwords", () => {
    const result = extractKeywords("Click here to read more. Our privacy policy and cookies page. Home.", 20);
    expect(result).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// detectCompetitorChanges (pure)
// ---------------------------------------------------------------------------

describe("competitorChangeDetection.detectCompetitorChanges", () => {
  it("flags every current page as new_page when there is no prior snapshot", () => {
    const current = [{ url: "https://x.com/", pageType: "home", extractedText: "hello world", contentHash: "h1" }];
    const changes = detectCompetitorChanges(null, current);
    expect(changes).toEqual([
      expect.objectContaining({ changeType: "new_page", pageUrl: "https://x.com/" }),
    ]);
  });

  it("flags content_changed when a known page's contentHash differs", () => {
    const previous = [
      { url: "https://x.com/pricing", pageType: "pricing", extractedText: "old pricing text here", contentHash: "h1" },
    ];
    const current = [
      {
        url: "https://x.com/pricing",
        pageType: "pricing",
        extractedText: "brand new pricing text with different words entirely",
        contentHash: "h2",
      },
    ];
    const changes = detectCompetitorChanges(previous, current);
    expect(changes).toHaveLength(1);
    expect(changes[0].changeType).toBe("content_changed");
    expect(changes[0].diffSummary).toMatch(/word count/);
  });

  it("does not flag anything when contentHash is unchanged", () => {
    const page = { url: "https://x.com/about", pageType: "about", extractedText: "same text", contentHash: "h1" };
    const changes = detectCompetitorChanges([page], [page]);
    expect(changes).toEqual([]);
  });

  it("flags page_removed when a previously-seen URL is missing from the new crawl", () => {
    const previous = [{ url: "https://x.com/blog", pageType: "blog", extractedText: "blog text", contentHash: "h1" }];
    const changes = detectCompetitorChanges(previous, []);
    expect(changes).toEqual([
      expect.objectContaining({ changeType: "page_removed", pageUrl: "https://x.com/blog" }),
    ]);
  });
});

// ---------------------------------------------------------------------------
// crawl4aiClient (pure, injectable fetchImpl)
// ---------------------------------------------------------------------------

describe("crawl4aiClient.fetchCompetitorPage", () => {
  it("throws Crawl4AINotConfiguredError when no baseUrl/CRAWL4AI_BASE_URL is set", async () => {
    await expect(fetchCompetitorPage("https://x.com/")).rejects.toBeInstanceOf(Crawl4AINotConfiguredError);
  });

  it("throws Crawl4AIUnreachableError on a network failure", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    await expect(
      fetchCompetitorPage("https://x.com/", { baseUrl: "http://crawl4ai.local", fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toBeInstanceOf(Crawl4AIUnreachableError);
  });

  it("returns html+title on success", async () => {
    const fetchImpl = vi.fn(async () =>
      fakeResponse({ ok: true, status: 200, json: { results: [{ html: "<p>hi</p>", metadata: { title: "Hi" } }] } }),
    );
    const result = await fetchCompetitorPage("https://x.com/", {
      baseUrl: "http://crawl4ai.local",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.html).toBe("<p>hi</p>");
    expect(result.title).toBe("Hi");
  });
});

// ---------------------------------------------------------------------------
// routes
// ---------------------------------------------------------------------------

describe("tenant isolation", () => {
  it("denies GET /competitors when the caller has no active membership in the requested tenant", async () => {
    const app = buildApp();
    queueResponses([undefined, undefined, { rowCount: 0, rows: [] }]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(403);
  });
});

describe("competitors CRUD", () => {
  it("lists competitors for a project", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] }, // assertProjectInTenant
      { rowCount: 1, rows: [{ id: COMPETITOR_1, name: "Acme", domain: "acme.example.com" }] },
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.competitors).toHaveLength(1);
  });

  it("creates a competitor", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] }, // assertProjectInTenant
      {
        rowCount: 1,
        rows: [{ id: COMPETITOR_1, name: "Acme", domain: "acme.example.com", is_active: true }],
      },
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors`)
      .set("X-Dev-User-Id", USER_1)
      .send({ name: "Acme", domain: "acme.example.com" });

    expect(res.status).toBe(201);
    expect(res.body.competitor.domain).toBe("acme.example.com");
  });

  it("rejects creating a competitor with no domain", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), { rowCount: 1, rows: [] }]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors`)
      .set("X-Dev-User-Id", USER_1)
      .send({ name: "Acme" });

    expect(res.status).toBe(400);
  });

  it("updates a competitor", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] }, // assertProjectInTenant
      { rowCount: 1, rows: [{ id: COMPETITOR_1 }] }, // loadCompetitorOr404
      { rowCount: 1, rows: [{ id: COMPETITOR_1, name: "Acme Inc", domain: "acme.example.com" }] },
    ]);

    const res = await request(app)
      .patch(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/${COMPETITOR_1}`)
      .set("X-Dev-User-Id", USER_1)
      .send({ name: "Acme Inc" });

    expect(res.status).toBe(200);
    expect(res.body.competitor.name).toBe("Acme Inc");
  });

  it("404s updating a competitor that doesn't belong to this project", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), { rowCount: 1, rows: [] }, { rowCount: 0, rows: [] }]);

    const res = await request(app)
      .patch(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/${COMPETITOR_1}`)
      .set("X-Dev-User-Id", USER_1)
      .send({ name: "x" });

    expect(res.status).toBe(404);
  });

  it("deletes a competitor", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] },
      { rowCount: 1, rows: [{ id: COMPETITOR_1 }] },
      undefined, // DELETE
    ]);

    const res = await request(app)
      .delete(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/${COMPETITOR_1}`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(204);
  });
});

describe("POST /competitors/:id/crawl", () => {
  it("fails honestly with 502 when Crawl4AI is unreachable", async () => {
    const app = buildApp();
    process.env.CRAWL4AI_BASE_URL = "http://crawl4ai.local";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    );
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] }, // assertProjectInTenant
      { rowCount: 1, rows: [{ id: COMPETITOR_1, domain: "acme.example.com" }] }, // loadCompetitorOr404
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/${COMPETITOR_1}/crawl`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(502);
  });

  it("fails honestly with 502 when CRAWL4AI_BASE_URL is not configured", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] },
      { rowCount: 1, rows: [{ id: COMPETITOR_1, domain: "acme.example.com" }] },
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/${COMPETITOR_1}/crawl`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(502);
  });

  it("crawls, stores a snapshot, and detects new_page/content_changed/page_removed against the prior snapshot", async () => {
    const app = buildApp();
    process.env.CRAWL4AI_BASE_URL = "http://crawl4ai.local";

    // Fixed candidate paths are /, /about, /pricing, /blog. Simulate:
    //  - "/" unchanged content (same html both times isn't tested here, we
    //    only crawl once per request) — first crawl, so from the
    //    perspective of this single request, the "previous snapshot" fixture
    //    below stands in for an earlier crawl's pages.
    //  - "/about" 404s (not found this crawl) -> combined with it being in
    //    the "previous" snapshot fixture, produces page_removed.
    //  - "/pricing" returns new content -> content_changed vs. the fixture's
    //    stored contentHash.
    //  - "/blog" 404s and was never in the previous snapshot -> no change.
    // fetchCompetitorPage always POSTs to `${baseUrl}/crawl` — the actual
    // target page URL being crawled is inside the request body
    // ({ urls: [url] }), not the fetch request's own URL, so the mock must
    // inspect `init.body` to tell pages apart.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const requestedUrl = JSON.parse(String(init?.body ?? "{}")).urls?.[0] as string | undefined;
        if (requestedUrl?.endsWith("/about")) return fakeResponse({ ok: false, status: 404 });
        if (requestedUrl?.endsWith("/blog")) return fakeResponse({ ok: false, status: 404 });
        if (requestedUrl?.endsWith("/pricing")) {
          return fakeResponse({
            ok: true,
            status: 200,
            json: { results: [{ html: "<html><title>Pricing</title><body>brand new pricing copy</body></html>" }] },
          });
        }
        // "/"
        return fakeResponse({
          ok: true,
          status: 200,
          json: { results: [{ html: "<html><title>Home</title><body>welcome home page</body></html>" }] },
        });
      }),
    );

    const previousSnapshot = {
      id: "snap-prev",
      pages: [
        {
          // Matches exactly what stripHtml(..) produces for the "/" fixture
          // HTML below (title text is included in the stripped text), so
          // this page's contentHash is unchanged across the two crawls.
          url: "https://acme.example.com/",
          pageType: "home",
          title: "Home",
          extractedText: "Home welcome home page",
          contentHash: createHash("sha256").update("Home welcome home page").digest("hex"),
        },
        {
          url: "https://acme.example.com/about",
          pageType: "about",
          title: "About",
          extractedText: "about us text",
          contentHash: "old-about-hash",
        },
        {
          url: "https://acme.example.com/pricing",
          pageType: "pricing",
          title: "Pricing",
          extractedText: "old pricing copy",
          contentHash: "old-pricing-hash",
        },
      ],
    };

    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] }, // assertProjectInTenant
      { rowCount: 1, rows: [{ id: COMPETITOR_1, domain: "acme.example.com" }] }, // loadCompetitorOr404
      { rowCount: 1, rows: [previousSnapshot] }, // previous snapshot lookup
      { rowCount: 1, rows: [{ id: "snap-new", competitor_id: COMPETITOR_1, pages: [] }] }, // INSERT snapshot
      { rowCount: 1, rows: [{ id: "chg-1", change_type: "content_changed", page_url: "https://acme.example.com/pricing" }] },
      { rowCount: 1, rows: [{ id: "chg-2", change_type: "page_removed", page_url: "https://acme.example.com/about" }] },
      // Deterministic classification lookup — this competitor has no
      // competitor_type yet, so handleCrawl reads this project's own latest
      // extracted_keywords to attempt classifyCompetitor. No growth
      // analysis exists in this fixture, so ownKeywords is empty and
      // classifyCompetitor honestly returns null (no UPDATE query follows).
      { rowCount: 0, rows: [] },
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/${COMPETITOR_1}/crawl`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(201);
    expect(res.body.snapshot.id).toBe("snap-new");
    expect(res.body.changesDetected).toHaveLength(2);
    const types = res.body.changesDetected.map((c: { change_type: string }) => c.change_type).sort();
    expect(types).toEqual(["content_changed", "page_removed"]);
    expect(res.body.competitorType).toBeNull();
  });

  it("Competitor Intelligence presets: Quick Scan attempts at most 2 pages per tracked competitor", async () => {
    const app = buildApp();
    process.env.CRAWL4AI_BASE_URL = "http://crawl4ai.local";
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const requestedUrl = JSON.parse(String(init?.body ?? "{}")).urls?.[0] as string | undefined;
        if (requestedUrl) requestedUrls.push(requestedUrl);
        return fakeResponse({ ok: true, status: 200, json: { results: [{ html: "<html><title>Home</title><body>hi</body></html>" }] } });
      }),
    );
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] },
      { rowCount: 1, rows: [{ id: COMPETITOR_1, domain: "acme.example.com" }] },
      { rowCount: 0, rows: [] }, // no previous snapshot -> every successfully-crawled page is a "new_page" change
      { rowCount: 1, rows: [{ id: "snap-new", competitor_id: COMPETITOR_1, pages: [] }] },
      // Quick Scan: 2 candidate paths, both succeed in this mock -> 2 "new_page" change inserts.
      { rowCount: 1, rows: [{ id: "chg-1" }] },
      { rowCount: 1, rows: [{ id: "chg-2" }] },
      { rowCount: 0, rows: [] }, // classification lookup (no growth analysis on file)
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/${COMPETITOR_1}/crawl`)
      .set("X-Dev-User-Id", USER_1)
      .send({ preset: "quick" });

    expect(res.status).toBe(201);
    // Quick Scan caps at 2 pages — the first 2 entries of COMPETITOR_CANDIDATE_PATHS (/, /about), never more.
    expect(requestedUrls.length).toBeLessThanOrEqual(2);
  });

  it("Competitor Intelligence presets: Deep Research attempts up to 8 pages per tracked competitor", async () => {
    const app = buildApp();
    process.env.CRAWL4AI_BASE_URL = "http://crawl4ai.local";
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const requestedUrl = JSON.parse(String(init?.body ?? "{}")).urls?.[0] as string | undefined;
        if (requestedUrl) requestedUrls.push(requestedUrl);
        return fakeResponse({ ok: true, status: 200, json: { results: [{ html: "<html><title>Home</title><body>hi</body></html>" }] } });
      }),
    );
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] },
      { rowCount: 1, rows: [{ id: COMPETITOR_1, domain: "acme.example.com" }] },
      { rowCount: 0, rows: [] }, // no previous snapshot
      { rowCount: 1, rows: [{ id: "snap-new", competitor_id: COMPETITOR_1, pages: [] }] },
      // Deep Research: all 8 COMPETITOR_CANDIDATE_PATHS succeed in this mock -> 8 "new_page" change inserts.
      ...Array.from({ length: 8 }, (_, i) => ({ rowCount: 1, rows: [{ id: `chg-${i}` }] })),
      { rowCount: 0, rows: [] }, // classification lookup
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/${COMPETITOR_1}/crawl`)
      .set("X-Dev-User-Id", USER_1)
      .send({ preset: "deep" });

    expect(res.status).toBe(201);
    expect(requestedUrls.length).toBeLessThanOrEqual(8);
    expect(requestedUrls.length).toBeGreaterThan(3); // genuinely more than balanced's default 3
  });
});

describe("GET /competitors/:id/report", () => {
  it("returns an honest no-crawl-yet report when there is no snapshot", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] }, // assertProjectInTenant
      { rowCount: 1, rows: [{ id: COMPETITOR_1, domain: "acme.example.com" }] }, // loadCompetitorOr404
      { rowCount: 0, rows: [] }, // no latest snapshot
      { rowCount: 0, rows: [] }, // no recent changes
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/${COMPETITOR_1}/report`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.positioningSummary).toMatch(/No crawl has been run yet/);
    expect(res.body.topKeywords).toEqual([]);
  });

  it("builds a templated positioning summary from real keyword + change counts", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] },
      { rowCount: 1, rows: [{ id: COMPETITOR_1, domain: "acme.example.com" }] },
      {
        rowCount: 1,
        rows: [
          {
            id: "snap-1",
            extracted_keywords: [
              { keyword: "growth", frequency: 5 },
              { keyword: "pipeline", frequency: 4 },
              { keyword: "pricing", frequency: 3 },
            ],
          },
        ],
      },
      { rowCount: 2, rows: [{ id: "chg-1" }, { id: "chg-2" }] },
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/${COMPETITOR_1}/report`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.positioningSummary).toMatch(/growth, pipeline, pricing/);
    expect(res.body.positioningSummary).toMatch(/2 change\(s\) detected in the last 30 days/);
  });

  it("extracts real pricing signals from the latest snapshot's crawled pages", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] },
      { rowCount: 1, rows: [{ id: COMPETITOR_1, domain: "acme.example.com" }] },
      {
        rowCount: 1,
        rows: [
          {
            id: "snap-1",
            extracted_keywords: [],
            pages: [
              {
                url: "https://acme.example.com/pricing",
                pageType: "pricing",
                extractedText: "Our Pro plan starts at $49/month per user. We ship fast.",
                contentHash: "h1",
              },
            ],
          },
        ],
      },
      { rowCount: 0, rows: [] },
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/${COMPETITOR_1}/report`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.pricingSignals).toHaveLength(1);
    expect(res.body.pricingSignals[0].sentence).toContain("$49/month");
    expect(res.body.positioningSummary).toMatch(/1 pricing\/plan sentence\(s\) found/);
  });
});

// ---------------------------------------------------------------------------
// Business intelligence: auto-discovery + keyword opportunities (Phase 4b)
// ---------------------------------------------------------------------------

describe("POST /competitors/discover", () => {
  it("reports an honest not-configured result when no growth analysis exists yet", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] }, // assertProjectInTenant
      { rowCount: 0, rows: [] }, // no growth_analyses row
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/discover`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.candidates).toEqual([]);
    expect(res.body.message).toMatch(/no growth analysis has been run/i);
  });

  it("starts a background discovery run (202 + runId) rather than blocking the request on the full pipeline", async () => {
    delete process.env.SERPAPI_API_KEY;
    delete process.env.TAVILY_API_KEY;
    delete process.env.SEARXNG_BASE_URL;
    delete process.env.EXA_API_KEY;
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] }, // assertProjectInTenant
      {
        rowCount: 1,
        rows: [
          {
            domain: "acme.example.com",
            products_services: ["invoicing software"],
            extracted_keywords: [],
            value_propositions: [],
            target_audience_signals: [],
            recommended_icp: {},
          },
        ],
      }, // latest growth_analyses
      { rowCount: 0, rows: [] }, // no in-flight run
      { rowCount: 0, rows: [] }, // existing competitor domains
      { rowCount: 0, rows: [] }, // past discovery runs (exclude-domain history)
      { rowCount: 0, rows: [] }, // project_profiles
      { rowCount: 0, rows: [] }, // icp_profiles
      { rowCount: 1, rows: [{ id: "run-1" }] }, // INSERT competitor_discovery_runs
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/discover`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ runId: "run-1", status: "pending", alreadyRunning: false, preset: "balanced" });
    const insertCall = queryMock.mock.calls.find((call) => String(call[0]).includes("INSERT INTO competitor_discovery_runs"));
    expect(insertCall).toBeDefined();
  });

  it("Competitor Intelligence presets: accepts an explicit preset and persists it on the run row, defaulting to 'balanced' when omitted", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] },
      {
        rowCount: 1,
        rows: [
          {
            domain: "acme.example.com",
            products_services: ["invoicing software"],
            extracted_keywords: [],
            value_propositions: [],
            target_audience_signals: [],
            recommended_icp: {},
          },
        ],
      },
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] }, // existing competitor domains
      { rowCount: 0, rows: [] }, // past discovery runs (exclude-domain history)
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 1, rows: [{ id: "run-2" }] },
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/discover`)
      .set("X-Dev-User-Id", USER_1)
      .send({ preset: "deep" });

    expect(res.status).toBe(202);
    expect(res.body.preset).toBe("deep");
    const insertCall = queryMock.mock.calls.find((call) => String(call[0]).includes("INSERT INTO competitor_discovery_runs"));
    expect(insertCall![1]).toContain("deep");
  });

  it("returns the SAME run (200, alreadyRunning: true) instead of starting a duplicate when one is already pending/running", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] }, // assertProjectInTenant
      { rowCount: 1, rows: [{ domain: "acme.example.com", products_services: [], extracted_keywords: [], value_propositions: [], target_audience_signals: [], recommended_icp: {} }] }, // latest growth_analyses
      {
        rowCount: 1,
        rows: [{ id: "run-existing", status: "running", created_at: new Date().toISOString(), last_heartbeat_at: new Date().toISOString() }],
      }, // in-flight run already exists, with a FRESH heartbeat — not stale
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/discover`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ runId: "run-existing", status: "running", alreadyRunning: true });
    // Never re-queries existing domains/profile/icp or inserts a new run once an in-flight one is found.
    const insertCall = queryMock.mock.calls.find((call) => String(call[0]).includes("INSERT INTO competitor_discovery_runs"));
    expect(insertCall).toBeUndefined();
  });

  it("treats a 'running' run with a stale (or missing) heartbeat as dead — marks it failed and starts a genuinely new run instead of handing back the same stuck run forever", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] }, // assertProjectInTenant
      {
        rowCount: 1,
        rows: [{ domain: "acme.example.com", products_services: ["invoicing software"], extracted_keywords: [], value_propositions: [], target_audience_signals: [], recommended_icp: {} }],
      }, // latest growth_analyses
      {
        rowCount: 1,
        rows: [
          {
            id: "run-zombie",
            status: "running",
            preset: "balanced",
            created_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
            last_heartbeat_at: null, // never got a single heartbeat — the exact zombie case migration 763 fixes
          },
        ],
      }, // in-flight run found, but stale
      { rowCount: 1, rows: [] }, // UPDATE ... SET status = 'failed' (reaping the zombie)
      { rowCount: 0, rows: [] }, // existing competitor domains
      { rowCount: 0, rows: [] }, // past discovery runs
      { rowCount: 0, rows: [] }, // project_profiles
      { rowCount: 0, rows: [] }, // icp_profiles
      { rowCount: 1, rows: [{ id: "run-fresh" }] }, // INSERT competitor_discovery_runs — a genuinely NEW run
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/discover`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ runId: "run-fresh", status: "pending", alreadyRunning: false, preset: "balanced" });
    const reapCall = queryMock.mock.calls.find(
      (call) => String(call[0]).includes("UPDATE competitor_discovery_runs SET status = 'failed'") && String(call[0]).includes("IN ('pending', 'running')"),
    );
    expect(reapCall).toBeDefined();
    expect(reapCall![1][0]).toBe("run-zombie");
  });

  it("treats a 'pending' run that's been sitting for over a minute (never even started) as dead too", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] },
      {
        rowCount: 1,
        rows: [{ domain: "acme.example.com", products_services: ["invoicing software"], extracted_keywords: [], value_propositions: [], target_audience_signals: [], recommended_icp: {} }],
      },
      {
        rowCount: 1,
        rows: [{ id: "run-orphaned", status: "pending", preset: "balanced", created_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(), last_heartbeat_at: null }],
      },
      { rowCount: 1, rows: [] }, // reap
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 1, rows: [{ id: "run-fresh-2" }] },
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/discover`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(202);
    expect(res.body.runId).toBe("run-fresh-2");
  });

  it("404s (cross-tenant isolation) when the project doesn't belong to this tenant", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 0, rows: [] }, // assertProjectInTenant: no row for this tenant_id+project_id combo
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/discover`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(404);
  });

  it("degrades to whatever real business-context signal IS available (no project_profiles/icp_profiles rows yet) rather than crashing", async () => {
    const app = buildApp();
    delete process.env.SERPAPI_API_KEY;
    delete process.env.TAVILY_API_KEY;
    delete process.env.SEARXNG_BASE_URL;
    delete process.env.EXA_API_KEY;
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] }, // assertProjectInTenant
      {
        rowCount: 1,
        rows: [
          {
            domain: "synthetic-biz.example",
            products_services: ["widget fabrication"],
            extracted_keywords: [],
            value_propositions: [],
            target_audience_signals: [],
            recommended_icp: {},
          },
        ],
      }, // latest growth_analyses
      { rowCount: 0, rows: [] }, // no in-flight run
      { rowCount: 0, rows: [] }, // existing competitor domains
      { rowCount: 0, rows: [] }, // past discovery runs (exclude-domain history)
      { rowCount: 0, rows: [] }, // project_profiles — none saved yet
      { rowCount: 0, rows: [] }, // icp_profiles — none saved yet
      { rowCount: 1, rows: [{ id: "run-2" }] }, // INSERT competitor_discovery_runs
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/discover`)
      .set("X-Dev-User-Id", USER_1);

    // Still an honest, non-crashing response (no provider configured here,
    // but the important thing is the handler itself never throws on the
    // missing profile/icp rows while assembling the business profile) — it
    // now returns 202 immediately rather than the inline result.
    expect(res.status).toBe(202);
    expect(res.body.runId).toBe("run-2");
  });

  it("GET /discover/runs/:runId returns the real persisted status/result, 404s for an unknown run", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] }, // assertProjectInTenant
      {
        rowCount: 1,
        rows: [
          {
            id: "run-3",
            status: "completed",
            result: { configured: false, message: "no provider", queriesRun: [], verifiedRelevant: [], unverified: [], rejected: [], candidates: [] },
            error_message: null,
            created_at: "2026-01-01T00:00:00.000Z",
            started_at: "2026-01-01T00:00:01.000Z",
            completed_at: "2026-01-01T00:00:02.000Z",
          },
        ],
      },
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/discover/runs/run-3`.replace("run-3", "33333333-3333-3333-3333-333333333334"))
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("completed");
    expect(res.body.result.configured).toBe(false);
  });

  it("GET /discover/runs/:runId 404s when the run doesn't belong to this project", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), { rowCount: 1, rows: [] }, { rowCount: 0, rows: [] }]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/discover/runs/33333333-3333-3333-3333-333333333334`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(404);
  });

  // The full business-aware query generation + relevance scoring + crawl
  // verification pipeline (real queries built from a real business
  // profile, pre-crawl content rejection, crawl-verified scoring, grouped
  // verified/unverified/rejected buckets) is thoroughly covered at the
  // unit level in test/competitorDiscoveryProvider.test.ts and
  // test/competitorRelevanceScoring.test.ts, where the search-provider
  // manager and crawl client are injected directly. It is NOT re-tested
  // here at the route level because ../src/config/env.ts's `env` object is
  // computed once at module import time from process.env — a route-level
  // supertest can't flip TAVILY_API_KEY/CRAWL4AI_BASE_URL mid-suite the
  // way the `manager`/`fetchPage` injection points can in those unit
  // tests, and a plain env.ts module-level cache reset is out of scope for
  // this round's fix (unrelated to the root-cause query/relevance bug).
});

describe("runCompetitorDiscoveryInBackground", () => {
  const PROFILE = {
    domain: "acme.example.com",
    companyName: null,
    industry: null,
    productsServices: [],
    valuePropositions: [],
    targetAudienceSignals: [],
    geographies: [],
    segments: [],
  };

  it("marks the run running then completed, persisting the real discovery result", async () => {
    delete process.env.SERPAPI_API_KEY;
    delete process.env.TAVILY_API_KEY;
    delete process.env.SEARXNG_BASE_URL;
    delete process.env.EXA_API_KEY;
    const queries: string[] = [];
    withTenantContextMock.mockImplementation(async (_tenantId: string, fn: (client: { query: ReturnType<typeof vi.fn> }) => unknown) => {
      const query = vi.fn((sql: string) => {
        queries.push(sql);
        return Promise.resolve(undefined);
      });
      return fn({ query });
    });

    await runCompetitorDiscoveryInBackground(TENANT_A, PROJECT_1, "run-4", PROFILE, []);

    expect(queries.some((q) => q.includes("SET status = 'running'"))).toBe(true);
    expect(queries.some((q) => q.includes("SET status = 'completed'"))).toBe(true);
  });

  it("marks the run failed when the pipeline throws, never leaving it stuck on running", async () => {
    const queries: string[] = [];
    let callCount = 0;
    withTenantContextMock.mockImplementation(async (_tenantId: string, fn: (client: { query: ReturnType<typeof vi.fn> }) => unknown) => {
      callCount += 1;
      if (callCount === 1) {
        // First call (marking "running") throws, simulating the pipeline itself failing immediately after.
        throw new Error("boom");
      }
      const query = vi.fn((sql: string) => {
        queries.push(sql);
        return Promise.resolve(undefined);
      });
      return fn({ query });
    });

    await runCompetitorDiscoveryInBackground(TENANT_A, PROJECT_1, "run-5", PROFILE, []);

    expect(queries.some((q) => q.includes("SET status = 'failed'"))).toBe(true);
  });
});

describe("GET /competitors/search-provider-status", () => {
  it("returns every competitor-discovery search provider's real current status, never requiring a project to exist", async () => {
    delete process.env.SERPAPI_API_KEY;
    delete process.env.TAVILY_API_KEY;
    delete process.env.SEARXNG_BASE_URL;
    delete process.env.EXA_API_KEY;
    const app = buildApp();
    queueResponses([...mockMembership()]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/search-provider-status`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.providers).toEqual(
      expect.arrayContaining([
        { provider: "tavily", status: "not_configured" },
        { provider: "searxng", status: "not_configured" },
        { provider: "exa", status: "not_configured" },
        { provider: "serpapi", status: "not_configured" },
      ]),
    );
  });
});

describe("GET /competitors/keyword-opportunities", () => {
  it("returns real competitor keywords absent from the project's own extracted keywords, with status/tracking overlays", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] }, // assertProjectInTenant
      {
        rowCount: 1,
        rows: [{ extracted_keywords: [{ keyword: "invoicing", frequency: 10 }] }],
      }, // latest growth_analyses
      {
        rowCount: 1,
        rows: [
          {
            competitor_name: "Acme",
            extracted_keywords: [
              { keyword: "invoicing", frequency: 8 },
              { keyword: "payroll", frequency: 6 },
            ],
            keyword_sources: { payroll: ["https://acme.example.com/pricing"] },
          },
        ],
      }, // competitor keyword sets (is_active = true only)
      undefined, // SAVEPOINT (growth_opportunities status runOptional)
      { rowCount: 0, rows: [] }, // no growth_opportunities rows yet
      undefined, // RELEASE SAVEPOINT
      undefined, // SAVEPOINT (keyword_rankings runOptional)
      { rowCount: 0, rows: [] }, // not already tracked
      undefined, // RELEASE SAVEPOINT
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/keyword-opportunities`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.hasOwnSiteData).toBe(true);
    expect(res.body.hasCompetitorData).toBe(true);
    expect(res.body.opportunities).toEqual([
      expect.objectContaining({
        keyword: "payroll",
        competitorCount: 1,
        combinedFrequency: 6,
        sourcePages: ["https://acme.example.com/pricing"],
        status: "pending",
        alreadyTrackedAsKeyword: false,
      }),
    ]);
  });

  it("honestly reports no own-site data when no growth analysis has been run", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] },
      { rowCount: 0, rows: [] }, // no growth_analyses row
      { rowCount: 0, rows: [] }, // no tracked competitors
      undefined, // SAVEPOINT
      { rowCount: 0, rows: [] },
      undefined, // RELEASE SAVEPOINT
      undefined, // SAVEPOINT
      { rowCount: 0, rows: [] },
      undefined, // RELEASE SAVEPOINT
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/keyword-opportunities`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.hasOwnSiteData).toBe(false);
    expect(res.body.hasCompetitorData).toBe(false);
    expect(res.body.opportunities).toEqual([]);
  });

  it("only queries ACTIVE (tracked) competitors — an untracked competitor's old snapshot must never contribute", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] },
      { rowCount: 1, rows: [{ extracted_keywords: [] }] },
      { rowCount: 0, rows: [] }, // is_active = true filter excludes the untracked competitor entirely
      undefined,
      { rowCount: 0, rows: [] },
      undefined,
      undefined,
      { rowCount: 0, rows: [] },
      undefined,
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/keyword-opportunities`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.hasCompetitorData).toBe(false);
    // Assert the DB query itself filters on is_active, not just that the
    // (mocked) result happened to be empty.
    const competitorQueryCall = queryMock.mock.calls.find(
      ([sql]: [string]) => typeof sql === "string" && sql.includes("FROM competitors c"),
    );
    expect(competitorQueryCall?.[0]).toContain("c.is_active = true");
  });

  it("excludes dismissed keyword opportunities from the list", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] },
      { rowCount: 1, rows: [{ extracted_keywords: [] }] },
      {
        rowCount: 1,
        rows: [{ competitor_name: "Acme", extracted_keywords: [{ keyword: "payroll", frequency: 6 }], keyword_sources: null }],
      },
      undefined,
      { rowCount: 1, rows: [{ dedupe_key: "keyword_gap:keyword:payroll", status: "dismissed" }] },
      undefined,
      undefined,
      { rowCount: 0, rows: [] },
      undefined,
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/keyword-opportunities`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.opportunities).toEqual([]);
  });
});

describe("PATCH /competitors/keyword-opportunities/:keyword", () => {
  function queueLiveOpportunityLookup() {
    return [
      { rowCount: 1, rows: [] }, // assertProjectInTenant
      { rowCount: 1, rows: [{ extracted_keywords: [] }] }, // own keywords
      {
        rowCount: 1,
        rows: [{ competitor_name: "Acme", extracted_keywords: [{ keyword: "payroll", frequency: 6 }], keyword_sources: null }],
      }, // tracked competitor keyword sets
    ];
  }

  it("upserts a growth_opportunities row and returns 'accepted' when tracking a real live keyword opportunity", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      ...queueLiveOpportunityLookup(),
      { rowCount: 1, rows: [{ id: "go-1", dedupe_key: "keyword_gap:keyword:payroll", status: "accepted" }] },
    ]);

    const res = await request(app)
      .patch(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/keyword-opportunities/payroll`)
      .set("X-Dev-User-Id", USER_1)
      .send({ status: "accepted" });

    expect(res.status).toBe(200);
    expect(res.body.opportunity.status).toBe("accepted");
    expect(res.body.growthOpportunity.dedupe_key).toBe("keyword_gap:keyword:payroll");

    const upsertCall = queryMock.mock.calls.find(
      ([sql]: [string]) => typeof sql === "string" && sql.includes("ON CONFLICT (project_id, dedupe_key)"),
    );
    expect(upsertCall?.[0]).toContain("ON CONFLICT (project_id, dedupe_key)");
    expect(upsertCall?.[1]).toContain("keyword_gap:keyword:payroll");
  });

  it("404s when the keyword is not a current live keyword opportunity (never an arbitrary string)", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), ...queueLiveOpportunityLookup()]);

    const res = await request(app)
      .patch(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/keyword-opportunities/not-a-real-keyword`)
      .set("X-Dev-User-Id", USER_1)
      .send({ status: "dismissed" });

    expect(res.status).toBe(404);
  });

  it("rejects an invalid status value", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), { rowCount: 1, rows: [] }]);

    const res = await request(app)
      .patch(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/competitors/keyword-opportunities/payroll`)
      .set("X-Dev-User-Id", USER_1)
      .send({ status: "bogus" });

    expect(res.status).toBe(400);
  });
});
