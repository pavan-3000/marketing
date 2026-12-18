import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

// Same mocked-pg convention as approvals.test.ts / landingPages.test.ts: a
// fake query() fed scripted responses in call order, no real Postgres.
const queryMock = vi.fn();
const releaseMock = vi.fn();
const connectMock = vi.fn(async () => ({ query: queryMock, release: releaseMock }));

vi.mock("../src/db/pool.js", () => ({
  pool: { connect: connectMock },
}));

const { growthExperimentsRouter } = await import("../src/routes/growthExperiments.js");
const { errorHandler } = await import("../src/middleware/errorHandler.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(
    "/api/v1/tenants/:tenantId/projects/:projectId/growth-experiments",
    growthExperimentsRouter,
  );
  app.use(errorHandler);
  return app;
}

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";
const EXPERIMENT_1 = "44444444-4444-4444-4444-444444444444";
const LANDING_PAGE_1 = "55555555-5555-5555-5555-555555555555";
const USER_1 = "user-1";

beforeEach(() => {
  queryMock.mockReset();
  releaseMock.mockReset();
  connectMock.mockClear();
});

function mockMembership(role = "marketer") {
  return [
    undefined, // BEGIN
    undefined, // set_config
    { rowCount: 1, rows: [{ id: "m1", role, status: "active" }] },
  ];
}

function queueResponses(responses: unknown[]) {
  for (const r of responses) {
    queryMock.mockResolvedValueOnce(r);
  }
}

const projectRow = { rowCount: 1, rows: [{ "?column?": 1 }] };

function experimentRow(overrides: Record<string, unknown> = {}) {
  return {
    id: EXPERIMENT_1,
    tenant_id: TENANT_A,
    project_id: PROJECT_1,
    name: "Hero headline test",
    hypothesis: null,
    target_entity_type: "landing_page",
    target_entity_id: LANDING_PAGE_1,
    status: "draft",
    variants: [
      { key: "control", label: "Control", weight: 50 },
      { key: "challenger", label: "Challenger", weight: 50, headline: "New headline" },
    ],
    primary_metric_event: "form_submit",
    min_sample_size: 100,
    planned_duration_days: 14,
    started_at: null,
    concluded_at: null,
    winning_variant_key: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

describe("GET .../growth-experiments -- list, tenant/project scoped", () => {
  it("returns experiments for this project only", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), projectRow, { rowCount: 1, rows: [experimentRow()] }]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-experiments`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.experiments).toHaveLength(1);
    expect(res.body.experiments[0].id).toBe(EXPERIMENT_1);
  });

  it("404s when the project does not belong to this tenant", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), { rowCount: 0, rows: [] }]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-experiments`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(404);
  });
});

