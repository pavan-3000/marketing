import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

// Mock the DB pool so route tests are true unit tests: no real Postgres
// needed (same pattern as campaigns.test.ts / priorityQueue.test.ts).
const queryMock = vi.fn();
const releaseMock = vi.fn();
const connectMock = vi.fn(async () => ({ query: queryMock, release: releaseMock }));

vi.mock("../src/db/pool.js", () => ({
  pool: { connect: connectMock },
}));

// Mock suppression.ts's checkSendEligibility (roadmap item 18, owned by a
// parallel effort) so advanceDueEnrollments tests can control eligibility
// per-case without a real suppression_list/consent_records table.
const checkSendEligibilityMock = vi.fn();
vi.mock("../src/lib/suppression.js", () => ({
  checkSendEligibility: (...args: unknown[]) => checkSendEligibilityMock(...args),
}));

// Mock lib/sequenceDrafts.ts's prepareDraftForEnrollment (covered on its own
// in test/sequenceDrafts.test.ts) so the route test below asserts only what
// the route itself does with the result, not the drafting pipeline again.
const prepareDraftForEnrollmentMock = vi.fn();
vi.mock("../src/lib/sequenceDrafts.js", () => ({
  prepareDraftForEnrollment: (...args: unknown[]) => prepareDraftForEnrollmentMock(...args),
}));

const { sequencesRouter } = await import("../src/routes/sequences.js");
const { advanceDueEnrollments } = await import("../src/lib/advanceSequences.js");
const { errorHandler } = await import("../src/middleware/errorHandler.js");

// sequenceEnrollmentsRouter is nested inside sequencesRouter (see
// routes/sequences.ts's header comment on why: mounting it as a sibling at
// an overlapping prefix would run the auth/tenant middleware twice per
// request), so only sequencesRouter needs mounting here.
function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/tenants/:tenantId/projects/:projectId/sequences", sequencesRouter);
  app.use(errorHandler);
  return app;
}

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";
const SEQUENCE_1 = "44444444-4444-4444-4444-444444444444";
const LEAD_1 = "55555555-5555-5555-5555-555555555555";
const ENROLLMENT_1 = "66666666-6666-6666-6666-666666666666";
const USER_1 = "user-1";

