import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

// Same mocked-pg convention as publicLandingPages tests in
// landingPages.test.ts: fake the pool directly (this router calls
// pool.connect() itself rather than going through tenant-membership
// middleware -- it's the public, unauthenticated surface).
const queryMock = vi.fn();
const releaseMock = vi.fn();
const connectMock = vi.fn(async () => ({ query: queryMock, release: releaseMock }));

vi.mock("../src/db/pool.js", () => ({
  pool: { connect: connectMock },
}));

const { publicExperimentsRouter } = await import("../src/routes/publicExperiments.js");
const { errorHandler } = await import("../src/middleware/errorHandler.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/public", publicExperimentsRouter);
  app.use(errorHandler);
  return app;
}

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";
const EXPERIMENT_1 = "44444444-4444-4444-4444-444444444444";
const PUBLIC_KEY = "pub_key_12345678";
const ALLOWED_ORIGIN = "https://customer-site.example";
const VISITOR = "visitor-aaaaaaaaaaaaaaaa";

beforeEach(() => {
  queryMock.mockReset();
  releaseMock.mockReset();
  connectMock.mockClear();
});

function queueResponses(responses: unknown[]) {
  for (const r of responses) {
    queryMock.mockResolvedValueOnce(r);
  }
}

const projectFound = {
  rowCount: 1,
  rows: [
    {
      id: PROJECT_1,
      tenant_id: TENANT_A,
      allowed_origins: [ALLOWED_ORIGIN],
      public_widget_enabled: true,
    },
  ],
};

describe("POST /public/experiments/:id/assign", () => {
  it("returns a variant for a running experiment from an allowed origin", async () => {
    const app = buildApp();
    queueResponses([
      undefined, // BEGIN
      undefined, // set_config lookup_public_api_key
      projectFound,
      undefined, // set_config current_tenant_id
      { rowCount: 1, rows: [{ 1: 1 }] }, // experiment running check
      { rowCount: 0, rows: [] }, // assignVariant: no existing exposure
      {
        rowCount: 1,
        rows: [
          {
            id: EXPERIMENT_1,
            tenant_id: TENANT_A,
            variants: [
              { key: "control", label: "Control", weight: 50 },
              { key: "challenger", label: "Challenger", weight: 50 },
            ],
          },
        ],
      }, // loadExperimentOr404 inside assignVariant
      { rowCount: 1, rows: [{ variant_key: "control" }] }, // INSERT exposure
      undefined, // COMMIT
    ]);

    const res = await request(app)
      .post(`/api/v1/public/experiments/${EXPERIMENT_1}/assign`)
      .set("Origin", ALLOWED_ORIGIN)
      .send({ projectPublicKey: PUBLIC_KEY, visitorId: VISITOR });

    expect(res.status).toBe(200);
    expect(["control", "challenger"]).toContain(res.body.variantKey);
  });

  it("rejects a disallowed origin before ever touching the experiment", async () => {
    const app = buildApp();
    queueResponses([undefined, undefined, projectFound, undefined]);

    const res = await request(app)
      .post(`/api/v1/public/experiments/${EXPERIMENT_1}/assign`)
      .set("Origin", "https://not-allowed.example")
      .send({ projectPublicKey: PUBLIC_KEY, visitorId: VISITOR });

    expect(res.status).toBe(403);
  });

  it("404s for an unknown/disabled project key, never leaking which part failed", async () => {
    const app = buildApp();
    queueResponses([undefined, undefined, { rowCount: 0, rows: [] }]);

    const res = await request(app)
      .post(`/api/v1/public/experiments/${EXPERIMENT_1}/assign`)
      .set("Origin", ALLOWED_ORIGIN)
      .send({ projectPublicKey: "unknown-key", visitorId: VISITOR });

    expect(res.status).toBe(404);
  });

  it("404s when the experiment exists but belongs to a different project under the resolved tenant (cross-project isolation)", async () => {
    const app = buildApp();
    queueResponses([
      undefined,
      undefined,
      projectFound,
      undefined,
      { rowCount: 0, rows: [] }, // experiment running check against THIS project: no match
    ]);

    const res = await request(app)
      .post(`/api/v1/public/experiments/${EXPERIMENT_1}/assign`)
      .set("Origin", ALLOWED_ORIGIN)
      .send({ projectPublicKey: PUBLIC_KEY, visitorId: VISITOR });

    expect(res.status).toBe(404);
  });
});

describe("POST /public/experiments/:id/convert", () => {
  it("records a conversion for a running experiment from an allowed origin", async () => {
    const app = buildApp();
    queueResponses([
      undefined,
      undefined,
      projectFound,
      undefined,
      { rowCount: 1, rows: [{ 1: 1 }] },
      { rowCount: 1, rows: [{ id: EXPERIMENT_1, tenant_id: TENANT_A }] }, // loadExperimentOr404 inside recordConversion
      { rowCount: 1, rows: [] }, // INSERT experiment_conversions
      undefined,
    ]);

    const res = await request(app)
      .post(`/api/v1/public/experiments/${EXPERIMENT_1}/convert`)
      .set("Origin", ALLOWED_ORIGIN)
      .send({ projectPublicKey: PUBLIC_KEY, visitorId: VISITOR, metricValue: 1 });

    expect(res.status).toBe(201);
    expect(res.body.recorded).toBe(true);
  });

  it("rejects a disallowed origin", async () => {
    const app = buildApp();
    queueResponses([undefined, undefined, projectFound, undefined]);

    const res = await request(app)
      .post(`/api/v1/public/experiments/${EXPERIMENT_1}/convert`)
      .set("Origin", "https://not-allowed.example")
      .send({ projectPublicKey: PUBLIC_KEY, visitorId: VISITOR });

    expect(res.status).toBe(403);
  });
});
