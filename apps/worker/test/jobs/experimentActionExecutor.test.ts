import { describe, it, expect, vi, beforeEach } from "vitest";

// Same DB-mocking pattern as stalledDealCron.test.ts / sequenceSchedulerCron.test.ts.
const withTenantContextMock = vi.fn();
vi.mock("../../src/db.js", () => ({
  withTenantContext: withTenantContextMock,
  pool: {},
}));

// Mocks the REAL cross-app dynamic import experimentActionExecutor.ts
// performs (apps/api/dist/lib/experimentEngine.js) so this test never
// needs apps/api to actually be built first.
const executeApprovedExperimentActionMock = vi.fn();
vi.mock("../../../api/dist/lib/experimentEngine.js", () => ({
  executeApprovedExperimentAction: (...args: unknown[]) => executeApprovedExperimentActionMock(...args),
}));

const { findPendingExperimentActions, runExperimentActionExecutorTick } = await import(
  "../../src/jobs/experimentActionExecutor.js"
);

beforeEach(() => {
  withTenantContextMock.mockReset();
  executeApprovedExperimentActionMock.mockReset();
});

const TENANT_1 = "tenant-1";
const TENANT_2 = "tenant-2";
const ACTION_1 = "action-1";
const ACTION_2 = "action-2";

describe("findPendingExperimentActions", () => {
  it("joins growth_experiment_actions to approvals, scoped to pending actions with a real decision", async () => {
    const poolQueryMock = vi.fn().mockResolvedValue({
      rows: [
        { tenant_id: TENANT_1, action_id: ACTION_1 },
        { tenant_id: TENANT_2, action_id: ACTION_2 },
      ],
    });

    const rows = await findPendingExperimentActions({ query: poolQueryMock } as never);

    expect(rows).toEqual([
      { tenant_id: TENANT_1, action_id: ACTION_1 },
      { tenant_id: TENANT_2, action_id: ACTION_2 },
    ]);
    const [sql] = poolQueryMock.mock.calls[0];
    expect(sql).toContain("growth_experiment_actions");
    expect(sql).toContain("status = 'pending_approval'");
    expect(sql).toContain("'approved', 'rejected'");
  });
});

describe("runExperimentActionExecutorTick", () => {
  it("calls the REAL executeApprovedExperimentAction (via withTenantContext) once per pending action, and totals how many were applied", async () => {
    const poolQueryMock = vi.fn().mockResolvedValue({
      rows: [
        { tenant_id: TENANT_1, action_id: ACTION_1 },
        { tenant_id: TENANT_2, action_id: ACTION_2 },
      ],
    });
    withTenantContextMock.mockImplementation(async (_tenantId: string, fn: (client: unknown) => unknown) => fn({}));
    executeApprovedExperimentActionMock
      .mockResolvedValueOnce({ applied: true })
      .mockResolvedValueOnce({ applied: false, reason: "approval_rejected" });

    const result = await runExperimentActionExecutorTick({ query: poolQueryMock } as never);

    expect(result).toEqual({ actionsChecked: 2, applied: 1 });
    expect(withTenantContextMock).toHaveBeenCalledTimes(2);
    expect(withTenantContextMock.mock.calls[0][0]).toBe(TENANT_1);
    expect(withTenantContextMock.mock.calls[1][0]).toBe(TENANT_2);
    expect(executeApprovedExperimentActionMock).toHaveBeenNthCalledWith(1, {}, TENANT_1, ACTION_1);
    expect(executeApprovedExperimentActionMock).toHaveBeenNthCalledWith(2, {}, TENANT_2, ACTION_2);
  });

  it("never lets one tenant's execution failure stop the rest of the batch", async () => {
    const poolQueryMock = vi.fn().mockResolvedValue({
      rows: [
        { tenant_id: TENANT_1, action_id: ACTION_1 },
        { tenant_id: TENANT_2, action_id: ACTION_2 },
      ],
    });
    withTenantContextMock.mockImplementation(async (_tenantId: string, fn: (client: unknown) => unknown) => fn({}));
    executeApprovedExperimentActionMock
      .mockRejectedValueOnce(new Error("db exploded for tenant 1"))
      .mockResolvedValueOnce({ applied: true });

    const result = await runExperimentActionExecutorTick({ query: poolQueryMock } as never);

    expect(result).toEqual({ actionsChecked: 2, applied: 1 });
  });

  it("does nothing and reports zero when there is no pending work", async () => {
    const poolQueryMock = vi.fn().mockResolvedValue({ rows: [] });

    const result = await runExperimentActionExecutorTick({ query: poolQueryMock } as never);

    expect(result).toEqual({ actionsChecked: 0, applied: 0 });
    expect(withTenantContextMock).not.toHaveBeenCalled();
  });
});
