import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const safeFetchMock = vi.fn();

vi.mock("../src/lib/ssrfGuard.js", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/ssrfGuard.js")>("../src/lib/ssrfGuard.js");
  return { ...actual, safeFetch: safeFetchMock };
});

const computeInstallationStatusMock = vi.fn();
vi.mock("../src/lib/siteInstallationStatus.js", () => ({
  computeInstallationStatus: computeInstallationStatusMock,
}));

const poolQueryMock = vi.fn();
const releaseMock = vi.fn();
const connectMock = vi.fn(async () => ({ query: poolQueryMock, release: releaseMock }));
vi.mock("../src/db/pool.js", () => ({ pool: { connect: connectMock } }));

const { computeTestConnectionResult } = await import("../src/lib/testWebsiteConnection.js");
const { SsrfBlockedError } = await import("../src/lib/ssrfGuard.js");
const { siteAnalyticsRouter } = await import("../src/routes/siteAnalytics.js");
const { errorHandler } = await import("../src/middleware/errorHandler.js");

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";
const OPTS = { requestOrigin: "https://growth.devlauch.com" };

function fakeHtmlResponse(status: number, body: string, url = "https://devlauch.com/") {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: "",
    url,
    headers: { get: () => null },
    text: async () => body,
    json: async () => ({}),
  };
}

function fakeJsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: "",
    url: "",
    headers: { get: () => "application/json" },
    text: async () => JSON.stringify(body),
    json: async () => body,
  };
}

function queryMockFor(opts: { publicApiKey?: string | null; websiteUrl?: string | null }) {
  // `"key" in opts` (not `??`) deliberately: an explicit `null` override must
  // win over the default, and `??` treats null and "absent" identically.
  const publicApiKey = "publicApiKey" in opts ? opts.publicApiKey : "pk_test123";
  const websiteUrl = "websiteUrl" in opts ? opts.websiteUrl : "https://devlauch.com";
  const fn = vi.fn();
  fn.mockResolvedValueOnce({ rows: [{ public_api_key: publicApiKey }] });
  fn.mockResolvedValueOnce({ rows: [{ website_url: websiteUrl }] });
  fn.mockResolvedValue(undefined); // UPDATE project_profiles (trackingVerified persistence), if reached
  return fn;
}

const SCRIPT_HTML = (key = "pk_test123") =>
  `<html><body><script src="https://growth.devlauch.com/embed/analytics.js" defer data-project-key="${key}"></script></body></html>`;

beforeEach(() => {
  safeFetchMock.mockReset();
  computeInstallationStatusMock.mockReset();
  computeInstallationStatusMock.mockResolvedValue({
    thresholdHours: 24,
    verified: false,
    lastEventAt: null,
    lastEventDomain: null,
    domainMismatch: false,
    totalSessionsEver: 0,
  });
});

