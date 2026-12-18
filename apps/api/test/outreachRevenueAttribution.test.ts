import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

// Same mocked-pg-pool unit-test style as visitorRevenueAttribution.test.ts /
// growthRevenueAnalytics.test.ts.
const queryMock = vi.fn();
const releaseMock = vi.fn();
const connectMock = vi.fn(async () => ({ query: queryMock, release: releaseMock }));

vi.mock("../src/db/pool.js", () => ({
  pool: { connect: connectMock },
}));

const { outreachRevenueAttributionRouter } = await import("../src/routes/outreachRevenueAttribution.js");
const { computeOutreachRevenueAttribution } = await import("../src/lib/outreachRevenueAttribution.js");
const { errorHandler } = await import("../src/middleware/errorHandler.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(
    "/api/v1/tenants/:tenantId/projects/:projectId/outreach-revenue-attribution",
    outreachRevenueAttributionRouter,
  );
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

function fakeTenantDb() {
  return { query: queryMock };
}

describe("computeOutreachRevenueAttribution (lib)", () => {
  it("computes a real prospects -> replies -> meetings -> opportunities -> won-revenue rollup, excluding won revenue with no recorded outreach contact", async () => {
    queueResponses([
      { rowCount: 1, rows: [{ count: 10 }] }, // prospectsTargeted
      {
        rowCount: 3,
        rows: [
          { event_type: "message_attempted", count: 12 },
          { event_type: "delivered", count: 9 },
          { event_type: "bounced", count: 1 },
        ],
      }, // message event counts
      { rowCount: 1, rows: [{ replies_total: 4, positive_replies: 2 }] }, // replies
      { rowCount: 1, rows: [{ count: 1 }] }, // meetingsBooked
      { rowCount: 1, rows: [{ count: 2 }] }, // opportunitiesCreated
      {
        rowCount: 1,
        rows: [
          {
            deals_won_total: 2,
            deals_won_attributed: 1,
            revenue_total: "15000.00",
            revenue_attributed: "9000.00",
          },
        ],
      }, // won-deal rollup (one of the two won deals has NO communication_events row)
    ]);

    const result = await computeOutreachRevenueAttribution(fakeTenantDb() as never, TENANT_A, PROJECT_1);

    expect(result.prospectsTargeted).toBe(10);
    expect(result.messages).toEqual({
      messageAttempted: 12,
      providerAccepted: 0,
      delivered: 9,
      opened: 0,
      bounced: 1,
      failed: 0,
      complaint: 0,
    });
    expect(result.repliesTotal).toBe(4);
    expect(result.positiveReplies).toBe(2);
    expect(result.meetingsBooked).toBe(1);
    expect(result.opportunitiesCreated).toBe(2);

    expect(result.dealsWonTotal).toBe(2);
    expect(result.dealsWonOutreachAttributed).toBe(1);
    expect(result.totalWonRevenue).toBe(15000);
    expect(result.outreachAttributedRevenue).toBe(9000);
    expect(result.excludedWonRevenue).toBe(6000);
    expect(result.excludedWonRevenueReason).toMatch(/zero communication_events rows/);

    // Unique-contact denominators (prospectsTargeted = 10), never message counts.
    expect(result.replyRate).toEqual({ value: 0.4, numerator: 4, denominator: 10 });
    expect(result.positiveReplyRate).toEqual({ value: 0.2, numerator: 2, denominator: 10 });
    expect(result.meetingConversion).toEqual({ value: 0.1, numerator: 1, denominator: 10 });
  });

  it("reports every rate as honestly not_available (never a fabricated 0%) when there are zero eligible contacted contacts", async () => {
    queueResponses([
      { rowCount: 1, rows: [{ count: 0 }] }, // prospectsTargeted = 0
      { rowCount: 0, rows: [] }, // no message events at all
      { rowCount: 1, rows: [{ replies_total: 0, positive_replies: 0 }] },
      { rowCount: 1, rows: [{ count: 0 }] },
      { rowCount: 1, rows: [{ count: 0 }] },
      { rowCount: 1, rows: [{ deals_won_total: 0, deals_won_attributed: 0, revenue_total: "0", revenue_attributed: "0" }] },
    ]);

    const result = await computeOutreachRevenueAttribution(fakeTenantDb() as never, TENANT_A, PROJECT_1);

    expect(result.prospectsTargeted).toBe(0);
    expect(result.replyRate).toEqual({
      value: "not_available",
      reason: expect.stringContaining("insufficient_data"),
    });
    expect(result.positiveReplyRate.value).toBe("not_available");
    expect(result.meetingConversion.value).toBe("not_available");
  });

  it("defines 'positive reply' as intent IN (positive_interest, meeting_request) OR a legacy intent-less 'interested' row — the SQL FILTER clause itself encodes this, asserted here via the definitions string returned to callers", async () => {
    queueResponses([
      { rowCount: 1, rows: [{ count: 5 }] },
      { rowCount: 0, rows: [] },
      { rowCount: 1, rows: [{ replies_total: 2, positive_replies: 2 }] },
      { rowCount: 1, rows: [{ count: 0 }] },
      { rowCount: 1, rows: [{ count: 0 }] },
      { rowCount: 1, rows: [{ deals_won_total: 0, deals_won_attributed: 0, revenue_total: "0", revenue_attributed: "0" }] },
    ]);

    const result = await computeOutreachRevenueAttribution(fakeTenantDb() as never, TENANT_A, PROJECT_1);
    expect(result.definitions.positiveReply).toMatch(/positive_interest.*meeting_request/);
    expect(result.definitions.positiveReply).toMatch(/intent IS NULL/);
    expect(result.definitions.outreachAttributedRevenue).toMatch(/ZERO communication_events rows/);
  });
});

describe("GET /outreach-revenue-attribution (route)", () => {
  it("returns the rollup for the project", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ count: 3 }] },
      { rowCount: 0, rows: [] },
      { rowCount: 1, rows: [{ replies_total: 1, positive_replies: 0 }] },
      { rowCount: 1, rows: [{ count: 0 }] },
      { rowCount: 1, rows: [{ count: 0 }] },
      { rowCount: 1, rows: [{ deals_won_total: 0, deals_won_attributed: 0, revenue_total: "0", revenue_attributed: "0" }] },
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/outreach-revenue-attribution`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.outreachRevenueAttribution.prospectsTargeted).toBe(3);
  });

  it("404s when the project does not exist in this tenant", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), { rowCount: 0, rows: [] }]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/outreach-revenue-attribution`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(404);
  });
});