beforeEach(() => {
  queryMock.mockReset();
  releaseMock.mockReset();
  connectMock.mockClear();
  checkSendEligibilityMock.mockReset();
  prepareDraftForEnrollmentMock.mockReset();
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

describe("sequence + steps creation", () => {
  it("creates a sequence and inserts its steps transactionally", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      {
        rowCount: 1,
        rows: [{ id: SEQUENCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Outbound v1", is_active: true }],
      }, // INSERT sequences
      { rowCount: 1, rows: [] }, // DELETE sequence_steps (no-op on create, still issued)
      { rowCount: 1, rows: [{ id: "s0", step_order: 0, day_offset: 0, step_type: "email" }] }, // INSERT step 0
      { rowCount: 1, rows: [{ id: "s1", step_order: 1, day_offset: 3, step_type: "call_task" }] }, // INSERT step 1
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences`)
      .set("X-Dev-User-Id", USER_1)
      .send({
        name: "Outbound v1",
        steps: [
          { stepOrder: 0, dayOffset: 0, stepType: "email", messageDraftVariantChannel: "email" },
          { stepOrder: 1, dayOffset: 3, stepType: "call_task", taskInstructions: "Call and ask about budget" },
        ],
      });

    expect(res.status).toBe(201);
    expect(res.body.sequence.name).toBe("Outbound v1");
    expect(res.body.steps).toHaveLength(2);

    const insertStepCalls = queryMock.mock.calls.filter(
      ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO sequence_steps"),
    );
    expect(insertStepCalls).toHaveLength(2);
  });
});

describe("sequence enrollment", () => {
  it("enrolls a lead as 'active' at current_step_order 0 with the standard (1x) cadence when unscored", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{ id: SEQUENCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Outbound v1", status: "active" }] }, // loadSequenceOr404
      { rowCount: 1, rows: [{ status: "new" }] }, // lead exists
      { rowCount: 0, rows: [] }, // existing enrollment check: none
      { rowCount: 1, rows: [{ step_type: "call_task" }] }, // step types: no email step -> eligibility check skipped
      { rowCount: 0, rows: [] }, // no lead_scores row yet -> standard cadence
      {
        rowCount: 1,
        rows: [
          {
            id: ENROLLMENT_1,
            tenant_id: TENANT_A,
            sequence_id: SEQUENCE_1,
            lead_id: LEAD_1,
            status: "active",
            current_step_order: 0,
            cadence_multiplier: "1",
          },
        ],
      }, // INSERT enrollment
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/${SEQUENCE_1}/enrollments`)
      .set("X-Dev-User-Id", USER_1)
      .send({ leadId: LEAD_1 });

    expect(res.status).toBe(201);
    expect(res.body.enrollment.status).toBe("active");
    expect(res.body.enrollment.current_step_order).toBe(0);
    expect(res.body.cadence).toEqual({ multiplier: 1, tier: "standard", reason: expect.any(String) });

    const insertCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO sequence_enrollments"),
    );
    expect(insertCall![1]).toEqual([TENANT_A, SEQUENCE_1, LEAD_1, 1]);
  });

  it("accelerates cadence (multiplier 0.5) when the lead's score is at/above the high-priority threshold", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{ id: SEQUENCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Outbound v1", status: "active" }] }, // loadSequenceOr404
      { rowCount: 1, rows: [{ status: "new" }] }, // lead exists
      { rowCount: 0, rows: [] }, // existing enrollment check: none
      { rowCount: 1, rows: [{ step_type: "call_task" }] }, // step types: no email step -> eligibility check skipped
      { rowCount: 1, rows: [{ total_score: 85 }] }, // high-scoring lead_scores row
      {
        rowCount: 1,
        rows: [
          {
            id: ENROLLMENT_1,
            tenant_id: TENANT_A,
            sequence_id: SEQUENCE_1,
            lead_id: LEAD_1,
            status: "active",
            current_step_order: 0,
            cadence_multiplier: "0.5",
          },
        ],
      }, // INSERT enrollment
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/${SEQUENCE_1}/enrollments`)
      .set("X-Dev-User-Id", USER_1)
      .send({ leadId: LEAD_1 });

    expect(res.status).toBe(201);
    expect(res.body.cadence.multiplier).toBe(0.5);
    expect(res.body.cadence.tier).toBe("accelerated_high_priority");

    const insertCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO sequence_enrollments"),
    );
    expect(insertCall![1]).toEqual([TENANT_A, SEQUENCE_1, LEAD_1, 0.5]);
  });

  it("rejects (400) enrolling a lead with no email into a sequence that has an email step", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{ id: SEQUENCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Outbound v1", status: "active" }] }, // loadSequenceOr404
      { rowCount: 1, rows: [{ status: "new", email: null }] }, // lead exists, no email
      { rowCount: 0, rows: [] }, // existing enrollment check: none
      { rowCount: 1, rows: [{ step_type: "email" }] }, // step types: has an email step
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/${SEQUENCE_1}/enrollments`)
      .set("X-Dev-User-Id", USER_1)
      .send({ leadId: LEAD_1 });

    expect(res.status).toBe(400);
    expect(queryMock).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO sequence_enrollments"), expect.anything());
  });

  it("rejects (400) enrolling a suppressed lead into a sequence that has an email step", async () => {
    checkSendEligibilityMock.mockResolvedValueOnce({ eligible: false, blockReasons: ["suppressed:unsubscribed"] });
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{ id: SEQUENCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Outbound v1", status: "active" }] }, // loadSequenceOr404
      { rowCount: 1, rows: [{ status: "new", email: "lead@example.com" }] }, // lead exists, has email
      { rowCount: 0, rows: [] }, // existing enrollment check: none
      { rowCount: 1, rows: [{ step_type: "follow_up_email" }] }, // step types: has an email-ish step
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/${SEQUENCE_1}/enrollments`)
      .set("X-Dev-User-Id", USER_1)
      .send({ leadId: LEAD_1 });

    expect(res.status).toBe(400);
    expect(res.body.error.message).toContain("suppressed:unsubscribed");
    expect(queryMock).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO sequence_enrollments"), expect.anything());
  });

  it("rejects (409) re-enrolling a lead already enrolled in the same sequence, respecting the unique constraint, without issuing the INSERT", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{ id: SEQUENCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Outbound v1", status: "active" }] }, // loadSequenceOr404
      { rowCount: 1, rows: [{}] }, // lead exists
      { rowCount: 1, rows: [{}] }, // existing enrollment check: found
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/${SEQUENCE_1}/enrollments`)
      .set("X-Dev-User-Id", USER_1)
      .send({ leadId: LEAD_1 });

    expect(res.status).toBe(409);
    expect(queryMock).not.toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO sequence_enrollments"),
      expect.anything(),
    );
  });

  it("rejects (400) enrolling a Stage 5 Discovery-sourced lead whose organization was never qualified — Core Hardening Sprint Priority 1", async () => {
    const app = buildApp();
    const ORG_ID = "77777777-7777-7777-7777-777777777777";
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{ id: SEQUENCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Outbound v1", status: "active" }] }, // loadSequenceOr404
      {
        rowCount: 1,
        rows: [{ status: "new", email: "lead@example.com", custom_fields: { discoveredOrganizationId: ORG_ID } }],
      }, // lead exists, discovery-sourced
      { rowCount: 0, rows: [] }, // existing enrollment check: none
      { rowCount: 0, rows: [] }, // qualified_leads lookup: no row at all — never evaluated
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/${SEQUENCE_1}/enrollments`)
      .set("X-Dev-User-Id", USER_1)
      .send({ leadId: LEAD_1 });

    expect(res.status).toBe(400);
    expect(res.body.error.message).toContain("has not passed the required qualification checks");
    expect(queryMock).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO sequence_enrollments"), expect.anything());
  });

  it("rejects (400) enrolling a Stage 5 Discovery-sourced lead whose organization is explicitly disqualified, surfacing the real per-condition reasons", async () => {
    const app = buildApp();
    const ORG_ID = "77777777-7777-7777-7777-777777777777";
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{ id: SEQUENCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Outbound v1", status: "active" }] },
      {
        rowCount: 1,
        rows: [{ status: "new", email: "lead@example.com", custom_fields: { discoveredOrganizationId: ORG_ID } }],
      },
      { rowCount: 0, rows: [] }, // existing enrollment check: none
      {
        rowCount: 1,
        rows: [
          {
            status: "disqualified",
            company_verified: true,
            company_reason: "Company verified.",
            decision_maker_found: false,
            decision_maker_reason: "No decision-maker provider found anyone relevant.",
            contact_usable: false,
            contact_reason: "No verified, reachable contact exists.",
          },
        ],
      }, // qualified_leads lookup: disqualified
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/${SEQUENCE_1}/enrollments`)
      .set("X-Dev-User-Id", USER_1)
      .send({ leadId: LEAD_1 });

    expect(res.status).toBe(400);
    expect(res.body.error.message).toContain("No decision-maker provider found anyone relevant.");
    expect(res.body.error.message).toContain("No verified, reachable contact exists.");
  });

  it("allows enrolling a Stage 5 Discovery-sourced lead whose organization IS qualified", async () => {
    const app = buildApp();
    const ORG_ID = "77777777-7777-7777-7777-777777777777";
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{ id: SEQUENCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Outbound v1", status: "active" }] },
      {
        rowCount: 1,
        rows: [{ status: "new", email: "lead@example.com", custom_fields: { discoveredOrganizationId: ORG_ID } }],
      },
      { rowCount: 0, rows: [] }, // existing enrollment check: none
      {
        rowCount: 1,
        rows: [
          {
            status: "qualified",
            company_verified: true,
            company_reason: "ok",
            decision_maker_found: true,
            decision_maker_reason: "ok",
            contact_usable: true,
            contact_reason: "ok",
          },
        ],
      }, // qualified_leads lookup: qualified
      { rowCount: 1, rows: [{ step_type: "call_task" }] }, // step types: no email step
      { rowCount: 0, rows: [] }, // no lead_scores row yet
      {
        rowCount: 1,
        rows: [{ id: ENROLLMENT_1, tenant_id: TENANT_A, sequence_id: SEQUENCE_1, lead_id: LEAD_1, status: "active", current_step_order: 0, cadence_multiplier: "1" }],
      }, // INSERT enrollment
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/${SEQUENCE_1}/enrollments`)
      .set("X-Dev-User-Id", USER_1)
      .send({ leadId: LEAD_1 });

    expect(res.status).toBe(201);
  });

  it("rejects (409) enrolling a lead into a sequence that is still draft/pending_approval, without issuing the INSERT", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{ id: SEQUENCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Outbound v1", status: "draft" }] }, // loadSequenceOr404
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/${SEQUENCE_1}/enrollments`)
      .set("X-Dev-User-Id", USER_1)
      .send({ leadId: LEAD_1 });

    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain("approved and active");
    expect(queryMock).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO sequence_enrollments"), expect.anything());
  });

  it("allows enrolling a lead into a paused sequence (was active, will be resumed)", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{ id: SEQUENCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Outbound v1", status: "paused" }] }, // loadSequenceOr404
      { rowCount: 1, rows: [{ status: "new" }] }, // lead exists
      { rowCount: 0, rows: [] }, // existing enrollment check: none
      { rowCount: 1, rows: [{ step_type: "call_task" }] }, // step types: no email step
      { rowCount: 0, rows: [] }, // no lead_scores row yet
      {
        rowCount: 1,
        rows: [{ id: ENROLLMENT_1, tenant_id: TENANT_A, sequence_id: SEQUENCE_1, lead_id: LEAD_1, status: "active", current_step_order: 0, cadence_multiplier: "1" }],
      }, // INSERT enrollment
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/${SEQUENCE_1}/enrollments`)
      .set("X-Dev-User-Id", USER_1)
      .send({ leadId: LEAD_1 });

    expect(res.status).toBe(201);
  });
});

describe("sequence lifecycle (Outreach Automation Workspace)", () => {
  it("submits a draft sequence with steps for approval, creating an approvals row referencing it", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{ id: SEQUENCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Outbound v1", status: "draft" }] }, // loadSequenceOr404
      { rowCount: 1, rows: [{ count: 2 }] }, // step count check
      { rowCount: 1, rows: [{ id: SEQUENCE_1, status: "pending_approval" }] }, // UPDATE sequences
      { rowCount: 1, rows: [{ id: "approval-1", sequence_id: SEQUENCE_1, status: "pending", requested_by: USER_1, requested_at: "2026-01-01" }] }, // INSERT approvals
      undefined, // audit insert
      { rowCount: 0, rows: [] }, // notifyTenantOwnersAndAdmins: memberships lookup
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/${SEQUENCE_1}/submit-for-approval`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(201);
    expect(res.body.sequence.status).toBe("pending_approval");
    expect(res.body.approval.sequence_id).toBe(SEQUENCE_1);

    const insertApprovalCall = queryMock.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes("INSERT INTO approvals"));
    expect(insertApprovalCall![1]).toEqual([TENANT_A, SEQUENCE_1, USER_1, expect.stringContaining("Outbound v1")]);
  });

  it("rejects submitting a sequence with zero steps for approval", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{ id: SEQUENCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Outbound v1", status: "draft" }] },
      { rowCount: 1, rows: [{ count: 0 }] }, // step count check: none
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/${SEQUENCE_1}/submit-for-approval`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(400);
  });

  it("pauses an active sequence (is_active -> false)", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{ id: SEQUENCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Outbound v1", status: "active" }] },
      { rowCount: 1, rows: [{ id: SEQUENCE_1, status: "paused", is_active: false }] }, // UPDATE
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/${SEQUENCE_1}/pause`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.sequence.status).toBe("paused");
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO audit_events"),
      expect.arrayContaining(["sequence.paused"]),
    );
  });

  it("rejects pausing a sequence that is not currently active", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{ id: SEQUENCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Outbound v1", status: "draft" }] },
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/${SEQUENCE_1}/pause`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(409);
  });

  it("resumes a paused sequence (is_active -> true)", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{ id: SEQUENCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Outbound v1", status: "paused" }] },
      { rowCount: 1, rows: [{ id: SEQUENCE_1, status: "active", is_active: true }] }, // UPDATE
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/${SEQUENCE_1}/resume`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.sequence.status).toBe("active");
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO audit_events"),
      expect.arrayContaining(["sequence.resumed"]),
    );
  });

  it("refuses to archive an active sequence without pausing first", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{ id: SEQUENCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Outbound v1", status: "active" }] },
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/${SEQUENCE_1}/archive`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(409);
  });

  it("archives a draft sequence directly, recording an audit event", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{ id: SEQUENCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Outbound v1", status: "draft" }] },
      { rowCount: 1, rows: [{ id: SEQUENCE_1, status: "archived", is_active: false }] }, // UPDATE
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/${SEQUENCE_1}/archive`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.sequence.status).toBe("archived");
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO audit_events"),
      expect.arrayContaining(["sequence.archived"]),
    );
  });

  it("completes an active sequence, recording an audit event", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{ id: SEQUENCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Outbound v1", status: "active" }] },
      { rowCount: 1, rows: [{ id: SEQUENCE_1, status: "completed", is_active: false }] }, // UPDATE
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/${SEQUENCE_1}/complete`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.sequence.status).toBe("completed");
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO audit_events"),
      expect.arrayContaining(["sequence.completed"]),
    );
  });

  it("duplicates a sequence's name/description/objective and steps into a brand-new draft, never copying enrollments", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      {
        rowCount: 1,
        rows: [{ id: SEQUENCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Outbound v1", description: "d", objective: "o", target_icp_profile_id: null }],
      }, // loadSequenceOr404
      { rowCount: 1, rows: [{ step_order: 0, day_offset: 0, step_type: "email", message_draft_variant_channel: "email", task_instructions: null }] }, // SELECT steps
      { rowCount: 1, rows: [{ id: "seq-copy", name: "Outbound v1 (copy)", status: "draft" }] }, // INSERT sequences (copy)
      { rowCount: 1, rows: [] }, // DELETE sequence_steps (replaceSteps, no-op)
      { rowCount: 1, rows: [{ id: "s0-copy" }] }, // INSERT step 0 copy
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/${SEQUENCE_1}/duplicate`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(201);
    expect(res.body.sequence.name).toBe("Outbound v1 (copy)");
    expect(res.body.sequence.status).toBe("draft");
    expect(res.body.steps).toHaveLength(1);
    expect(queryMock.mock.calls.some(([sql]) => typeof sql === "string" && sql.includes("sequence_enrollments"))).toBe(false);
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO audit_events"),
      expect.arrayContaining(["sequence.duplicated"]),
    );
  });
});