describe("computeTestConnectionResult", () => {
  it("website reachable and script installed: all of A/B/C pass", async () => {
    safeFetchMock
      .mockResolvedValueOnce(fakeHtmlResponse(200, SCRIPT_HTML())) // A: website fetch
      .mockResolvedValueOnce(fakeHtmlResponse(200, "// analytics.js", "https://growth.devlauch.com/embed/analytics.js")) // C: script endpoint
      .mockResolvedValueOnce(fakeJsonResponse(201, { tracked: true, diagnostic: true })); // trackingVerified diagnostic ping

    const result = await computeTestConnectionResult(
      { query: queryMockFor({}) } as never,
      TENANT_A,
      PROJECT_1,
      OPTS,
    );

    expect(result.checks.websiteReachable.status).toBe("passed");
    expect(result.checks.websiteReachable.httpStatus).toBe(200);
    expect(result.checks.scriptInstalled.status).toBe("passed");
    expect(result.checks.scriptAccessible.status).toBe("passed");
    expect(result.checks.projectKeyConfigured.status).toBe("passed");
  });

  it("success end-to-end: simple summary reports 'tracking_setup_verified' with no fix needed, even with ZERO real visitors", async () => {
    safeFetchMock
      .mockResolvedValueOnce(fakeHtmlResponse(200, SCRIPT_HTML()))
      .mockResolvedValueOnce(fakeHtmlResponse(200, "// real analytics.js"))
      .mockResolvedValueOnce(fakeJsonResponse(201, { tracked: true, diagnostic: true }));
    // Deliberately still zero real visitor sessions — completion must not depend on this.
    computeInstallationStatusMock.mockResolvedValue({
      thresholdHours: 24,
      verified: false,
      lastEventAt: null,
      lastEventDomain: null,
      domainMismatch: false,
      totalSessionsEver: 0,
    });

    const result = await computeTestConnectionResult({ query: queryMockFor({}) } as never, TENANT_A, PROJECT_1, OPTS);

    expect(result.checks.trackingVerified.status).toBe("passed");
    expect(result.simple.status).toBe("tracking_setup_verified");
    expect(result.simple.title).toMatch(/tracking setup verified/i);
    expect(result.simple.fix).toBeNull();
    // Real visitor status stays honestly separate and still "waiting".
    expect(result.checks.visitorEventReceived.status).toBe("waiting");
  });

  it("persists project_profiles.tracking_verified_at exactly once, only after the real diagnostic event is accepted", async () => {
    safeFetchMock
      .mockResolvedValueOnce(fakeHtmlResponse(200, SCRIPT_HTML()))
      .mockResolvedValueOnce(fakeHtmlResponse(200, "// real analytics.js"))
      .mockResolvedValueOnce(fakeJsonResponse(201, { tracked: true, diagnostic: true }));
    const queryMock = queryMockFor({});

    await computeTestConnectionResult({ query: queryMock } as never, TENANT_A, PROJECT_1, OPTS);

    const updateCall = queryMock.mock.calls.find(([sql]: [string]) => /UPDATE project_profiles/i.test(sql));
    expect(updateCall).toBeDefined();
    expect(updateCall![0]).toMatch(/tracking_verified_at IS NULL/i);
    expect(updateCall![1]).toEqual([TENANT_A, PROJECT_1]);
  });

  it("the diagnostic ping fires with the saved website's real origin and the project's real public key in the URL", async () => {
    safeFetchMock
      .mockResolvedValueOnce(fakeHtmlResponse(200, SCRIPT_HTML()))
      .mockResolvedValueOnce(fakeHtmlResponse(200, "// real analytics.js"))
      .mockResolvedValueOnce(fakeJsonResponse(201, { tracked: true, diagnostic: true }));

    await computeTestConnectionResult({ query: queryMockFor({}) } as never, TENANT_A, PROJECT_1, OPTS);

    const diagnosticCall = safeFetchMock.mock.calls[2];
    expect(diagnosticCall[0]).toBe("https://growth.devlauch.com/api/v1/public/projects/pk_test123/analytics/collect");
    expect(diagnosticCall[1].method).toBe("POST");
    expect(diagnosticCall[1].headers.origin).toBe("https://devlauch.com");
    const body = JSON.parse(diagnosticCall[1].body);
    expect(body.eventName).toBe("__devlaunch_connection_test__");
  });

  it("tracking disabled: trackingVerified fails honestly with the real reason, never fabricating success", async () => {
    safeFetchMock
      .mockResolvedValueOnce(fakeHtmlResponse(200, SCRIPT_HTML()))
      .mockResolvedValueOnce(fakeHtmlResponse(200, "// real analytics.js"))
      .mockResolvedValueOnce(fakeJsonResponse(201, { tracked: false }));

    const result = await computeTestConnectionResult({ query: queryMockFor({}) } as never, TENANT_A, PROJECT_1, OPTS);

    expect(result.checks.trackingVerified.status).toBe("failed");
    expect(result.checks.trackingVerified.message).toMatch(/turned off/i);
    expect(result.simple.status).toBe("website_connected");
  });

  it("event ingestion failure (5xx from the collect endpoint): trackingVerified fails, Stage 3 must not complete", async () => {
    safeFetchMock
      .mockResolvedValueOnce(fakeHtmlResponse(200, SCRIPT_HTML()))
      .mockResolvedValueOnce(fakeHtmlResponse(200, "// real analytics.js"))
      .mockResolvedValueOnce(fakeHtmlResponse(500, "error"));

    const result = await computeTestConnectionResult({ query: queryMockFor({}) } as never, TENANT_A, PROJECT_1, OPTS);

    expect(result.checks.trackingVerified.status).toBe("failed");
    expect(result.checks.trackingVerified.message).toMatch(/500/);
    expect(result.simple.status).toBe("website_connected");
  });

  it("unauthorized origin (403 from the collect endpoint): trackingVerified fails with the real status", async () => {
    safeFetchMock
      .mockResolvedValueOnce(fakeHtmlResponse(200, SCRIPT_HTML()))
      .mockResolvedValueOnce(fakeHtmlResponse(200, "// real analytics.js"))
      .mockResolvedValueOnce(fakeHtmlResponse(403, "forbidden"));

    const result = await computeTestConnectionResult({ query: queryMockFor({}) } as never, TENANT_A, PROJECT_1, OPTS);

    expect(result.checks.trackingVerified.status).toBe("failed");
    expect(result.checks.trackingVerified.message).toMatch(/403/);
  });

  it("network failure delivering the diagnostic event: trackingVerified fails without throwing", async () => {
    safeFetchMock
      .mockResolvedValueOnce(fakeHtmlResponse(200, SCRIPT_HTML()))
      .mockResolvedValueOnce(fakeHtmlResponse(200, "// real analytics.js"))
      .mockRejectedValueOnce(new Error("socket hang up"));

    const result = await computeTestConnectionResult({ query: queryMockFor({}) } as never, TENANT_A, PROJECT_1, OPTS);

    expect(result.checks.trackingVerified.status).toBe("failed");
    expect(result.checks.trackingVerified.message).toMatch(/could not be delivered/i);
  });

  it("invalid project key: trackingVerified is never attempted (no diagnostic fetch) when D fails", async () => {
    safeFetchMock
      .mockResolvedValueOnce(fakeHtmlResponse(200, "<html></html>"))
      .mockResolvedValueOnce(fakeHtmlResponse(200, "// js"));

    const result = await computeTestConnectionResult(
      { query: queryMockFor({ publicApiKey: null }) } as never,
      TENANT_A,
      PROJECT_1,
      OPTS,
    );

    expect(result.checks.projectKeyConfigured.status).toBe("failed");
    expect(result.checks.trackingVerified.status).toBe("failed");
    expect(safeFetchMock).toHaveBeenCalledTimes(2); // only A + C, never the diagnostic ping
  });

  it("simple summary: missing script gives one clear explanation + one actionable fix, never a fabricated success", async () => {
    safeFetchMock
      .mockResolvedValueOnce(fakeHtmlResponse(200, "<html><body>nothing installed here</body></html>"))
      .mockResolvedValueOnce(fakeHtmlResponse(200, "// real analytics.js"));

    const result = await computeTestConnectionResult({ query: queryMockFor({}) } as never, TENANT_A, PROJECT_1, OPTS);

    expect(result.simple.status).toBe("website_connected");
    expect(result.simple.fix).toMatch(/install snippet/i);
  });

  it("simple summary: a project with no tracking key is reported as a distinct, honest failure — never gated on the unrelated lead-capture widget flag", async () => {
    safeFetchMock
      .mockResolvedValueOnce(fakeHtmlResponse(200, SCRIPT_HTML()))
      .mockResolvedValueOnce(fakeHtmlResponse(200, "// real analytics.js"));

    const result = await computeTestConnectionResult(
      { query: queryMockFor({ publicApiKey: null }) } as never,
      TENANT_A,
      PROJECT_1,
      OPTS,
    );

    expect(result.simple.status).toBe("website_connected");
    expect(result.simple.title).toMatch(/missing a tracking key/i);
  });

  it("website reachable but script missing: A passes, B fails", async () => {
    safeFetchMock
      .mockResolvedValueOnce(fakeHtmlResponse(200, "<html><body>No tracking here</body></html>"))
      .mockResolvedValueOnce(fakeHtmlResponse(200, "// analytics.js"));

    const result = await computeTestConnectionResult({ query: queryMockFor({}) } as never, TENANT_A, PROJECT_1, OPTS);

    expect(result.checks.websiteReachable.status).toBe("passed");
    expect(result.checks.scriptInstalled.status).toBe("failed");
    expect(result.checks.scriptInstalled.message).toMatch(/no devlaunch tracking script/i);
  });

  it("script URL unavailable: C fails even when A/B pass", async () => {
    safeFetchMock
      .mockResolvedValueOnce(fakeHtmlResponse(200, SCRIPT_HTML()))
      .mockResolvedValueOnce(fakeHtmlResponse(500, "error"));

    const result = await computeTestConnectionResult({ query: queryMockFor({}) } as never, TENANT_A, PROJECT_1, OPTS);

    expect(result.checks.scriptAccessible.status).toBe("failed");
    expect(result.checks.scriptAccessible.httpStatus).toBe(500);
  });

  it("script URL returns 200 but the body is an HTML fallback page (e.g. an SPA catch-all), not the real script: C must still fail", async () => {
    safeFetchMock
      .mockResolvedValueOnce(fakeHtmlResponse(200, SCRIPT_HTML()))
      .mockResolvedValueOnce(fakeHtmlResponse(200, "<!doctype html><html><head><title>Dashboard</title></head></html>"));

    const result = await computeTestConnectionResult({ query: queryMockFor({}) } as never, TENANT_A, PROJECT_1, OPTS);

    expect(result.checks.scriptAccessible.status).toBe("failed");
    expect(result.checks.scriptAccessible.httpStatus).toBe(200);
    expect(result.checks.scriptAccessible.message).toMatch(/webpage instead of the tracking script/i);
  });

  it("invalid/missing project key: D fails, never exposes the key value", async () => {
    safeFetchMock
      .mockResolvedValueOnce(fakeHtmlResponse(200, "<html></html>"))
      .mockResolvedValueOnce(fakeHtmlResponse(200, "// js"));

    const result = await computeTestConnectionResult(
      { query: queryMockFor({ publicApiKey: null }) } as never,
      TENANT_A,
      PROJECT_1,
      OPTS,
    );

    expect(result.checks.projectKeyConfigured.status).toBe("failed");
    expect(JSON.stringify(result)).not.toMatch(/pk_/);
  });

  it("D is independent of the lead-capture widget's own enabled flag — analytics is never gated on it", async () => {
    safeFetchMock
      .mockResolvedValueOnce(fakeHtmlResponse(200, "<html></html>"))
      .mockResolvedValueOnce(fakeHtmlResponse(200, "// js"));

    const result = await computeTestConnectionResult({ query: queryMockFor({}) } as never, TENANT_A, PROJECT_1, OPTS);

    expect(result.checks.projectKeyConfigured.status).toBe("passed");
  });

  it("no visitor events yet: E shows waiting, never a fabricated timestamp — and never blocks trackingVerified from passing", async () => {
    safeFetchMock
      .mockResolvedValueOnce(fakeHtmlResponse(200, SCRIPT_HTML()))
      .mockResolvedValueOnce(fakeHtmlResponse(200, "// js"))
      .mockResolvedValueOnce(fakeJsonResponse(201, { tracked: true, diagnostic: true }));
    computeInstallationStatusMock.mockResolvedValue({
      thresholdHours: 24,
      verified: false,
      lastEventAt: null,
      lastEventDomain: null,
      domainMismatch: false,
      totalSessionsEver: 0,
    });

    const result = await computeTestConnectionResult({ query: queryMockFor({}) } as never, TENANT_A, PROJECT_1, OPTS);

    expect(result.checks.visitorEventReceived.status).toBe("waiting");
    expect(result.checks.visitorEventReceived.lastEventAt).toBeNull();
    expect(result.checks.visitorEventReceived.message).toMatch(/waiting for first visitor/i);
    expect(result.checks.trackingVerified.status).toBe("passed");
  });

  it("real visitor event received: E passes with the real timestamp from computeInstallationStatus", async () => {
    safeFetchMock
      .mockResolvedValueOnce(fakeHtmlResponse(200, SCRIPT_HTML()))
      .mockResolvedValueOnce(fakeHtmlResponse(200, "// js"))
      .mockResolvedValueOnce(fakeJsonResponse(201, { tracked: true, diagnostic: true }));
    const realTimestamp = "2026-11-28T10:00:00.000Z";
    computeInstallationStatusMock.mockResolvedValue({
      thresholdHours: 24,
      verified: true,
      lastEventAt: realTimestamp,
      lastEventDomain: "devlauch.com",
      domainMismatch: false,
      totalSessionsEver: 5,
    });

    const result = await computeTestConnectionResult({ query: queryMockFor({}) } as never, TENANT_A, PROJECT_1, OPTS);

    expect(result.checks.visitorEventReceived.status).toBe("passed");
    expect(result.checks.visitorEventReceived.lastEventAt).toBe(realTimestamp);
  });

  it("a dashboard-side GET (installation-status/analytics fetch) never counts as a visitor event — E depends only on computeInstallationStatus's real site_sessions aggregate", async () => {
    safeFetchMock
      .mockResolvedValueOnce(fakeHtmlResponse(200, "<html></html>"))
      .mockResolvedValueOnce(fakeHtmlResponse(200, "// js"));
    computeInstallationStatusMock.mockResolvedValue({
      thresholdHours: 24,
      verified: false,
      lastEventAt: null,
      lastEventDomain: null,
      domainMismatch: false,
      totalSessionsEver: 0,
    });

    await computeTestConnectionResult({ query: queryMockFor({}) } as never, TENANT_A, PROJECT_1, OPTS);

    expect(computeInstallationStatusMock).toHaveBeenCalled();
  });

  it("SSRF-blocked website URL: A fails safely, never throws out of the function", async () => {
    safeFetchMock.mockRejectedValueOnce(new SsrfBlockedError("blocked: private address"));

    const result = await computeTestConnectionResult(
      { query: queryMockFor({ websiteUrl: "http://169.254.169.254/" }) } as never,
      TENANT_A,
      PROJECT_1,
      OPTS,
    );

    expect(result.checks.websiteReachable.status).toBe("failed");
    expect(result.checks.websiteReachable.message).toMatch(/blocked|internal/i);
    expect(result.checks.scriptInstalled.status).toBe("failed");
  });

  it("no website URL configured: A and B fail honestly, no outbound fetch attempted for the website, trackingVerified never attempted", async () => {
    const result = await computeTestConnectionResult(
      { query: queryMockFor({ websiteUrl: null }) } as never,
      TENANT_A,
      PROJECT_1,
      OPTS,
    );

    expect(result.checks.websiteReachable.status).toBe("failed");
    expect(result.checks.scriptInstalled.status).toBe("failed");
    expect(result.checks.trackingVerified.status).toBe("failed");
    // Only check C (script endpoint) should have called safeFetch, not the website or the diagnostic ping.
    expect(safeFetchMock).toHaveBeenCalledTimes(1);
  });
});

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/tenants/:tenantId/projects/:projectId/site-analytics", siteAnalyticsRouter);
  app.use(errorHandler);
  return app;
}

