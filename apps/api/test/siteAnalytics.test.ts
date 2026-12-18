import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const queryMock = vi.fn();
const releaseMock = vi.fn();
const connectMock = vi.fn(async () => ({ query: queryMock, release: releaseMock }));

vi.mock("../src/db/pool.js", () => ({
  pool: { connect: connectMock },
}));

const { siteAnalyticsRouter } = await import("../src/routes/siteAnalytics.js");
const { errorHandler } = await import("../src/middleware/errorHandler.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/tenants/:tenantId/projects/:projectId/site-analytics", siteAnalyticsRouter);
  app.use(errorHandler);
  return app;
}

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";
const USER_1 = "user-1";

beforeEach(() => {
  queryMock.mockReset();
  releaseMock.mockReset();
  connectMock.mockClear();
});

function mockMembership(role = "analyst") {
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

describe("GET /api/v1/tenants/:tenantId/projects/:projectId/site-analytics (route-level)", () => {
  it("composes real unique-visitor/session/pageview/bounce-rate/referrer/landing-page numbers, bot sessions excluded", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ count: 42 }] }, // uniqueVisitors
      { rowCount: 1, rows: [{ count: 60 }] }, // sessions
      { rowCount: 1, rows: [{ count: 3 }] }, // botSessions
      { rowCount: 1, rows: [{ count: 150 }] }, // pageviews
      { rowCount: 1, rows: [{ count: 30 }] }, // singlePageviewSessions
      {
        rowCount: 2,
        rows: [
          { referrer: "https://google.com/", count: 25 },
          { referrer: "https://twitter.com/", count: 10 },
        ],
      }, // topReferrers
      {
        rowCount: 1,
        rows: [{ landing_url: "https://customer-site.example/pricing", count: 20 }],
      }, // topLandingPages
      {
        rowCount: 2,
        rows: [
          { device_type: "desktop", count: 40 },
          { device_type: "mobile", count: 20 },
        ],
      }, // deviceTypeBreakdown
      {
        rowCount: 2,
        rows: [
          { browser: "chrome", count: 45 },
          { browser: "safari", count: 15 },
        ],
      }, // browserBreakdown
      {
        rowCount: 2,
        rows: [
          { os: "windows", count: 30 },
          { os: "macos", count: 30 },
        ],
      }, // osBreakdown
      { rowCount: 1, rows: [{ count: 8 }] }, // formSubmissions
      { rowCount: 1, rows: [{ count: 6 }] }, // leadsCaptured
      {
        rowCount: 1,
        rows: [{ utm_campaign: "spring-sale", count: 12 }],
      }, // topCampaigns
      { rowCount: 1, rows: [{ day: new Date().toISOString().slice(0, 10), count: 60 }] }, // sessionsByDay
      { rowCount: 1, rows: [{ day: new Date().toISOString().slice(0, 10), count: 150 }] }, // pageviewsByDay
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/site-analytics`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    const sa = res.body.siteAnalytics;
    expect(sa.uniqueVisitors).toBe(42);
    expect(sa.sessions).toBe(60);
    expect(sa.pageviews).toBe(150);
    expect(sa.bounceRate).toBe(0.5);
    expect(sa.botSessionsExcluded).toBe(3);
    expect(sa.topReferrers).toEqual([
      { referrer: "https://google.com/", count: 25 },
      { referrer: "https://twitter.com/", count: 10 },
    ]);
    expect(sa.topLandingPages).toEqual([{ landingUrl: "https://customer-site.example/pricing", count: 20 }]);
    expect(sa.deviceTypeBreakdown).toEqual([
      { deviceType: "desktop", count: 40 },
      { deviceType: "mobile", count: 20 },
    ]);
    expect(sa.browserBreakdown).toEqual([
      { browser: "chrome", count: 45 },
      { browser: "safari", count: 15 },
    ]);
    expect(sa.osBreakdown).toEqual([
      { os: "windows", count: 30 },
      { os: "macos", count: 30 },
    ]);
    expect(sa.formSubmissions).toBe(8);
    expect(sa.leadsCaptured).toBe(6);
    expect(sa.conversionRate).toBe(0.1);
    expect(sa.topCampaigns).toEqual([{ utmCampaign: "spring-sale", count: 12 }]);
    expect(Array.isArray(sa.visitorTrends)).toBe(true);
    expect(sa.visitorTrends.length).toBe(30);
    expect(sa.visitorTrends[sa.visitorTrends.length - 1].sessions).toBe(60);
    expect(sa.visitorTrends[sa.visitorTrends.length - 1].pageviews).toBe(150);
  });

  it("reports bounceRate as null (never a fabricated ratio) when there are zero sessions", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ count: 0 }] }, // uniqueVisitors
      { rowCount: 1, rows: [{ count: 0 }] }, // sessions
      { rowCount: 1, rows: [{ count: 0 }] }, // botSessions
      { rowCount: 1, rows: [{ count: 0 }] }, // pageviews
      { rowCount: 1, rows: [{ count: 0 }] }, // singlePageviewSessions
      { rowCount: 0, rows: [] }, // topReferrers
      { rowCount: 0, rows: [] }, // topLandingPages
      { rowCount: 0, rows: [] }, // deviceTypeBreakdown
      { rowCount: 0, rows: [] }, // browserBreakdown
      { rowCount: 0, rows: [] }, // osBreakdown
      { rowCount: 1, rows: [{ count: 0 }] }, // formSubmissions
      { rowCount: 1, rows: [{ count: 0 }] }, // leadsCaptured
      { rowCount: 0, rows: [] }, // topCampaigns
      { rowCount: 0, rows: [] }, // sessionsByDay
      { rowCount: 0, rows: [] }, // pageviewsByDay
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/site-analytics`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.siteAnalytics.bounceRate).toBeNull();
    expect(res.body.siteAnalytics.sessions).toBe(0);
    expect(res.body.siteAnalytics.deviceTypeBreakdown).toEqual([]);
    expect(res.body.siteAnalytics.browserBreakdown).toEqual([]);
    expect(res.body.siteAnalytics.osBreakdown).toEqual([]);
    expect(res.body.siteAnalytics.conversionRate).toBeNull();
    expect(res.body.siteAnalytics.leadsCaptured).toBe(0);
    expect(res.body.siteAnalytics.topCampaigns).toEqual([]);
    expect(res.body.siteAnalytics.visitorTrends.every((d: { sessions: number; pageviews: number }) => d.sessions === 0 && d.pageviews === 0)).toBe(true);
  });

  it("404s when the project doesn't belong to the tenant", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 0, rows: [] }, // project does not exist
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/site-analytics`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(404);
  });
});

describe("GET /api/v1/tenants/:tenantId/projects/:projectId/site-analytics/intelligence (route-level)", () => {
  it("reports insufficientData (no recommendations) when there are too few real sessions", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ count: 5 }] }, // sessionsInPeriod
      { rowCount: 0, rows: [] }, // orderedPageviews
      { rowCount: 0, rows: [] }, // leadSource
      { rowCount: 1, rows: [{ sessions_with_any_event: 0, sessions_with_conversion_event: 0 }] }, // funnel
      { rowCount: 1, rows: [{ count: 0 }] }, // sessionsWithLead
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/site-analytics/intelligence`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.visitorIntelligence.insufficientData).toBe(true);
    expect(res.body.visitorIntelligence.recommendations).toEqual([]);
  });

  it("surfaces a real high-exit-page recommendation once there is enough traffic", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ count: 50 }] }, // sessionsInPeriod
      {
        rowCount: 6,
        rows: [
          { path: "/pricing", is_exit: true, dwell_seconds: null },
          { path: "/pricing", is_exit: true, dwell_seconds: null },
          { path: "/pricing", is_exit: true, dwell_seconds: null },
          { path: "/pricing", is_exit: true, dwell_seconds: null },
          { path: "/pricing", is_exit: false, dwell_seconds: 42 },
          { path: "/home", is_exit: false, dwell_seconds: 120 },
        ],
      }, // orderedPageviews
      {
        rowCount: 1,
        rows: [{ utm_source: "google", sessions: 20, leads: 4 }],
      }, // leadSource
      { rowCount: 1, rows: [{ sessions_with_any_event: 10, sessions_with_conversion_event: 4 }] }, // funnel
      { rowCount: 1, rows: [{ count: 4 }] }, // sessionsWithLead
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/site-analytics/intelligence`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    const vi_ = res.body.visitorIntelligence;
    expect(vi_.insufficientData).toBe(false);
    expect(vi_.topExitPages[0]).toMatchObject({ path: "/pricing", appearances: 5, exits: 4 });
    expect(vi_.leadProducingSources[0]).toMatchObject({ utmSource: "google", sessions: 20, leads: 4 });
    expect(vi_.conversionFunnel).toEqual({
      sessions: 50,
      sessionsWithAnyEvent: 10,
      sessionsWithConversionEvent: 4,
      sessionsWithLead: 4,
    });
    expect(vi_.recommendations.some((r: { ruleKey: string }) => r.ruleKey === "high_exit_page:/pricing")).toBe(true);
  });
});