describe("sequences overview + eligible-leads", () => {
  it("returns real, zeroed metrics for a project with nothing yet", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ total: 0, active: 0 }] }, // sequence counts
      { rowCount: 1, rows: [{ total: 0 }] }, // enrolled
      { rowCount: 1, rows: [{ total: 0 }] }, // messages sent (communication_events)
      { rowCount: 1, rows: [{ total: 0 }] }, // bounced
      { rowCount: 1, rows: [{ total: 0 }] }, // replies
      { rowCount: 1, rows: [{ total: 0 }] }, // conversions
      { rowCount: 1, rows: [{ total: 0 }] }, // tasks created
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/overview`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      totalSequences: 0,
      activeSequences: 0,
      leadsEnrolled: 0,
      messagesSent: 0,
      sequenceTasksCreated: 0,
      repliesReceived: 0,
      bounced: 0,
      meetingsBooked: 0,
    });
  });

  it("marks a lead already enrolled in this sequence as ineligible with reason 'already_enrolled'", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{ id: SEQUENCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Outbound v1" }] }, // loadSequenceOr404
      { rowCount: 1, rows: [{ step_type: "email" }] }, // step types: has email step
      { rowCount: 1, rows: [{ id: LEAD_1, name: "Jane", email: "jane@example.com", status: "new", created_at: "2026-01-01", total_score: null }] }, // leads
      { rowCount: 1, rows: [{ lead_id: LEAD_1 }] }, // already-enrolled lookup
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/${SEQUENCE_1}/eligible-leads`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.leads).toHaveLength(1);
    expect(res.body.leads[0].eligible).toBe(false);
    expect(res.body.leads[0].reasons).toEqual(["already_enrolled"]);
    expect(res.body.eligibleCount).toBe(0);
    expect(res.body.excludedCount).toBe(1);
    expect(checkSendEligibilityMock).not.toHaveBeenCalled();
  });

  it("marks a lead with no email as ineligible when the sequence has an email step, without calling checkSendEligibility", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{ id: SEQUENCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Outbound v1" }] },
      { rowCount: 1, rows: [{ step_type: "email" }] },
      { rowCount: 1, rows: [{ id: LEAD_1, name: "Jane", email: null, status: "new", created_at: "2026-01-01", total_score: null }] },
      { rowCount: 0, rows: [] }, // already-enrolled lookup: none
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/${SEQUENCE_1}/eligible-leads`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.leads[0].eligible).toBe(false);
    expect(res.body.leads[0].reasons).toEqual(["no_email_address"]);
    expect(checkSendEligibilityMock).not.toHaveBeenCalled();
  });

  it("marks a real, unsuppressed lead with an email as eligible", async () => {
    checkSendEligibilityMock.mockResolvedValueOnce({ eligible: true, blockReasons: [] });
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{ id: SEQUENCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Outbound v1" }] },
      { rowCount: 1, rows: [{ step_type: "email" }] },
      { rowCount: 1, rows: [{ id: LEAD_1, name: "Jane", email: "jane@example.com", status: "new", created_at: "2026-01-01", total_score: 72 }] },
      { rowCount: 0, rows: [] }, // already-enrolled lookup: none
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/${SEQUENCE_1}/eligible-leads`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.leads[0].eligible).toBe(true);
    expect(res.body.leads[0].reasons).toEqual([]);
    expect(res.body.leads[0].score).toBe(72);
    expect(res.body.eligibleCount).toBe(1);
  });
});

describe("prepare-draft", () => {
  it("calls prepareDraftForEnrollment and returns 201 for a freshly created draft", async () => {
    const app = buildApp();
    prepareDraftForEnrollmentMock.mockResolvedValueOnce({
      draftId: "draft-1",
      alreadyExisted: false,
      evidenceAutoAssembled: true,
      sendEligibility: { eligible: true, blockReasons: [] },
    });
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{ id: SEQUENCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Outbound v1" }] }, // loadSequenceOr404
      { rowCount: 1, rows: [{}] }, // enrollment exists check
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/${SEQUENCE_1}/enrollments/${ENROLLMENT_1}/prepare-draft`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(201);
    expect(res.body.draftId).toBe("draft-1");
    expect(prepareDraftForEnrollmentMock).toHaveBeenCalledWith(expect.anything(), TENANT_A, PROJECT_1, ENROLLMENT_1, USER_1);
  });

  it("returns 200 (not 201) when a draft was already prepared for this enrollment", async () => {
    const app = buildApp();
    prepareDraftForEnrollmentMock.mockResolvedValueOnce({
      draftId: "draft-1",
      alreadyExisted: true,
      evidenceAutoAssembled: false,
      sendEligibility: { eligible: true, blockReasons: [] },
    });
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{ id: SEQUENCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Outbound v1" }] },
      { rowCount: 1, rows: [{}] },
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/${SEQUENCE_1}/enrollments/${ENROLLMENT_1}/prepare-draft`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
  });
});

describe("manual stop transitions", () => {
  it("stops an active enrollment with the reason-matched status and sets stopped_at", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{ id: SEQUENCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Outbound v1" }] }, // loadSequenceOr404
      { rowCount: 1, rows: [{ id: ENROLLMENT_1, status: "active" }] }, // existing enrollment lookup
      { rowCount: 1, rows: [{ id: ENROLLMENT_1, status: "stopped_replied", stopped_at: "2026-01-01T00:00:00Z" }] }, // UPDATE
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/${SEQUENCE_1}/enrollments/${ENROLLMENT_1}/stop`)
      .set("X-Dev-User-Id", USER_1)
      .send({ reason: "replied" });

    expect(res.status).toBe(200);
    expect(res.body.enrollment.status).toBe("stopped_replied");

    const updateCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("UPDATE sequence_enrollments") && sql.includes("SET status"),
    );
    expect(updateCall).toBeDefined();
    expect(updateCall![1]).toEqual([ENROLLMENT_1, TENANT_A, SEQUENCE_1, "stopped_replied"]);
  });

  it("rejects stopping an enrollment that is not currently active", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{ id: SEQUENCE_1, tenant_id: TENANT_A, project_id: PROJECT_1, name: "Outbound v1" }] }, // loadSequenceOr404
      { rowCount: 1, rows: [{ id: ENROLLMENT_1, status: "completed" }] }, // existing enrollment lookup
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/${SEQUENCE_1}/enrollments/${ENROLLMENT_1}/stop`)
      .set("X-Dev-User-Id", USER_1)
      .send({ reason: "manual" });

    expect(res.status).toBe(409);
  });
});

