import { describe, it, expect, vi, beforeEach } from "vitest";

const runWorkflowMock = vi.fn();
vi.mock("../src/lib/workflowEngine.js", () => ({ runWorkflow: runWorkflowMock }));

const { emitWorkflowEvent } = await import("../src/lib/workflowEvents.js");

const TENANT_1 = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";

function fakeTenantDb(definitions: Array<{ id: string }>) {
  return { query: vi.fn(async () => ({ rows: definitions, rowCount: definitions.length })) } as unknown as import("pg").PoolClient;
}

beforeEach(() => {
  runWorkflowMock.mockReset();
});

describe("emitWorkflowEvent", () => {
  it("runs every active 'event' workflow definition whose trigger_config.eventName matches, passing the leadId through", async () => {
    const tenantDb = fakeTenantDb([{ id: "wf-1" }, { id: "wf-2" }]);
    await emitWorkflowEvent(tenantDb, TENANT_1, PROJECT_1, "lead_captured", { leadId: "lead-1", source: "public_widget" });

    expect(runWorkflowMock).toHaveBeenCalledTimes(2);
    expect(runWorkflowMock).toHaveBeenCalledWith(
      "wf-1",
      { eventName: "lead_captured", leadId: "lead-1", source: "public_widget" },
      { tenantDb, tenantId: TENANT_1, projectId: PROJECT_1, leadId: "lead-1" },
    );
  });

  it("does nothing (never throws) when no workflow definition matches this event", async () => {
    const tenantDb = fakeTenantDb([]);
    await expect(emitWorkflowEvent(tenantDb, TENANT_1, PROJECT_1, "lead_captured", {})).resolves.toBeUndefined();
    expect(runWorkflowMock).not.toHaveBeenCalled();
  });

  it("never throws out of the dispatcher when one definition's runWorkflow call fails — the real caller (lead capture) must never be broken by a bad workflow", async () => {
    const tenantDb = fakeTenantDb([{ id: "wf-1" }, { id: "wf-2" }]);
    runWorkflowMock.mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce("exec-1");

    await expect(emitWorkflowEvent(tenantDb, TENANT_1, PROJECT_1, "lead_captured", { leadId: "lead-1" })).resolves.toBeUndefined();
    expect(runWorkflowMock).toHaveBeenCalledTimes(2);
  });

  it("never throws when the lookup query itself fails", async () => {
    const tenantDb = { query: vi.fn(async () => { throw new Error("db down"); }) } as unknown as import("pg").PoolClient;
    await expect(emitWorkflowEvent(tenantDb, TENANT_1, PROJECT_1, "lead_captured", {})).resolves.toBeUndefined();
    expect(runWorkflowMock).not.toHaveBeenCalled();
  });
});
