import { describe, it, expect, vi, beforeEach } from "vitest";

const queryMock = vi.fn();

beforeEach(() => {
  queryMock.mockReset();
});

const { computeDailyTaskList } = await import("../src/lib/dailyTaskList.js");

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";

function fakeClient() {
  return { query: queryMock } as unknown as import("pg").PoolClient;
}

function queueResponses(responses: unknown[]) {
  for (const r of responses) {
    queryMock.mockResolvedValueOnce(r);
  }
}

describe("computeDailyTaskList", () => {
  it("returns every section empty when nothing real is outstanding (never fabricated)", async () => {
    queueResponses([
      { rowCount: 0, rows: [] }, // followUpsDueToday
      { rowCount: 0, rows: [] }, // overdueFollowUps
      { rowCount: 0, rows: [] }, // meetingsToday
      { rowCount: 0, rows: [] }, // newInterestedReplies
      { rowCount: 0, rows: [] }, // repliesAwaitingResponse
      { rowCount: 0, rows: [] }, // repliesNeedingManualReview
    ]);

    const result = await computeDailyTaskList(fakeClient(), TENANT_A, PROJECT_1);

    expect(result.followUpsDueToday).toEqual([]);
    expect(result.overdueFollowUps).toEqual([]);
    expect(result.meetingsToday).toEqual([]);
    expect(result.newInterestedReplies).toEqual([]);
    expect(result.repliesAwaitingResponse).toEqual([]);
    expect(result.repliesNeedingManualReview).toEqual([]);
    expect(typeof result.generatedAt).toBe("string");
  });

  it("composes each section from its own real query result", async () => {
    queueResponses([
      {
        rowCount: 1,
        rows: [
          { id: "task-1", lead_id: "lead-1", lead_name: "Ada Lovelace", task_type: "follow_up", title: "Call back", due_at: "2026-11-25T18:00:00Z" },
        ],
      }, // followUpsDueToday
      {
        rowCount: 1,
        rows: [
          { id: "task-2", lead_id: "lead-2", lead_name: "Grace Hopper", task_type: "follow_up", title: "Stalled deal", due_at: "2026-11-01T00:00:00Z" },
        ],
      }, // overdueFollowUps
      {
        rowCount: 1,
        rows: [{ id: "meeting-1", lead_id: "lead-3", lead_name: "Alan Turing", type: "demo", scheduled_at: "2026-11-25T20:00:00Z" }],
      }, // meetingsToday
      {
        rowCount: 1,
        rows: [
          {
            id: "reply-1",
            lead_id: "lead-4",
            lead_name: "Margaret Hamilton",
            channel: "email",
            classification: "interested",
            confidence: "high",
            received_at: "2026-11-25T10:00:00Z",
          },
        ],
      }, // newInterestedReplies
      {
        rowCount: 1,
        rows: [
          {
            id: "reply-2",
            lead_id: "lead-5",
            lead_name: "Katherine Johnson",
            channel: "email",
            classification: "interested",
            confidence: "medium",
            received_at: "2026-11-20T10:00:00Z",
          },
        ],
      }, // repliesAwaitingResponse
      {
        rowCount: 1,
        rows: [
          {
            id: "reply-3",
            lead_id: "lead-6",
            lead_name: "Dorothy Vaughan",
            channel: "whatsapp",
            classification: "unclassified",
            confidence: "low",
            received_at: "2026-11-24T10:00:00Z",
          },
        ],
      }, // repliesNeedingManualReview
    ]);

    const result = await computeDailyTaskList(fakeClient(), TENANT_A, PROJECT_1, { listLimit: 10 });

    expect(result.followUpsDueToday).toEqual([
      { id: "task-1", leadId: "lead-1", leadName: "Ada Lovelace", taskType: "follow_up", title: "Call back", dueAt: "2026-11-25T18:00:00Z" },
    ]);
    expect(result.overdueFollowUps).toEqual([
      { id: "task-2", leadId: "lead-2", leadName: "Grace Hopper", taskType: "follow_up", title: "Stalled deal", dueAt: "2026-11-01T00:00:00Z" },
    ]);
    expect(result.meetingsToday).toEqual([
      { id: "meeting-1", leadId: "lead-3", leadName: "Alan Turing", type: "demo", scheduledAt: "2026-11-25T20:00:00Z" },
    ]);
    expect(result.newInterestedReplies).toEqual([
      {
        id: "reply-1",
        leadId: "lead-4",
        leadName: "Margaret Hamilton",
        channel: "email",
        classification: "interested",
        confidence: "high",
        receivedAt: "2026-11-25T10:00:00Z",
      },
    ]);
    expect(result.repliesAwaitingResponse).toEqual([
      {
        id: "reply-2",
        leadId: "lead-5",
        leadName: "Katherine Johnson",
        channel: "email",
        classification: "interested",
        confidence: "medium",
        receivedAt: "2026-11-20T10:00:00Z",
      },
    ]);
    expect(result.repliesNeedingManualReview).toEqual([
      {
        id: "reply-3",
        leadId: "lead-6",
        leadName: "Dorothy Vaughan",
        channel: "whatsapp",
        classification: "unclassified",
        confidence: "low",
        receivedAt: "2026-11-24T10:00:00Z",
      },
    ]);

    // Every query is scoped to this tenant/project and capped at listLimit.
    for (const call of queryMock.mock.calls) {
      const params = call[1] as unknown[];
      expect(params[0]).toBe(TENANT_A);
      expect(params[1]).toBe(PROJECT_1);
      expect(params[2]).toBe(10);
    }
  });
});
