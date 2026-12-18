import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

// Same mocking pattern as deals.test.ts / dealHealth.test.ts: fake the pg
// pool so these are true unit tests, no real Postgres/RLS involved.
const queryMock = vi.fn();
const releaseMock = vi.fn();
const connectMock = vi.fn(async () => ({ query: queryMock, release: releaseMock }));

vi.mock("../src/db/pool.js", () => ({
  pool: { connect: connectMock },
}));

const { dealOutreachRouter } = await import("../src/routes/dealOutreach.js");
const { errorHandler } = await import("../src/middleware/errorHandler.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/tenants/:tenantId/projects/:projectId/deals", dealOutreachRouter);
  app.use(errorHandler);
  return app;
}

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";
const LEAD_1 = "55555555-5555-5555-5555-555555555555";
const DEAL_1 = "66666666-6666-6666-6666-666666666666";
const USER_1 = "user-1";
const SEQUENCE_1 = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const ENROLLMENT_1 = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const DRAFT_1 = "cccccccc-cccc-cccc-cccc-cccccccccccc";
const REPLY_1 = "dddddddd-dddd-dddd-dddd-dddddddddddd";
const TASK_1 = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";

beforeEach(() => {
  queryMock.mockReset();
  releaseMock.mockReset();
  connectMock.mockClear();
});

