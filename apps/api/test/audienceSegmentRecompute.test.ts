import { describe, it, expect, vi, beforeEach } from "vitest";

const emitWorkflowEventMock = vi.fn();
vi.mock("../src/lib/workflowEvents.js", () => ({ emitWorkflowEvent: (...args: unknown[]) => emitWorkflowEventMock(...args) }));

const { recomputeAudienceSegments, SEGMENT_KEYS } = await import("../src/lib/audienceSegments.js");

const TENANT_1 = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";

beforeEach(() => {
  emitWorkflowEventMock.mockReset();
});

/**
 * Real computeSegment() is exercised as-is (not mocked — it's defined in
 * the same module as recomputeAudienceSegments, so a module-level partial
 * mock can't intercept that internal same-module call). Instead, a SQL
 * dispatcher drives every real per-segment query honestly: SAVEPOINT/
 * RELEASE bookkeeping queries are no-ops, every real segment-computation
 * query defaults to "no real rows" (an honest empty environment), and a
 * test overrides exactly the one query it cares about by SQL substring.
 */
function fakeTenantDb(rules: Array<[string, unknown]>) {
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.startsWith("SAVEPOINT") || sql.startsWith("RELEASE SAVEPOINT") || sql.startsWith("ROLLBACK")) return undefined;
    for (const [pattern, response] of rules) {
      if (sql.includes(pattern)) return typeof response === "function" ? (response as (p: unknown[]) => unknown)(params) : response;
    }
    if (sql.includes("SELECT entity_id FROM audience_segment_memberships")) return { rows: [] };
    return { rows: [] };
  });
  return { query } as unknown as import("pg").PoolClient;
}

describe("recomputeAudienceSegments", () => {
  it("inserts a newly-matched lead (a real lead_scores row above the threshold) and fires a real segment_joined workflow event for that segment only", async () => {
    const tenantDb = fakeTenantDb([
      ["FROM lead_scores", { rows: [{ lead_id: "lead-1", total_score: "82", why_summary: "strong buying signals" }] }],
    ]);

    const summary = await recomputeAudienceSegments(tenantDb, TENANT_1, PROJECT_1);

    expect(summary).toHaveLength(SEGMENT_KEYS.length);
    const highIntent = summary.find((s) => s.segmentKey === "high_intent_leads")!;
    expect(highIntent.joined).toBe(1);
    expect(highIntent.total).toBe(1);
    const otherSegments = summary.filter((s) => s.segmentKey !== "high_intent_leads");
    expect(otherSegments.every((s) => s.joined === 0)).toBe(true);

    expect(emitWorkflowEventMock).toHaveBeenCalledTimes(1);
    expect(emitWorkflowEventMock).toHaveBeenCalledWith(tenantDb, TENANT_1, PROJECT_1, "segment_joined", {
      leadId: "lead-1",
      segmentKey: "high_intent_leads",
    });
  });

  it("removes a membership that no longer matches (a real lead whose score has since dropped below the threshold), without re-firing a segment_joined event", async () => {
    const tenantDb = fakeTenantDb([
      ["FROM lead_scores", { rows: [] }], // no lead currently qualifies
      ["SELECT entity_id FROM audience_segment_memberships", (params: unknown[]) =>
        params[2] === "high_intent_leads" ? { rows: [{ entity_id: "lead-old" }] } : { rows: [] }],
    ]);

    const summary = await recomputeAudienceSegments(tenantDb, TENANT_1, PROJECT_1);

    const highIntent = summary.find((s) => s.segmentKey === "high_intent_leads")!;
    expect(highIntent.left).toBe(1);
    expect(highIntent.joined).toBe(0);
    expect(emitWorkflowEventMock).not.toHaveBeenCalled();
  });

  it("never fires segment_joined for a 'visitor' entity type — only real leads", async () => {
    const tenantDb = fakeTenantDb([
      [
        "GROUP BY visitor_id", // uniquely identifies computeNewVisitors's own query
        { rows: [{ visitor_id: "v-1", first_seen: new Date().toISOString() }] },
      ],
    ]);

    await recomputeAudienceSegments(tenantDb, TENANT_1, PROJECT_1);

    expect(emitWorkflowEventMock).not.toHaveBeenCalled();
  });
});
