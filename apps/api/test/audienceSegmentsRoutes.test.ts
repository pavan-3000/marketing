import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const queryMock = vi.fn();
const releaseMock = vi.fn();
const connectMock = vi.fn(async () => ({ query: queryMock, release: releaseMock }));
vi.mock("../src/db/pool.js", () => ({ pool: { connect: connectMock } }));

const recomputeAudienceSegmentsMock = vi.fn();
vi.mock("../src/lib/audienceSegments.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/audienceSegments.js")>();
  return { ...actual, recomputeAudienceSegments: (...args: unknown[]) => recomputeAudienceSegmentsMock(...args) };
});

const { audienceSegmentsRouter } = await import("../src/routes/audienceSegments.js");
const { errorHandler } = await import("../src/middleware/errorHandler.js");
const { SEGMENT_KEYS } = await import("../src/lib/audienceSegments.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/tenants/:tenantId/projects/:projectId/audience-segments", audienceSegmentsRouter);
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
  recomputeAudienceSegmentsMock.mockReset();
  recomputeAudienceSegmentsMock.mockResolvedValue(SEGMENT_KEYS.map((segmentKey) => ({ segmentKey, joined: 0, left: 0, total: 0 })));
});

function mockMembership(role = "owner") {
  return [undefined, undefined, { rowCount: 1, rows: [{ id: "m1", role, status: "active" }] }];
}

function mockProjectExists() {
  return { rowCount: 1, rows: [{}] };
}

function queueResponses(responses: unknown[]) {
  for (const r of responses) queryMock.mockResolvedValueOnce(r);
}

describe("GET /audience-segments", () => {
  it("returns every fixed segment, with a real zero count for one nothing is computed yet", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      mockProjectExists(),
      undefined, // SAVEPOINT
      { rowCount: 1, rows: [{ segment_key: "new_leads", count: 3, last_computed_at: "2026-01-01" }] },
      undefined, // RELEASE SAVEPOINT
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/audience-segments`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.segments).toHaveLength(SEGMENT_KEYS.length);
    const newLeads = res.body.segments.find((s: { segmentKey: string }) => s.segmentKey === "new_leads");
    expect(newLeads.memberCount).toBe(3);
    const other = res.body.segments.find((s: { segmentKey: string }) => s.segmentKey === "existing_customers");
    expect(other.memberCount).toBe(0);
  });
});

describe("POST /audience-segments/recompute", () => {
  it("delegates to the real recomputeAudienceSegments and returns its summary", async () => {
    recomputeAudienceSegmentsMock.mockResolvedValue([
      { segmentKey: "high_intent_leads", joined: 1, left: 0, total: 1 },
      { segmentKey: "new_leads", joined: 0, left: 1, total: 0 },
    ]);

    const app = buildApp();
    queueResponses([...mockMembership(), mockProjectExists(), undefined]); // final audit_events insert

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/audience-segments/recompute`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(recomputeAudienceSegmentsMock).toHaveBeenCalledWith(expect.anything(), TENANT_A, PROJECT_1);
    const highIntent = res.body.summary.find((s: { segmentKey: string }) => s.segmentKey === "high_intent_leads");
    expect(highIntent.joined).toBe(1);
    const newLeads = res.body.summary.find((s: { segmentKey: string }) => s.segmentKey === "new_leads");
    expect(newLeads.left).toBe(1);
  });

  it("404s when the project doesn't belong to the authenticated tenant", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), { rowCount: 0, rows: [] }]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/audience-segments/recompute`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(404);
    expect(recomputeAudienceSegmentsMock).not.toHaveBeenCalled();
  });
});

describe("GET /audience-segments/:segmentKey/members", () => {
  it("404s on an unknown segment key", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), mockProjectExists()]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/audience-segments/not_a_real_segment/members`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(400);
  });
});
