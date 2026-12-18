import { describe, expect, it, vi } from "vitest";
import { seedDefaultWorkflowTemplates } from "../src/lib/workflowTemplates.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_ID = "22222222-2222-2222-2222-222222222222";

function makeQueryMock(sequenceExists: boolean, definitionExists: boolean) {
  return vi.fn().mockImplementation((sql: string) => {
    if (sql.includes("SELECT id FROM sequences")) {
      return Promise.resolve({ rowCount: sequenceExists ? 1 : 0, rows: sequenceExists ? [{ id: "seq-existing" }] : [] });
    }
    if (sql.includes("INSERT INTO sequences")) {
      return Promise.resolve({ rows: [{ id: "seq-new" }] });
    }
    if (sql.includes("INSERT INTO sequence_steps")) {
      return Promise.resolve({ rows: [] });
    }
    if (sql.includes("SELECT 1 FROM workflow_definitions")) {
      return Promise.resolve({ rowCount: definitionExists ? 1 : 0, rows: definitionExists ? [{ "?column?": 1 }] : [] });
    }
    if (sql.includes("INSERT INTO workflow_definitions")) {
      return Promise.resolve({ rows: [] });
    }
    throw new Error(`Unexpected query in test: ${sql}`);
  });
}

describe("seedDefaultWorkflowTemplates", () => {
  it("creates all 3 templates (and their supporting sequences) when none exist yet", async () => {
    const queryMock = makeQueryMock(false, false);
    const tenantDb = { query: queryMock } as never;

    const result = await seedDefaultWorkflowTemplates(tenantDb, TENANT_ID, PROJECT_ID);

    expect(result.created).toHaveLength(3);
    expect(result.alreadyExisted).toHaveLength(0);
    expect(result.created).toContain("New lead captured → welcome email → follow-up task");
    expect(result.created).toContain("High-intent lead → notify owner → approve → start outreach");
    expect(result.created).toContain("Customer inactive → re-engagement task → prepare nurture message");

    const insertCalls = queryMock.mock.calls.filter(([sql]) => (sql as string).includes("INSERT INTO workflow_definitions"));
    expect(insertCalls).toHaveLength(3);

    // Trigger wiring: real event names/segment keys this codebase already emits.
    const triggerConfigs = insertCalls.map(([, params]) => JSON.parse((params as unknown[])[3] as string));
    expect(triggerConfigs[0]).toEqual({ eventName: "lead_captured" });
    expect(triggerConfigs[1]).toEqual({ eventName: "segment_joined", segmentKey: "high_intent_leads" });
    expect(triggerConfigs[2]).toEqual({ eventName: "segment_joined", segmentKey: "inactive_customers" });

    // Node ordering: a task-creating action always comes before any
    // send_sequence_email action, so the task still gets created even if
    // the auto-created sequence hasn't been approved yet.
    const firstTemplateNodes = JSON.parse((insertCalls[0][1] as unknown[])[4] as string);
    expect(firstTemplateNodes[0].config.actionType).toBe("create_task");
    expect(firstTemplateNodes[1].config.actionType).toBe("send_sequence_email");
  });

  it("is idempotent: skips templates and sequences that already exist", async () => {
    const queryMock = makeQueryMock(true, true);
    const tenantDb = { query: queryMock } as never;

    const result = await seedDefaultWorkflowTemplates(tenantDb, TENANT_ID, PROJECT_ID);

    expect(result.created).toHaveLength(0);
    expect(result.alreadyExisted).toHaveLength(3);
    const insertCalls = queryMock.mock.calls.filter(
      ([sql]) => (sql as string).includes("INSERT INTO workflow_definitions") || (sql as string).includes("INSERT INTO sequences"),
    );
    expect(insertCalls).toHaveLength(0);
  });

  it("never throws when a query fails partway through", async () => {
    const queryMock = vi.fn().mockRejectedValue(new Error("db down"));
    const tenantDb = { query: queryMock } as never;

    const result = await seedDefaultWorkflowTemplates(tenantDb, TENANT_ID, PROJECT_ID);

    expect(result).toEqual({ created: [], alreadyExisted: [] });
  });
});