function mockMembership(role = "analyst") {
  return [undefined, undefined, { rowCount: 1, rows: [{ id: "m1", role, status: "active" }] }];
}

function queuePoolResponses(responses: unknown[]) {
  for (const r of responses) poolQueryMock.mockResolvedValueOnce(r);
}

const TENANT_B = "22222222-2222-2222-2222-222222222222";

describe("POST /site-analytics/test-connection (route + tenant isolation)", () => {
  beforeEach(() => {
    poolQueryMock.mockReset();
    releaseMock.mockReset();
    connectMock.mockClear();
    safeFetchMock.mockReset();
    computeInstallationStatusMock.mockReset();
    computeInstallationStatusMock.mockResolvedValue({
      thresholdHours: 24,
      verified: false,
      lastEventAt: null,
      lastEventDomain: null,
      domainMismatch: false,
      totalSessionsEver: 0,
    });
  });

  it("404s when the project doesn't belong to the authenticated tenant (same cross-tenant guard every other route on this router already uses)", async () => {
    const app = buildApp();
    queuePoolResponses([...mockMembership(), { rowCount: 0, rows: [] }]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_B}/projects/${PROJECT_1}/site-analytics/test-connection`)
      .set("X-Dev-User-Id", "user-1");

    expect(res.status).toBe(404);
    expect(safeFetchMock).not.toHaveBeenCalled();
  });

  it("200s with a real diagnostics payload for a legitimate tenant/project", async () => {
    const app = buildApp();
    queuePoolResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // loadProjectOr404
      { rows: [{ public_api_key: "pk_abc" }] }, // project row
      { rows: [{ website_url: "https://devlauch.com" }] }, // profile row
    ]);
    safeFetchMock
      .mockResolvedValueOnce(fakeHtmlResponse(200, "<html></html>"))
      .mockResolvedValueOnce(fakeHtmlResponse(200, "// js"));

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/site-analytics/test-connection`)
      .set("X-Dev-User-Id", "user-1");

    expect(res.status).toBe(200);
    expect(res.body.testConnection.checks.websiteReachable.status).toBe("passed");
    expect(res.body.testConnection.checks.visitorEventReceived.status).toBe("waiting");
  });
});
