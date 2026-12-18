import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/db.js", () => ({
  withTenantContext: vi.fn(),
  pool: {},
}));

const { reapStaleRunningExecutions } = await import("../../src/cron/workflowTriggerCron.js");

const TENANT_1 = "tenant-1";
const PROJECT_1 = "project-1";

function fakeTenantDb(queryMock: ReturnType<typeof vi.fn>) {
  return { query: queryMock } as never;
}

beforeEach(() => {
  delete process.env.WORKFLOW_STALE_RUNNING_THRESHOLD_MINUTES;
});

describe("reapStaleRunningExecutions", () => {
  it("marks a workflow_executions row 'failed' (never silently deleted) once it's been 'running' past the stale threshold", async () => {
    const queryMock = vi.fn().mockResolvedValue({ rowCount: 1 });

    const reaped = await reapStaleRunningExecutions(fakeTenantDb(queryMock), TENANT_1, PROJECT_1);

    expect(reaped).toBe(1);
    const [sql, params] = queryMock.mock.calls[0];
    expect(sql).toContain("SET status = 'failed'");
    expect(sql).toContain("status = 'running'");
    // Gap closed (docs/STAGE_6_7_GAP_REPORT.md): a worker crash mid-
    // runWorkflow() left a row stuck 'running' forever, which — because
    // 612_create_workflow_executions.sql's dedupe unique index excludes
    // only 'failed' rows — permanently blocked that exact trigger from
    // ever running again. Reaping to 'failed' is what unblocks it.
    expect(params).toEqual([TENANT_1, PROJECT_1, expect.stringContaining("worker process likely crashed"), 60]);
  });

  it("reports 0 reaped (and writes nothing) when no execution is actually stale", async () => {
    const queryMock = vi.fn().mockResolvedValue({ rowCount: 0 });

    const reaped = await reapStaleRunningExecutions(fakeTenantDb(queryMock), TENANT_1, PROJECT_1);

    expect(reaped).toBe(0);
  });

  it("respects WORKFLOW_STALE_RUNNING_THRESHOLD_MINUTES when configured", async () => {
    process.env.WORKFLOW_STALE_RUNNING_THRESHOLD_MINUTES = "15";
    vi.resetModules();
    const { reapStaleRunningExecutions: reapWithCustomThreshold } = await import("../../src/cron/workflowTriggerCron.js");
    const queryMock = vi.fn().mockResolvedValue({ rowCount: 2 });

    await reapWithCustomThreshold(fakeTenantDb(queryMock), TENANT_1, PROJECT_1);

    const [, params] = queryMock.mock.calls[0];
    expect(params[3]).toBe(15);
  });
});