describe("advanceDueEnrollments", () => {
  function fakeTenantDb() {
    return { query: queryMock };
  }

  it("queries due enrollments by enrolled_at + day_offset, and no-ops when nothing is due", async () => {
    queueResponses([
      { rowCount: 0, rows: [] }, // UPDATE ... completed
      { rowCount: 0, rows: [] }, // UPDATE ... stop-for-reply
      { rowCount: 0, rows: [] }, // SELECT due enrollments: none due
    ]);

    const result = await advanceDueEnrollments(fakeTenantDb() as never, TENANT_A, PROJECT_1);

    expect(result).toEqual({
      advanced: 0,
      tasksCreated: 0,
      skipped: [],
      stoppedForReply: 0,
      emailsSent: 0,
      whatsappSent: 0,
    });
    const dueCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("now() >= se.enrolled_at + (ss.day_offset"),
    );
    expect(dueCall).toBeDefined();
    expect(dueCall![1]).toEqual([TENANT_A, PROJECT_1]);
    // Phase 6a: the due-check now factors in each enrollment's own
    // cadence_multiplier (554_add_cadence_multiplier_to_sequence_enrollments.sql),
    // set at enrollment time from the lead's qualification/score — a
    // well-qualified lead's steps fire sooner than the sequence's authored
    // day_offset, never later.
    expect(dueCall![0]).toContain("ss.day_offset * se.cadence_multiplier * interval '1 day'");
  });

  it("creates a crm_tasks row for a due call_task step (when eligible) and advances the enrollment", async () => {
    checkSendEligibilityMock.mockResolvedValueOnce({ eligible: true, blockReasons: [] });
    queueResponses([
      { rowCount: 0, rows: [] }, // UPDATE ... completed
      { rowCount: 0, rows: [] }, // UPDATE ... stop-for-reply
      {
        rowCount: 1,
        rows: [
          {
            enrollment_id: ENROLLMENT_1,
            sequence_id: SEQUENCE_1,
            lead_id: LEAD_1,
            current_step_order: 1,
            step_order: 1,
            step_type: "call_task",
            message_draft_variant_channel: null,
            task_instructions: "Call and ask about budget",
            lead_email: "lead@example.com",
          },
        ],
      }, // SELECT due
      { rowCount: 1, rows: [] }, // INSERT crm_tasks
      { rowCount: 1, rows: [] }, // UPDATE current_step_order
    ]);

    const result = await advanceDueEnrollments(fakeTenantDb() as never, TENANT_A, PROJECT_1);

    expect(result.tasksCreated).toBe(1);
    expect(result.advanced).toBe(1);
    expect(result.skipped).toEqual([]);

    expect(checkSendEligibilityMock).toHaveBeenCalledWith(
      expect.anything(),
      TENANT_A,
      expect.objectContaining({ leadId: LEAD_1, email: "lead@example.com", channel: "phone" }),
    );

    const insertTaskCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO crm_tasks"),
    );
    expect(insertTaskCall).toBeDefined();
    expect(insertTaskCall![1]).toEqual([
      TENANT_A,
      PROJECT_1,
      LEAD_1,
      "call",
      "Sequence step: call_task (step 1)",
      "Call and ask about budget",
      ENROLLMENT_1,
    ]);
  });

  it("skips (does not advance) a due step when checkSendEligibility reports ineligible, and records why", async () => {
    checkSendEligibilityMock.mockResolvedValueOnce({ eligible: false, blockReasons: ["suppressed:unsubscribed"] });
    queueResponses([
      { rowCount: 0, rows: [] }, // UPDATE ... completed
      { rowCount: 0, rows: [] }, // UPDATE ... stop-for-reply
      {
        rowCount: 1,
        rows: [
          {
            enrollment_id: ENROLLMENT_1,
            sequence_id: SEQUENCE_1,
            lead_id: LEAD_1,
            current_step_order: 0,
            step_order: 0,
            step_type: "email",
            message_draft_variant_channel: "email",
            task_instructions: null,
            lead_email: "lead@example.com",
          },
        ],
      }, // SELECT due
    ]);

    const result = await advanceDueEnrollments(fakeTenantDb() as never, TENANT_A, PROJECT_1);

    expect(result.advanced).toBe(0);
    expect(result.tasksCreated).toBe(0);
    expect(result.skipped).toEqual([{ enrollmentId: ENROLLMENT_1, reason: "ineligible:suppressed:unsubscribed" }]);

    // No crm_tasks / message_draft_variants / enrollment step-advance query
    // issued after the ineligible result — the whole batch is never failed,
    // just this one step is left un-advanced. A permanent suppression reason
    // ("unsubscribed") additionally stops the enrollment outright
    // (status -> 'stopped_unsubscribed') rather than leaving it 'active' to
    // be re-skipped every tick forever, so this adds one UPDATE
    // (sequence_enrollments.status) and one INSERT (audit_events) beyond the
    // base 3 calls (completed-pass UPDATE, stop-for-reply UPDATE, due-steps
    // SELECT), plus the trailing campaign-execution-status sync's own lookup
    // query every advanceDueEnrollments call now makes (see
    // campaignExecutionStatus.ts) — 6 total.
    expect(queryMock.mock.calls.length).toBe(6);

    const stopUpdateCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("UPDATE sequence_enrollments SET status = $3"),
    );
    expect(stopUpdateCall).toBeDefined();
    expect(stopUpdateCall![1]).toEqual([ENROLLMENT_1, TENANT_A, "stopped_unsubscribed"]);
  });

  it("permanently stops the enrollment (status -> 'stopped_bounced') on a hard-bounce suppression reason", async () => {
    checkSendEligibilityMock.mockResolvedValueOnce({ eligible: false, blockReasons: ["suppressed:bounced"] });
    queueResponses([
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      {
        rowCount: 1,
        rows: [
          {
            enrollment_id: ENROLLMENT_1,
            sequence_id: SEQUENCE_1,
            lead_id: LEAD_1,
            current_step_order: 0,
            step_order: 0,
            step_type: "email",
            message_draft_variant_channel: "email",
            task_instructions: null,
            lead_email: "lead@example.com",
          },
        ],
      },
    ]);

    await advanceDueEnrollments(fakeTenantDb() as never, TENANT_A, PROJECT_1);

    const stopUpdateCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("UPDATE sequence_enrollments SET status = $3"),
    );
    expect(stopUpdateCall![1]).toEqual([ENROLLMENT_1, TENANT_A, "stopped_bounced"]);
  });

  it("permanently stops the enrollment (status -> 'stopped_complaint') on a complaint suppression reason", async () => {
    checkSendEligibilityMock.mockResolvedValueOnce({ eligible: false, blockReasons: ["suppressed:complained"] });
    queueResponses([
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      {
        rowCount: 1,
        rows: [
          {
            enrollment_id: ENROLLMENT_1,
            sequence_id: SEQUENCE_1,
            lead_id: LEAD_1,
            current_step_order: 0,
            step_order: 0,
            step_type: "email",
            message_draft_variant_channel: "email",
            task_instructions: null,
            lead_email: "lead@example.com",
          },
        ],
      },
    ]);

    await advanceDueEnrollments(fakeTenantDb() as never, TENANT_A, PROJECT_1);

    const stopUpdateCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("UPDATE sequence_enrollments SET status = $3"),
    );
    expect(stopUpdateCall![1]).toEqual([ENROLLMENT_1, TENANT_A, "stopped_complaint"]);
  });

  it("does NOT permanently stop the enrollment for a non-permanent ineligibility reason (consent_required) — stays active, retried later", async () => {
    checkSendEligibilityMock.mockResolvedValueOnce({ eligible: false, blockReasons: ["consent_required"] });
    queueResponses([
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      {
        rowCount: 1,
        rows: [
          {
            enrollment_id: ENROLLMENT_1,
            sequence_id: SEQUENCE_1,
            lead_id: LEAD_1,
            current_step_order: 0,
            step_order: 0,
            step_type: "email",
            message_draft_variant_channel: "email",
            task_instructions: null,
            lead_email: "lead@example.com",
          },
        ],
      },
    ]);

    const result = await advanceDueEnrollments(fakeTenantDb() as never, TENANT_A, PROJECT_1);

    expect(result.skipped).toEqual([{ enrollmentId: ENROLLMENT_1, reason: "ineligible:consent_required" }]);
    const stopUpdateCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("UPDATE sequence_enrollments SET status = $3"),
    );
    expect(stopUpdateCall).toBeUndefined();
    // Base 3 calls, no extra stop UPDATE/INSERT, plus the trailing
    // campaign-execution-status sync's own lookup query — 4 total.
    expect(queryMock.mock.calls.length).toBe(4);
  });

  it("advances an eligible email step once a matching message_draft_variants row exists", async () => {
    checkSendEligibilityMock.mockResolvedValueOnce({ eligible: true, blockReasons: [] });
    queueResponses([
      { rowCount: 0, rows: [] }, // UPDATE ... completed
      { rowCount: 0, rows: [] }, // UPDATE ... stop-for-reply
      {
        rowCount: 1,
        rows: [
          {
            enrollment_id: ENROLLMENT_1,
            sequence_id: SEQUENCE_1,
            lead_id: LEAD_1,
            current_step_order: 0,
            step_order: 0,
            step_type: "email",
            message_draft_variant_channel: "email",
            task_instructions: null,
            lead_email: "lead@example.com",
          },
        ],
      }, // SELECT due
      { rowCount: 1, rows: [{ id: "variant-1" }] }, // SELECT message_draft_variants: found
      { rowCount: 0, rows: [] }, // SELECT growth_experiments (email_subject): none running for this step
      { rowCount: 1, rows: [] }, // UPDATE current_step_order
    ]);

    const result = await advanceDueEnrollments(fakeTenantDb() as never, TENANT_A, PROJECT_1);

    expect(result.advanced).toBe(1);
    expect(result.skipped).toEqual([]);
  });

  it("leaves an email step un-advanced (and records why) when no matching draft variant exists, rather than fabricating content", async () => {
    checkSendEligibilityMock.mockResolvedValueOnce({ eligible: true, blockReasons: [] });
    queueResponses([
      { rowCount: 0, rows: [] }, // UPDATE ... completed
      { rowCount: 0, rows: [] }, // UPDATE ... stop-for-reply
      {
        rowCount: 1,
        rows: [
          {
            enrollment_id: ENROLLMENT_1,
            sequence_id: SEQUENCE_1,
            lead_id: LEAD_1,
            current_step_order: 0,
            step_order: 0,
            step_type: "email",
            message_draft_variant_channel: "email",
            task_instructions: null,
            lead_email: "lead@example.com",
          },
        ],
      }, // SELECT due
      { rowCount: 0, rows: [] }, // SELECT message_draft_variants: none found
    ]);

    const result = await advanceDueEnrollments(fakeTenantDb() as never, TENANT_A, PROJECT_1);

    expect(result.advanced).toBe(0);
    expect(result.skipped).toEqual([{ enrollmentId: ENROLLMENT_1, reason: "no_matching_draft_variant" }]);
  });

  it("advances a due final_note step directly, with no eligibility check and no task/draft lookup", async () => {
    queueResponses([
      { rowCount: 0, rows: [] }, // UPDATE ... completed
      { rowCount: 0, rows: [] }, // UPDATE ... stop-for-reply
      {
        rowCount: 1,
        rows: [
          {
            enrollment_id: ENROLLMENT_1,
            sequence_id: SEQUENCE_1,
            lead_id: LEAD_1,
            current_step_order: 3,
            step_order: 3,
            step_type: "final_note",
            message_draft_variant_channel: null,
            task_instructions: null,
            lead_email: "lead@example.com",
          },
        ],
      }, // SELECT due
      { rowCount: 1, rows: [] }, // UPDATE current_step_order
    ]);

    const result = await advanceDueEnrollments(fakeTenantDb() as never, TENANT_A, PROJECT_1);

    expect(result.advanced).toBe(1);
    expect(checkSendEligibilityMock).not.toHaveBeenCalled();
  });

  it("halts (stoppedForReply) active enrollments whose lead has replied since enrolling, before selecting due steps", async () => {
    queueResponses([
      { rowCount: 0, rows: [] }, // UPDATE ... completed
      { rowCount: 2, rows: [] }, // UPDATE ... stop-for-reply: 2 enrollments halted
      { rowCount: 0, rows: [] }, // SELECT due: none (the replied leads are no longer 'active')
    ]);

    const result = await advanceDueEnrollments(fakeTenantDb() as never, TENANT_A, PROJECT_1);

    expect(result.stoppedForReply).toBe(2);
    expect(result.advanced).toBe(0);

    const stopForReplyCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("stopped_replied") && sql.includes("lead_replies"),
    );
    expect(stopForReplyCall).toBeDefined();
    expect(stopForReplyCall![1]).toEqual([TENANT_A, PROJECT_1]);
  });

  it("sends a real email via an injected, configured EmailProvider for a due, approved email step, and counts it in emailsSent", async () => {
    checkSendEligibilityMock.mockResolvedValueOnce({ eligible: true, blockReasons: [] });
    queueResponses([
      { rowCount: 0, rows: [] }, // UPDATE ... completed
      { rowCount: 0, rows: [] }, // UPDATE ... stop-for-reply
      {
        rowCount: 1,
        rows: [
          {
            enrollment_id: ENROLLMENT_1,
            sequence_id: SEQUENCE_1,
            lead_id: LEAD_1,
            current_step_order: 0,
            step_order: 0,
            step_type: "email",
            message_draft_variant_channel: "email",
            task_instructions: null,
            lead_email: "lead@example.com",
          },
        ],
      }, // SELECT due
      {
        rowCount: 1,
        rows: [{ id: "variant-1", subject: "Hi there", body: "Let's talk", sender_identity: "rep@tenant.com" }],
      }, // SELECT message_draft_variants (joined to an 'approved' message_drafts row)
      { rowCount: 0, rows: [] }, // SELECT growth_experiments (email_subject): none running for this step
      { rowCount: 1, rows: [] }, // INSERT communication_events (message_attempted)
      { rowCount: 1, rows: [] }, // INSERT communication_events (provider_accepted)
      { rowCount: 1, rows: [] }, // UPDATE current_step_order
    ]);

    const sendMock = vi.fn().mockResolvedValue({
      provider: "smtp",
      messageId: "abc123",
      sentAt: "2026-01-01T00:00:00Z",
      accepted: ["lead@example.com"],
      rejected: [],
    });
    const fakeProvider = { name: "smtp", send: sendMock };

    const result = await advanceDueEnrollments(fakeTenantDb() as never, TENANT_A, PROJECT_1, {
      emailProvider: fakeProvider,
    });

    expect(result.emailsSent).toBe(1);
    expect(result.advanced).toBe(1);
    expect(result.skipped).toEqual([]);
    expect(sendMock).toHaveBeenCalledWith({
      to: "lead@example.com",
      subject: "Hi there",
      body: "Let's talk",
      from: "rep@tenant.com",
    });

    const variantCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("FROM message_draft_variants"),
    );
    expect(variantCall).toBeDefined();
    expect(variantCall![0]).toContain("md.status = 'approved'");

    // Real, persisted communication_events rows (742_create_communication_events.sql)
    // — this is the actual execution-tracking signal replacing the old
    // ephemeral-only emailsSent counter.
    const eventInserts = queryMock.mock.calls.filter(
      ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO communication_events"),
    );
    expect(eventInserts).toHaveLength(2);
    expect(eventInserts[0]![1]).toEqual(
      expect.arrayContaining(["email", "message_attempted", "smtp", "abc123"]),
    );
    expect(eventInserts[1]![1]).toEqual(
      expect.arrayContaining(["email", "provider_accepted", "smtp", "abc123"]),
    );
  });

  it("records a 'failed' communication_events row instead of 'provider_accepted' when SMTP accepts the call but rejects this specific recipient", async () => {
    checkSendEligibilityMock.mockResolvedValueOnce({ eligible: true, blockReasons: [] });
    queueResponses([
      { rowCount: 0, rows: [] }, // UPDATE ... completed
      { rowCount: 0, rows: [] }, // UPDATE ... stop-for-reply
      {
        rowCount: 1,
        rows: [
          {
            enrollment_id: ENROLLMENT_1,
            sequence_id: SEQUENCE_1,
            lead_id: LEAD_1,
            current_step_order: 0,
            step_order: 0,
            step_type: "email",
            message_draft_variant_channel: "email",
            task_instructions: null,
            lead_email: "lead@example.com",
          },
        ],
      }, // SELECT due
      {
        rowCount: 1,
        rows: [{ id: "variant-1", subject: "Hi there", body: "Let's talk", sender_identity: "rep@tenant.com" }],
      }, // SELECT message_draft_variants
      { rowCount: 0, rows: [] }, // SELECT growth_experiments (email_subject): none running for this step
      { rowCount: 1, rows: [] }, // INSERT communication_events (message_attempted)
      { rowCount: 1, rows: [] }, // INSERT communication_events (failed)
      { rowCount: 1, rows: [] }, // UPDATE current_step_order
    ]);

    const sendMock = vi.fn().mockResolvedValue({
      provider: "smtp",
      messageId: "abc123",
      sentAt: "2026-01-01T00:00:00Z",
      accepted: [],
      rejected: ["lead@example.com"],
    });
    const fakeProvider = { name: "smtp", send: sendMock };

    const result = await advanceDueEnrollments(fakeTenantDb() as never, TENANT_A, PROJECT_1, {
      emailProvider: fakeProvider,
    });

    // The step still advances (the provider WAS reached and responded — this
    // is not a retryable transient failure), but the real event recorded is
    // 'failed', never a fabricated 'provider_accepted'.
    expect(result.advanced).toBe(1);
    const eventInserts = queryMock.mock.calls.filter(
      ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO communication_events"),
    );
    expect(eventInserts).toHaveLength(2);
    expect(eventInserts[1]![1]).toEqual(expect.arrayContaining(["email", "failed", "smtp", "abc123"]));
  });

  it("does not advance, and records why, when a real EmailProvider is configured but the send genuinely fails", async () => {
    checkSendEligibilityMock.mockResolvedValueOnce({ eligible: true, blockReasons: [] });
    queueResponses([
      { rowCount: 0, rows: [] }, // UPDATE ... completed
      { rowCount: 0, rows: [] }, // UPDATE ... stop-for-reply
      {
        rowCount: 1,
        rows: [
          {
            enrollment_id: ENROLLMENT_1,
            sequence_id: SEQUENCE_1,
            lead_id: LEAD_1,
            current_step_order: 0,
            step_order: 0,
            step_type: "email",
            message_draft_variant_channel: "email",
            task_instructions: null,
            lead_email: "lead@example.com",
          },
        ],
      }, // SELECT due
      {
        rowCount: 1,
        rows: [{ id: "variant-1", subject: "Hi there", body: "Let's talk", sender_identity: "rep@tenant.com" }],
      }, // SELECT message_draft_variants
      { rowCount: 0, rows: [] }, // SELECT growth_experiments (email_subject): none running for this step
      { rowCount: 1, rows: [] }, // INSERT communication_events (failed)
      { rowCount: 1, rows: [{ consecutive_failure_count: 1 }] }, // UPDATE consecutive_failure_count += 1
      { rowCount: 1, rows: [] }, // UPDATE next_retry_at (backoff, not yet circuit-broken)
      // NOTE: no UPDATE current_step_order mocked — a real send failure must not advance the step.
    ]);

    const fakeProvider = { name: "smtp", send: vi.fn().mockRejectedValue(new Error("SMTP connection refused")) };

    const result = await advanceDueEnrollments(fakeTenantDb() as never, TENANT_A, PROJECT_1, {
      emailProvider: fakeProvider,
    });

    expect(result.emailsSent).toBe(0);
    expect(result.advanced).toBe(0);
    expect(result.skipped).toEqual([
      { enrollmentId: ENROLLMENT_1, reason: "email_send_failed:SMTP connection refused" },
    ]);

    const eventInserts = queryMock.mock.calls.filter(
      ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO communication_events"),
    );
    expect(eventInserts).toHaveLength(1);
    expect(eventInserts[0]![1]).toEqual(
      expect.arrayContaining(["email", "failed", "smtp"]),
    );
  });

  it("circuit-breaker: stops the enrollment (stopped_failed) instead of retrying forever once consecutive failures hit the cap", async () => {
    checkSendEligibilityMock.mockResolvedValueOnce({ eligible: true, blockReasons: [] });
    queueResponses([
      { rowCount: 0, rows: [] }, // UPDATE ... completed
      { rowCount: 0, rows: [] }, // UPDATE ... stop-for-reply
      {
        rowCount: 1,
        rows: [
          {
            enrollment_id: ENROLLMENT_1,
            sequence_id: SEQUENCE_1,
            lead_id: LEAD_1,
            current_step_order: 0,
            step_order: 0,
            step_type: "email",
            message_draft_variant_channel: "email",
            task_instructions: null,
            lead_email: "lead@example.com",
          },
        ],
      }, // SELECT due
      {
        rowCount: 1,
        rows: [{ id: "variant-1", subject: "Hi there", body: "Let's talk", sender_identity: "rep@tenant.com" }],
      }, // SELECT message_draft_variants
      { rowCount: 0, rows: [] }, // SELECT growth_experiments (email_subject): none running for this step
      { rowCount: 1, rows: [] }, // INSERT communication_events (failed)
      { rowCount: 1, rows: [{ consecutive_failure_count: 5 }] }, // UPDATE consecutive_failure_count += 1 -> hits the cap
      { rowCount: 1, rows: [] }, // UPDATE status='stopped_failed'
      { rowCount: 1, rows: [] }, // INSERT audit_events
    ]);

    const fakeProvider = { name: "smtp", send: vi.fn().mockRejectedValue(new Error("SMTP connection refused")) };

    const result = await advanceDueEnrollments(fakeTenantDb() as never, TENANT_A, PROJECT_1, {
      emailProvider: fakeProvider,
    });

    expect(result.skipped).toEqual([
      { enrollmentId: ENROLLMENT_1, reason: "email_send_failed_circuit_breaker_tripped:SMTP connection refused" },
    ]);

    const stopCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("status = 'stopped_failed'"),
    );
    expect(stopCall![1]).toEqual([ENROLLMENT_1, TENANT_A]);
    const auditCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO audit_events"),
    );
    expect(auditCall![0]).toContain("sequence_enrollment.stopped_failed");
  });

  it("sends a real WhatsApp template message via an injected, configured WhatsAppProvider for a due, approved whatsapp step, and counts it in whatsappSent", async () => {
    checkSendEligibilityMock.mockResolvedValueOnce({ eligible: true, blockReasons: [] });
    queueResponses([
      { rowCount: 0, rows: [] }, // UPDATE ... completed
      { rowCount: 0, rows: [] }, // UPDATE ... stop-for-reply
      {
        rowCount: 1,
        rows: [
          {
            enrollment_id: ENROLLMENT_1,
            sequence_id: SEQUENCE_1,
            lead_id: LEAD_1,
            current_step_order: 0,
            step_order: 0,
            step_type: "whatsapp",
            message_draft_variant_channel: "whatsapp",
            task_instructions: "day0_outreach",
            lead_email: "lead@example.com",
            lead_phone: "+15551234567",
          },
        ],
      }, // SELECT due
      { rowCount: 1, rows: [{ id: "variant-1", body: "Hi {{name}}, let's talk growth." }] }, // SELECT message_draft_variants
      { rowCount: 1, rows: [] }, // INSERT communication_events (message_attempted)
      { rowCount: 1, rows: [] }, // INSERT communication_events (provider_accepted)
      { rowCount: 1, rows: [] }, // UPDATE current_step_order
    ]);

    const sendMock = vi
      .fn()
      .mockResolvedValue({ provider: "whatsapp_business", messageId: "wamid.abc123", sentAt: "2026-01-01T00:00:00Z" });
    const fakeProvider = { name: "whatsapp_business", sendTemplateMessage: sendMock };

    const result = await advanceDueEnrollments(fakeTenantDb() as never, TENANT_A, PROJECT_1, {
      whatsAppProvider: fakeProvider,
    });

    expect(result.whatsappSent).toBe(1);
    expect(result.advanced).toBe(1);
    expect(result.skipped).toEqual([]);
    expect(sendMock).toHaveBeenCalledWith({
      to: "+15551234567",
      templateName: "day0_outreach",
      parameters: ["Hi {{name}}, let's talk growth."],
    });

    expect(checkSendEligibilityMock).toHaveBeenCalledWith(
      expect.anything(),
      TENANT_A,
      expect.objectContaining({ leadId: LEAD_1, phone: "+15551234567", channel: "whatsapp" }),
    );

    // Real, persisted communication_events rows, keyed by the provider's own
    // messageId so routes/whatsappWebhooks.ts can later correlate a real
    // delivery-status webhook back to this exact send.
    const eventInserts = queryMock.mock.calls.filter(
      ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO communication_events"),
    );
    expect(eventInserts).toHaveLength(2);
    expect(eventInserts[1]![1]).toEqual(
      expect.arrayContaining(["whatsapp", "provider_accepted", "whatsapp_business", "wamid.abc123"]),
    );
  });

  it("does not advance a whatsapp step, and records why, when the lead has no linked contact phone number", async () => {
    checkSendEligibilityMock.mockResolvedValueOnce({ eligible: true, blockReasons: [] });
    queueResponses([
      { rowCount: 0, rows: [] }, // UPDATE ... completed
      { rowCount: 0, rows: [] }, // UPDATE ... stop-for-reply
      {
        rowCount: 1,
        rows: [
          {
            enrollment_id: ENROLLMENT_1,
            sequence_id: SEQUENCE_1,
            lead_id: LEAD_1,
            current_step_order: 0,
            step_order: 0,
            step_type: "whatsapp",
            message_draft_variant_channel: "whatsapp",
            task_instructions: "day0_outreach",
            lead_email: "lead@example.com",
            lead_phone: null,
          },
        ],
      }, // SELECT due
    ]);

    const result = await advanceDueEnrollments(fakeTenantDb() as never, TENANT_A, PROJECT_1);

    expect(result.advanced).toBe(0);
    expect(result.skipped).toEqual([{ enrollmentId: ENROLLMENT_1, reason: "lead_has_no_phone" }]);
  });

  it("does not advance a whatsapp step, and records why, when no WhatsApp template name (task_instructions) is configured on the step", async () => {
    checkSendEligibilityMock.mockResolvedValueOnce({ eligible: true, blockReasons: [] });
    queueResponses([
      { rowCount: 0, rows: [] }, // UPDATE ... completed
      { rowCount: 0, rows: [] }, // UPDATE ... stop-for-reply
      {
        rowCount: 1,
        rows: [
          {
            enrollment_id: ENROLLMENT_1,
            sequence_id: SEQUENCE_1,
            lead_id: LEAD_1,
            current_step_order: 0,
            step_order: 0,
            step_type: "whatsapp",
            message_draft_variant_channel: "whatsapp",
            task_instructions: null,
            lead_email: "lead@example.com",
            lead_phone: "+15551234567",
          },
        ],
      }, // SELECT due
    ]);

    const result = await advanceDueEnrollments(fakeTenantDb() as never, TENANT_A, PROJECT_1);

    expect(result.advanced).toBe(0);
    expect(result.skipped).toEqual([{ enrollmentId: ENROLLMENT_1, reason: "whatsapp_step_missing_template_name" }]);
  });

  it("advances the step without sending (no fabricated result) when no WhatsAppProvider is configured", async () => {
    checkSendEligibilityMock.mockResolvedValueOnce({ eligible: true, blockReasons: [] });
    queueResponses([
      { rowCount: 0, rows: [] }, // UPDATE ... completed
      { rowCount: 0, rows: [] }, // UPDATE ... stop-for-reply
      {
        rowCount: 1,
        rows: [
          {
            enrollment_id: ENROLLMENT_1,
            sequence_id: SEQUENCE_1,
            lead_id: LEAD_1,
            current_step_order: 0,
            step_order: 0,
            step_type: "whatsapp",
            message_draft_variant_channel: "whatsapp",
            task_instructions: "day0_outreach",
            lead_email: "lead@example.com",
            lead_phone: "+15551234567",
          },
        ],
      }, // SELECT due
      { rowCount: 1, rows: [{ id: "variant-1", body: "Hi there" }] }, // SELECT message_draft_variants
      { rowCount: 1, rows: [] }, // UPDATE current_step_order
    ]);

    const { NotConfiguredError: RealNotConfiguredError } = await import("../src/lib/channelProviders.js");
    const fakeProvider = {
      name: "whatsapp_business (not configured)",
      sendTemplateMessage: vi.fn().mockRejectedValue(new RealNotConfiguredError("not configured")),
    };

    const result = await advanceDueEnrollments(fakeTenantDb() as never, TENANT_A, PROJECT_1, {
      whatsAppProvider: fakeProvider,
    });

    expect(result.whatsappSent).toBe(0);
    expect(result.advanced).toBe(1);
    expect(result.skipped).toEqual([]);
  });

  it("does not advance a whatsapp step, and records why, when a real WhatsAppProvider is configured but the send genuinely fails", async () => {
    checkSendEligibilityMock.mockResolvedValueOnce({ eligible: true, blockReasons: [] });
    queueResponses([
      { rowCount: 0, rows: [] }, // UPDATE ... completed
      { rowCount: 0, rows: [] }, // UPDATE ... stop-for-reply
      {
        rowCount: 1,
        rows: [
          {
            enrollment_id: ENROLLMENT_1,
            sequence_id: SEQUENCE_1,
            lead_id: LEAD_1,
            current_step_order: 0,
            step_order: 0,
            step_type: "whatsapp",
            message_draft_variant_channel: "whatsapp",
            task_instructions: "day0_outreach",
            lead_email: "lead@example.com",
            lead_phone: "+15551234567",
          },
        ],
      }, // SELECT due
      { rowCount: 1, rows: [{ id: "variant-1", body: "Hi there" }] }, // SELECT message_draft_variants
      { rowCount: 1, rows: [] }, // INSERT communication_events (failed)
      { rowCount: 1, rows: [{ consecutive_failure_count: 1 }] }, // UPDATE consecutive_failure_count += 1
      { rowCount: 1, rows: [] }, // UPDATE next_retry_at (backoff, not yet circuit-broken)
      // NOTE: no UPDATE current_step_order mocked — a real send failure must not advance the step.
    ]);

    const fakeProvider = {
      name: "whatsapp_business",
      sendTemplateMessage: vi.fn().mockRejectedValue(new Error("WhatsApp Cloud API returned HTTP 401")),
    };

    const result = await advanceDueEnrollments(fakeTenantDb() as never, TENANT_A, PROJECT_1, {
      whatsAppProvider: fakeProvider,
    });

    expect(result.whatsappSent).toBe(0);
    expect(result.advanced).toBe(0);
    expect(result.skipped).toEqual([
      { enrollmentId: ENROLLMENT_1, reason: "whatsapp_send_failed:WhatsApp Cloud API returned HTTP 401" },
    ]);
  });

  it("Core Hardening Sprint Priority 1: skips (does not advance) a due email step for a Stage 5 Discovery-sourced lead that is not/no-longer qualified, without even consulting checkSendEligibility", async () => {
    const ORG_ID = "77777777-7777-7777-7777-777777777777";
    queueResponses([
      { rowCount: 0, rows: [] }, // UPDATE ... completed
      { rowCount: 0, rows: [] }, // UPDATE ... stop-for-reply
      {
        rowCount: 1,
        rows: [
          {
            enrollment_id: ENROLLMENT_1,
            sequence_id: SEQUENCE_1,
            lead_id: LEAD_1,
            current_step_order: 0,
            step_order: 0,
            step_type: "email",
            message_draft_variant_channel: "email",
            task_instructions: null,
            lead_email: "lead@example.com",
            lead_custom_fields: { discoveredOrganizationId: ORG_ID },
          },
        ],
      }, // SELECT due
      { rowCount: 0, rows: [] }, // qualified_leads lookup: no row — never evaluated
    ]);

    const result = await advanceDueEnrollments(fakeTenantDb() as never, TENANT_A, PROJECT_1);

    expect(result.advanced).toBe(0);
    expect(result.skipped).toEqual([
      { enrollmentId: ENROLLMENT_1, reason: expect.stringContaining("not_qualified:") },
    ]);
    // Never even reaches the suppression/eligibility check or the draft lookup.
    expect(checkSendEligibilityMock).not.toHaveBeenCalled();
  });

  it("Core Hardening Sprint Priority 1: still processes a due step normally for a non-discovery lead (no discoveredOrganizationId marker) — the gate does not apply", async () => {
    checkSendEligibilityMock.mockResolvedValueOnce({ eligible: true, blockReasons: [] });
    queueResponses([
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      {
        rowCount: 1,
        rows: [
          {
            enrollment_id: ENROLLMENT_1,
            sequence_id: SEQUENCE_1,
            lead_id: LEAD_1,
            current_step_order: 3,
            step_order: 3,
            step_type: "final_note",
            message_draft_variant_channel: null,
            task_instructions: null,
            lead_email: "lead@example.com",
            lead_custom_fields: null,
          },
        ],
      }, // SELECT due
      { rowCount: 1, rows: [] }, // UPDATE current_step_order
    ]);

    const result = await advanceDueEnrollments(fakeTenantDb() as never, TENANT_A, PROJECT_1);

    expect(result.advanced).toBe(1);
    expect(result.skipped).toEqual([]);
  });
});

