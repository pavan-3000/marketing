import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

// Same mocking pattern as discovery.test.ts: fake the pg pool (true unit
// tests, no real Postgres) and fake the real-network-calling lib function
// (scanForBuyingIntentSignals) so these tests never hit a real search
// provider.
const queryMock = vi.fn();
const releaseMock = vi.fn();
const connectMock = vi.fn(async () => ({ query: queryMock, release: releaseMock }));

vi.mock("../src/db/pool.js", () => ({
  pool: { connect: connectMock },
}));

const scanMock = vi.fn();
vi.mock("../src/lib/buyingIntentSignals.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/buyingIntentSignals.js")>();
  return {
    ...actual,
    scanForBuyingIntentSignals: (...args: unknown[]) => scanMock(...args),
  };
});

const { buyingIntentSignalsRouter } = await import("../src/routes/buyingIntent.js");
const { errorHandler } = await import("../src/middleware/errorHandler.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(
    "/api/v1/tenants/:tenantId/projects/:projectId/buying-intent-signals",
    buyingIntentSignalsRouter,
  );
  app.use(errorHandler);
  return app;
}

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";
const ORG_1 = "66666666-6666-6666-6666-666666666666";
const SIGNAL_1 = "77777777-7777-7777-7777-777777777777";
const USER_1 = "user-1";

beforeEach(() => {
  queryMock.mockReset();
  releaseMock.mockReset();
  connectMock.mockClear();
  scanMock.mockReset();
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

describe("POST /buying-intent-signals/scan", () => {
  it("returns configured:false and persists nothing when no search provider is configured", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
    ]);
    scanMock.mockResolvedValueOnce({
      configured: false,
      message: "No search provider is configured.",
      queriesRun: [],
      signals: [],
      providerAttempts: [],
    });

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/buying-intent-signals/scan`)
      .set("X-Dev-User-Id", USER_1)
      .send({ productCategory: "CRM software" });

    expect(res.status).toBe(200);
    expect(res.body.configured).toBe(false);
    expect(res.body.signalsPersisted).toBe(0);
  });

  it("persists only classified (non-unverified) signals, skipping unverified candidates", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      {
        rowCount: 1,
        rows: [{ id: SIGNAL_1, signal_category: "vendor_recommendation_request", intent_classification: "strong" }],
      }, // INSERT buying_intent_signals (the one strong candidate)
    ]);
    scanMock.mockResolvedValueOnce({
      configured: true,
      message: "ran",
      queriesRun: ["q1"],
      signals: [
        {
          category: "vendor_recommendation_request",
          classification: "strong",
          confidenceScore: 85,
          sourceUrl: "https://example.com/strong",
          sourceProvider: "tavily",
          queryUsed: "q1",
          publishedAt: null,
          evidenceExcerpt: "looking for a CRM software",
          relevanceExplanation: "matched",
          matchedKeywords: ["looking for a"],
          title: "t1",
        },
        {
          category: "vendor_recommendation_request",
          classification: "unverified",
          confidenceScore: 10,
          sourceUrl: "https://example.com/weak",
          sourceProvider: "tavily",
          queryUsed: "q1",
          publishedAt: null,
          evidenceExcerpt: "unrelated content",
          relevanceExplanation: "no match",
          matchedKeywords: [],
          title: "t2",
        },
      ],
      providerAttempts: [],
    });

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/buying-intent-signals/scan`)
      .set("X-Dev-User-Id", USER_1)
      .send({ productCategory: "CRM software" });

    expect(res.status).toBe(200);
    expect(res.body.candidatesFound).toBe(2);
    expect(res.body.signalsPersisted).toBe(1);

    const insertCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO buying_intent_signals"),
    );
    expect(insertCall).toBeDefined();
    // Only ever called once — the unverified candidate must never reach an INSERT.
    const insertCalls = queryMock.mock.calls.filter(
      ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO buying_intent_signals"),
    );
    expect(insertCalls).toHaveLength(1);
  });

  it("scopes the scan to one organization's name when organizationId is supplied", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ id: ORG_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Acme Inc" }] }, // org lookup
    ]);
    scanMock.mockResolvedValueOnce({
      configured: true,
      message: "ran",
      queriesRun: [],
      signals: [],
      providerAttempts: [],
    });

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/buying-intent-signals/scan`)
      .set("X-Dev-User-Id", USER_1)
      .send({ organizationId: ORG_1, productCategory: "CRM software" });

    expect(res.status).toBe(200);
    expect(scanMock).toHaveBeenCalledWith(
      expect.objectContaining({ companyName: "Acme Inc" }),
    );
  });

  it("404s when organizationId does not belong to this project", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 0, rows: [] }, // org lookup misses
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/buying-intent-signals/scan`)
      .set("X-Dev-User-Id", USER_1)
      .send({ organizationId: ORG_1 });

    expect(res.status).toBe(404);
  });
});

describe("GET /buying-intent-signals", () => {
  it("lists stored signals for the project", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ id: SIGNAL_1, signal_category: "rfp_procurement" }] },
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/buying-intent-signals`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.signals).toHaveLength(1);
  });
});

describe("PATCH /buying-intent-signals/:id/verification", () => {
  it("marks a signal user_verified", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ id: SIGNAL_1, verification_status: "user_verified" }] },
    ]);

    const res = await request(app)
      .patch(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/buying-intent-signals/${SIGNAL_1}/verification`)
      .set("X-Dev-User-Id", USER_1)
      .send({ verificationStatus: "user_verified" });

    expect(res.status).toBe(200);
    expect(res.body.signal.verification_status).toBe("user_verified");
  });

  it("404s when the signal doesn't exist in this tenant/project", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 0, rows: [] },
    ]);

    const res = await request(app)
      .patch(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/buying-intent-signals/${SIGNAL_1}/verification`)
      .set("X-Dev-User-Id", USER_1)
      .send({ verificationStatus: "dismissed" });

    expect(res.status).toBe(404);
  });
});