function mockMembership(role = "sales") {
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

function get(path: string) {
  return request(buildApp())
    .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}${path}`)
    .set("X-Dev-User-Id", USER_1);
}

describe("GET /deals/:id/outreach", () => {
  it("404s when the deal does not exist in this project", async () => {
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 0, rows: [] }, // deal not found
    ]);
    const res = await get(`/deals/${DEAL_1}/outreach`);
    expect(res.status).toBe(404);
  });

  it("returns the honest empty shape for a deal whose lead has no outreach at all", async () => {
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ id: DEAL_1, lead_id: LEAD_1 }] }, // deal
      { rowCount: 0, rows: [] }, // enrollments
      { rowCount: 0, rows: [] }, // drafts
      { rowCount: 0, rows: [] }, // replies
      { rowCount: 0, rows: [] }, // tasks
    ]);
    const res = await get(`/deals/${DEAL_1}/outreach`);
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(true);
    expect(res.body.leadId).toBe(LEAD_1);
    expect(res.body.sequences).toEqual([]);
    expect(res.body.timeline).toEqual([]);
    expect(res.body.replies).toEqual([]);
    expect(res.body.summary.sequenceCount).toBe(0);
    expect(res.body.summary.messagesPreparedCount).toBe(0);
    expect(res.body.summary.repliesReceivedCount).toBe(0);
    expect(res.body.summary.latestCommunicationAt).toBeNull();
  });

  it("shows the real sequence a deal's enrolled lead belongs to, with campaign attribution and step progress", async () => {
    const enrolledAt = "2026-01-01T00:00:00.000Z";
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] },
      { rowCount: 1, rows: [{ id: DEAL_1, lead_id: LEAD_1 }] },
      {
        rowCount: 1,
        rows: [
          {
            enrollment_id: ENROLLMENT_1,
            sequence_id: SEQUENCE_1,
            enrollment_status: "active",
            current_step_order: 1,
            enrolled_at: enrolledAt,
            stopped_at: null,
            enrollment_updated_at: enrolledAt,
            sequence_name: "Q1 Outbound",
            sequence_status: "active",
            campaign_id: "f0000000-0000-0000-0000-000000000000",
            campaign_name: "Spring Launch",
            total_steps: "4",
          },
        ],
      },
      { rowCount: 0, rows: [] }, // drafts
      { rowCount: 0, rows: [] }, // replies
      { rowCount: 0, rows: [] }, // tasks
    ]);
    const res = await get(`/deals/${DEAL_1}/outreach`);
    expect(res.status).toBe(200);
    expect(res.body.sequences).toHaveLength(1);
    expect(res.body.sequences[0]).toMatchObject({
      sequenceName: "Q1 Outbound",
      enrollmentStatus: "active",
      currentStepOrder: 1,
      totalSteps: 4,
      campaignName: "Spring Launch",
    });
    expect(res.body.summary.sequenceCount).toBe(1);
    expect(res.body.summary.activeSequenceCount).toBe(1);
    // A real "enrolled" timeline event with the campaign attribution preserved.
    const enrolledEvent = res.body.timeline.find((e: { type: string }) => e.type === "enrolled");
    expect(enrolledEvent.detail).toMatch(/Spring Launch/);
  });

  it("surfaces an incoming reply with its real classification", async () => {
    const receivedAt = "2026-02-01T00:00:00.000Z";
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] },
      { rowCount: 1, rows: [{ id: DEAL_1, lead_id: LEAD_1 }] },
      { rowCount: 0, rows: [] }, // enrollments
      { rowCount: 0, rows: [] }, // drafts
      {
        rowCount: 1,
        rows: [
          {
            id: REPLY_1,
            channel: "email",
            raw_content: "Yes, interested — let's talk next week.",
            classification: "interested",
            classification_confidence: "high",
            draft_response_id: null,
            received_at: receivedAt,
          },
        ],
      },
      { rowCount: 0, rows: [] }, // tasks
    ]);
    const res = await get(`/deals/${DEAL_1}/outreach`);
    expect(res.status).toBe(200);
    expect(res.body.replies).toHaveLength(1);
    expect(res.body.replies[0]).toMatchObject({ classification: "interested", classificationConfidence: "high" });
    expect(res.body.summary.repliesReceivedCount).toBe(1);
    const replyEvent = res.body.timeline.find((e: { type: string }) => e.type === "reply_received");
    expect(replyEvent).toBeTruthy();
    expect(replyEvent.summary).toMatch(/interested/);
  });

  it("never represents a prepared/approved message as successfully sent or delivered", async () => {
    const createdAt = "2026-03-01T00:00:00.000Z";
    const reviewedAt = "2026-03-02T00:00:00.000Z";
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] },
      { rowCount: 1, rows: [{ id: DEAL_1, lead_id: LEAD_1 }] },
      { rowCount: 0, rows: [] }, // enrollments
      {
        // One draft, one variant row (a single joined row — the typical case).
        rowCount: 1,
        rows: [
          {
            draft_id: DRAFT_1,
            draft_status: "approved",
            draft_created_at: createdAt,
            draft_updated_at: reviewedAt,
            sequence_enrollment_id: ENROLLMENT_1,
            approval_id: "approval-1",
            approval_status: "approved",
            approval_requested_at: createdAt,
            approval_reviewed_at: reviewedAt,
            approval_reason: "Looks good",
            variant_id: "variant-1",
            channel: "email",
            subject: "Hi there",
            body: "...",
            recipient_display: "lead@example.com",
            variant_created_at: createdAt,
          },
        ],
      },
      { rowCount: 0, rows: [] }, // replies
      { rowCount: 0, rows: [] }, // tasks
    ]);
    const res = await get(`/deals/${DEAL_1}/outreach`);
    expect(res.status).toBe(200);
    expect(res.body.summary.messagesPreparedCount).toBe(1);
    expect(res.body.summary.messagesApprovedCount).toBe(1);

    const preparedEvent = res.body.timeline.find((e: { type: string }) => e.type === "message_prepared");
    const approvedEvent = res.body.timeline.find((e: { type: string }) => e.type === "message_approved");
    expect(preparedEvent).toBeTruthy();
    expect(approvedEvent).toBeTruthy();
    // Nothing anywhere in the timeline may claim the message was "sent" or
    // "delivered" — only prepared/approved, which are real, persisted facts.
    for (const event of res.body.timeline) {
      expect(String(event.summary).toLowerCase()).not.toMatch(/\bsent\b/);
      expect(String(event.summary).toLowerCase()).not.toMatch(/\bdelivered\b/);
    }
    expect(approvedEvent.summary).toMatch(/approval only/i);
  });

  it("does not emit a duplicate 'message prepared' timeline entry when a draft has multiple channel variants", async () => {
    const createdAt = "2026-03-01T00:00:00.000Z";
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] },
      { rowCount: 1, rows: [{ id: DEAL_1, lead_id: LEAD_1 }] },
      { rowCount: 0, rows: [] }, // enrollments
      {
        // Same draft, two variant rows (email + whatsapp) — a real 1:N join result.
        rowCount: 2,
        rows: [
          {
            draft_id: DRAFT_1,
            draft_status: "draft",
            draft_created_at: createdAt,
            draft_updated_at: createdAt,
            sequence_enrollment_id: null,
            approval_id: null,
            approval_status: null,
            approval_requested_at: null,
            approval_reviewed_at: null,
            approval_reason: null,
            variant_id: "variant-1",
            channel: "email",
            subject: "Hi",
            body: "...",
            recipient_display: null,
            variant_created_at: createdAt,
          },
          {
            draft_id: DRAFT_1,
            draft_status: "draft",
            draft_created_at: createdAt,
            draft_updated_at: createdAt,
            sequence_enrollment_id: null,
            approval_id: null,
            approval_status: null,
            approval_requested_at: null,
            approval_reviewed_at: null,
            approval_reason: null,
            variant_id: "variant-2",
            channel: "whatsapp",
            subject: null,
            body: "...",
            recipient_display: null,
            variant_created_at: createdAt,
          },
        ],
      },
      { rowCount: 0, rows: [] }, // replies
      { rowCount: 0, rows: [] }, // tasks
    ]);
    const res = await get(`/deals/${DEAL_1}/outreach`);
    expect(res.status).toBe(200);
    expect(res.body.summary.messagesPreparedCount).toBe(1);
    const preparedEvents = res.body.timeline.filter((e: { type: string }) => e.type === "message_prepared");
    expect(preparedEvents).toHaveLength(1);
    expect(preparedEvents[0].detail).toMatch(/email/);
    expect(preparedEvents[0].detail).toMatch(/whatsapp/);
  });

  it("surfaces a real call/LinkedIn task created by the sequence engine for this lead's enrollment", async () => {
    const createdAt = "2026-04-01T00:00:00.000Z";
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] },
      { rowCount: 1, rows: [{ id: DEAL_1, lead_id: LEAD_1 }] },
      { rowCount: 0, rows: [] }, // enrollments
      { rowCount: 0, rows: [] }, // drafts
      { rowCount: 0, rows: [] }, // replies
      {
        rowCount: 1,
        rows: [
          {
            id: TASK_1,
            sequence_enrollment_id: ENROLLMENT_1,
            task_type: "call",
            title: "Sequence step: call_task (step 1)",
            status: "open",
            created_at: createdAt,
          },
        ],
      },
    ]);
    const res = await get(`/deals/${DEAL_1}/outreach`);
    expect(res.status).toBe(200);
    const taskEvent = res.body.timeline.find((e: { type: string }) => e.type === "task_created");
    expect(taskEvent).toBeTruthy();
    expect(taskEvent.summary).toMatch(/Call task created/);
  });
});