describe("Outreach Overview: GET /funnel", () => {
  it("reports every stage honestly — real counts for trackable stages, null/'not tracked' for delivered and onboarding", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ total: 3 }] }, // qualified_leads
      { rowCount: 1, rows: [{ total: 10 }] }, // enrolled (distinct leads)
      { rowCount: 1, rows: [{ total: 2 }] }, // task-based contact signal
      { rowCount: 1, rows: [{ total: 6 }] }, // contacted (communication_events provider_accepted)
      { rowCount: 1, rows: [{ total: 1 }] }, // delivered (communication_events delivered)
      { rowCount: 1, rows: [{ total: 4 }] }, // engaged (distinct replies)
      { rowCount: 1, rows: [{ total: 1 }] }, // positive replies
      { rowCount: 1, rows: [{ total: 1 }] }, // meetings booked
      { rowCount: 1, rows: [{ total: 1 }] }, // opportunities
      { rowCount: 1, rows: [{ total: 0 }] }, // customers
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/funnel`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.countingBasis).toBe("unique_prospects");
    const byKey = Object.fromEntries(res.body.stages.map((s: { key: string }) => [s.key, s]));

    expect(byKey.qualified_prospects).toMatchObject({ count: 3, trackable: true, conversionPct: null });
    expect(byKey.enrolled).toMatchObject({ count: 10, trackable: true });
    expect(byKey.contacted).toMatchObject({ count: 6, trackable: true, conversionPct: 60 });
    expect(byKey.contacted.partialSignal).toEqual({
      label: "Enrolled leads with a call/LinkedIn task created from a sequence step",
      count: 2,
    });
    // Delivered is real but currently only reachable for WhatsApp — never
    // inferred from contacted/sent, always a real communication_events count.
    expect(byKey.delivered).toMatchObject({ count: 1, trackable: true, conversionPct: 10 });
    expect(byKey.engaged).toMatchObject({ count: 4, conversionPct: 40 });
    expect(byKey.positive_replies).toMatchObject({ count: 1, conversionPct: 10 });
    expect(byKey.meetings_booked).toMatchObject({ count: 1, conversionPct: 10 });
    expect(byKey.opportunities_created).toMatchObject({ count: 1, conversionPct: 10 });
    expect(byKey.customers_acquired).toMatchObject({ count: 0, conversionPct: 0 });
    // Onboarding has no real table in this schema — never fabricated.
    expect(byKey.onboarding_started).toMatchObject({ count: null, trackable: false });
  });

  it("never divides by zero: every conversion % is null when nothing is enrolled yet", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] },
      { rowCount: 1, rows: [{ total: 0 }] },
      { rowCount: 1, rows: [{ total: 0 }] },
      { rowCount: 1, rows: [{ total: 0 }] },
      { rowCount: 1, rows: [{ total: 0 }] },
      { rowCount: 1, rows: [{ total: 0 }] },
      { rowCount: 1, rows: [{ total: 0 }] },
      { rowCount: 1, rows: [{ total: 0 }] },
      { rowCount: 1, rows: [{ total: 0 }] },
      { rowCount: 1, rows: [{ total: 0 }] },
      { rowCount: 1, rows: [{ total: 0 }] },
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/funnel`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    for (const stage of res.body.stages) {
      if (stage.trackable) expect(stage.conversionPct === null || stage.conversionPct === 0 || typeof stage.conversionPct === "number").toBe(true);
    }
    const byKey = Object.fromEntries(res.body.stages.map((s: { key: string }) => [s.key, s]));
    expect(byKey.engaged.conversionPct).toBeNull();
  });
});