describe("POST .../growth-experiments -- create", () => {
  const validBody = {
    name: "Hero headline test",
    targetEntityType: "landing_page",
    targetEntityId: LANDING_PAGE_1,
    variants: [
      { key: "control", label: "Control", weight: 50 },
      { key: "challenger", label: "Challenger", weight: 50, headline: "New headline" },
    ],
    primaryMetricEvent: "form_submit",
    minSampleSize: 100,
    plannedDurationDays: 14,
  };

  it("creates a draft experiment and returns it", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), projectRow, { rowCount: 1, rows: [experimentRow()] }]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-experiments`)
      .set("X-Dev-User-Id", USER_1)
      .send(validBody);

    expect(res.status).toBe(201);
    expect(res.body.experiment.status).toBe("draft");
    const insertCall = queryMock.mock.calls[4];
    expect(String(insertCall[0])).toContain("INSERT INTO growth_experiments");
    expect(insertCall[1]).toEqual([
      TENANT_A,
      PROJECT_1,
      "Hero headline test",
      null,
      "landing_page",
      LANDING_PAGE_1,
      JSON.stringify(validBody.variants),
      "form_submit",
      100,
      14,
      USER_1,
    ]);
  });

  it("rejects a 'form' experiment whose targetEntityId is not this project's own id", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), projectRow]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-experiments`)
      .set("X-Dev-User-Id", USER_1)
      .send({ ...validBody, targetEntityType: "form", targetEntityId: LANDING_PAGE_1 });

    expect(res.status).toBe(400);
    expect(res.body.error?.message ?? JSON.stringify(res.body)).toMatch(/form.*targetEntityId|project's own id/i);
  });

  it("accepts a 'form' experiment whose targetEntityId IS this project's own id", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      projectRow,
      { rowCount: 1, rows: [experimentRow({ target_entity_type: "form", target_entity_id: PROJECT_1 })] },
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-experiments`)
      .set("X-Dev-User-Id", USER_1)
      .send({ ...validBody, targetEntityType: "form", targetEntityId: PROJECT_1 });

    expect(res.status).toBe(201);
  });

  it("rejects a non-GTM role (e.g. viewer) from creating an experiment", async () => {
    const app = buildApp();
    queueResponses([...mockMembership("viewer")]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-experiments`)
      .set("X-Dev-User-Id", USER_1)
      .send(validBody);

    expect(res.status).toBe(403);
  });

  it("rejects fewer than two variants", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), projectRow]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-experiments`)
      .set("X-Dev-User-Id", USER_1)
      .send({ ...validBody, variants: [validBody.variants[0]] });

    expect(res.status).toBe(400);
  });
});

describe("PATCH .../growth-experiments/:id -- start/abandon via status transitions", () => {
  it("starts a draft experiment, stamping started_at", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      projectRow,
      { rowCount: 1, rows: [experimentRow({ status: "draft" })] },
      { rowCount: 1, rows: [experimentRow({ status: "running", started_at: new Date().toISOString() })] },
    ]);

    const res = await request(app)
      .patch(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-experiments/${EXPERIMENT_1}`)
      .set("X-Dev-User-Id", USER_1)
      .send({ status: "running" });

    expect(res.status).toBe(200);
    expect(res.body.experiment.status).toBe("running");
  });

  it("refuses to start an experiment that is not currently draft", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), projectRow, { rowCount: 1, rows: [experimentRow({ status: "running" })] }]);

    const res = await request(app)
      .patch(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-experiments/${EXPERIMENT_1}`)
      .set("X-Dev-User-Id", USER_1)
      .send({ status: "running" });

    expect(res.status).toBe(409);
  });

  it("stops (abandons) a running experiment", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      projectRow,
      { rowCount: 1, rows: [experimentRow({ status: "running" })] },
      { rowCount: 1, rows: [experimentRow({ status: "abandoned" })] },
    ]);

    const res = await request(app)
      .patch(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-experiments/${EXPERIMENT_1}`)
      .set("X-Dev-User-Id", USER_1)
      .send({ status: "abandoned" });

    expect(res.status).toBe(200);
    expect(res.body.experiment.status).toBe("abandoned");
  });

  it("refuses to abandon an already-concluded experiment", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      projectRow,
      { rowCount: 1, rows: [experimentRow({ status: "concluded", winning_variant_key: "challenger" })] },
    ]);

    const res = await request(app)
      .patch(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-experiments/${EXPERIMENT_1}`)
      .set("X-Dev-User-Id", USER_1)
      .send({ status: "abandoned" });

    expect(res.status).toBe(409);
  });
});

describe("DELETE .../growth-experiments/:id -- draft only", () => {
  it("deletes a draft experiment", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      projectRow,
      { rowCount: 1, rows: [experimentRow({ status: "draft" })] },
      { rowCount: 1, rows: [] },
    ]);

    const res = await request(app)
      .delete(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-experiments/${EXPERIMENT_1}`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(204);
  });

  it("refuses to delete a running experiment", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), projectRow, { rowCount: 1, rows: [experimentRow({ status: "running" })] }]);

    const res = await request(app)
      .delete(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-experiments/${EXPERIMENT_1}`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(409);
  });
});

describe("GET .../growth-experiments/:id/evaluate", () => {
  it("returns an evaluation that is not significant below the configured minimum sample size", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      projectRow,
      { rowCount: 1, rows: [experimentRow({ status: "running", min_sample_size: 1000 })] },
      { rowCount: 1, rows: [experimentRow({ status: "running", min_sample_size: 1000 })] },
      { rowCount: 2, rows: [{ variant_key: "control", exposures: 5 }, { variant_key: "challenger", exposures: 5 }] },
      { rowCount: 0, rows: [] },
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-experiments/${EXPERIMENT_1}/evaluate`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.evaluation.isSignificant).toBe(false);
    expect(res.body.evaluation.reason).toBe("insufficient_sample_size");
  });
});

describe("POST .../growth-experiments/:id/apply-winner -- always drafts an approval, never mutates live data directly", () => {
  it("201s with a pending action + approval, and the response proves nothing was applied synchronously", async () => {
    const app = buildApp();
    const readyExperiment = experimentRow({ status: "running", min_sample_size: 200 });
    queueResponses([
      ...mockMembership(),
      projectRow,
      { rowCount: 1, rows: [readyExperiment] }, // existing check
      { rowCount: 1, rows: [readyExperiment] }, // loadExperimentOr404 inside applyWinningVariant
      { rowCount: 1, rows: [readyExperiment] }, // loadExperimentOr404 inside evaluateExperiment
      { rowCount: 2, rows: [{ variant_key: "control", exposures: 500 }, { variant_key: "challenger", exposures: 500 }] },
      { rowCount: 2, rows: [{ variant_key: "control", conversions: 50 }, { variant_key: "challenger", conversions: 150 }] },
      { rowCount: 1, rows: [{ id: "action-1", status: "pending_approval" }] },
      { rowCount: 1, rows: [{ id: "approval-1", status: "pending" }] },
      { rowCount: 1, rows: [] },
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-experiments/${EXPERIMENT_1}/apply-winner`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(201);
    expect(res.body.action.status).toBe("pending_approval");
    expect(res.body.approval.status).toBe("pending");
  });
});