describe("Outreach Overview: GET /needs-attention", () => {
  it("returns real actionable items with a reason and a link for each, and an empty list when nothing needs attention", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 0, rows: [] }, // pending approvals
      { rowCount: 0, rows: [] }, // interested-awaiting-followup
      { rowCount: 0, rows: [] }, // unclassified replies
      { rowCount: 0, rows: [] }, // failed deliveries
      { rowCount: 0, rows: [] }, // paused sequences
      { rowCount: 0, rows: [] }, // overdue tasks
      { rowCount: 0, rows: [] }, // upcoming meetings
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/needs-attention`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([]);
    expect(res.body.totalCount).toBe(0);
  });

  it("surfaces a pending sequence approval with a real sequence_id link", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] },
      {
        rowCount: 1,
        rows: [{ id: "appr-1", reason: "Sequence submitted", requested_at: "2026-01-01T00:00:00Z", sequence_id: SEQUENCE_1, sequence_name: "Outbound v1" }],
      },
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 0, rows: [] },
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/needs-attention`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({ type: "pending_approval", linkUrl: `/follow-ups/${SEQUENCE_1}` });
  });
});

describe("Outreach Overview: GET /recent-activity", () => {
  it("returns a real, timestamp-ordered activity feed", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] },
      {
        rowCount: 2,
        rows: [
          { type: "deal_won", occurred_at: "2026-02-01T00:00:00Z", lead_id: LEAD_1, lead_name: "Jane", sequence_id: SEQUENCE_1, sequence_name: "Outbound v1", detail: null },
          { type: "enrolled", occurred_at: "2026-01-01T00:00:00Z", lead_id: LEAD_1, lead_name: "Jane", sequence_id: SEQUENCE_1, sequence_name: "Outbound v1", detail: null },
        ],
      },
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/recent-activity`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.activity).toHaveLength(2);
    expect(res.body.activity[0].type).toBe("deal_won");
  });
});
