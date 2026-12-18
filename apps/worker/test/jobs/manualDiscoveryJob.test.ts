import { describe, it, expect, vi, beforeEach } from "vitest";

// Same DB-mocking pattern as stalledDealCron.test.ts/sequenceSchedulerCron.test.ts.
const withTenantContextMock = vi.fn();
vi.mock("../../src/db.js", () => ({
  withTenantContext: (...args: unknown[]) => withTenantContextMock(...args),
  pool: {},
}));

const runDiscoveryPipelineForProjectMock = vi.fn();
vi.mock("../../src/cron/weeklyDiscoveryCron.js", () => ({
  runDiscoveryPipelineForProject: (...args: unknown[]) => runDiscoveryPipelineForProjectMock(...args),
  loadDiscoveryRunModule: vi.fn(async () => ({})),
  loadLeadQualificationModule: vi.fn(async () => ({})),
  loadCompanyIcpMatchingModule: vi.fn(async () => ({})),
  loadHunterContactDiscoveryModule: vi.fn(async () => ({})),
  loadContactCorrespondenceVerificationModule: vi.fn(async () => ({})),
}));

const { processManualDiscoveryJob } = await import("../../src/jobs/manualDiscoveryJob.js");

const JOB_DATA = {
  tenantId: "tenant-1",
  projectId: "project-1",
  icpProfileId: "icp-1",
  weeklyTarget: 10,
  runId: "run-1",
  triggeredByUserId: "user-1",
};

function fakeJob() {
  return { id: "job-1", data: JOB_DATA } as never;
}

beforeEach(() => {
  withTenantContextMock.mockReset();
  runDiscoveryPipelineForProjectMock.mockReset();
});

describe("processManualDiscoveryJob — crash recovery (never leaves a run stuck on 'running')", () => {
  it("on the happy path, never touches weekly_discovery_runs itself (runDiscoveryPipelineForProject owns that)", async () => {
    const queryMock = vi.fn().mockResolvedValue(undefined);
    withTenantContextMock.mockImplementation(async (_tenantId: string, fn: (client: { query: typeof queryMock }) => unknown) =>
      fn({ query: queryMock }),
    );
    runDiscoveryPipelineForProjectMock.mockResolvedValue({ status: "completed" });

    await processManualDiscoveryJob(fakeJob());

    expect(runDiscoveryPipelineForProjectMock).toHaveBeenCalledOnce();
    const updateCalls = queryMock.mock.calls.filter((call) => String(call[0]).includes("UPDATE weekly_discovery_runs"));
    expect(updateCalls).toHaveLength(0);
  });

  it("marks the run failed via a fresh transaction when something throws BEFORE runDiscoveryPipelineForProject's own error handling can catch it", async () => {
    // Simulates the real gap found: the first withTenantContext call (the
    // audit insert / pipeline call) throws — e.g. a DB connection failure —
    // before ever reaching runDiscoveryPipelineForProject's own try/catch.
    const recoveryQueryMock = vi.fn().mockResolvedValue(undefined);
    withTenantContextMock
      .mockImplementationOnce(async () => {
        throw new Error("connection lost");
      })
      .mockImplementationOnce(async (_tenantId: string, fn: (client: { query: typeof recoveryQueryMock }) => unknown) =>
        fn({ query: recoveryQueryMock }),
      );

    await expect(processManualDiscoveryJob(fakeJob())).rejects.toThrow("connection lost");

    expect(withTenantContextMock).toHaveBeenCalledTimes(2);
    expect(recoveryQueryMock).toHaveBeenCalledWith(
      expect.stringContaining("UPDATE weekly_discovery_runs SET status = 'failed'"),
      ["run-1", "connection lost"],
    );
  });

  it("still marks the run failed (with an honest fallback message) when the thrown value isn't an Error instance", async () => {
    const recoveryQueryMock = vi.fn().mockResolvedValue(undefined);
    withTenantContextMock
      .mockImplementationOnce(async () => {
        throw "not an Error object";
      })
      .mockImplementationOnce(async (_tenantId: string, fn: (client: { query: typeof recoveryQueryMock }) => unknown) =>
        fn({ query: recoveryQueryMock }),
      );

    await expect(processManualDiscoveryJob(fakeJob())).rejects.toBe("not an Error object");

    expect(recoveryQueryMock).toHaveBeenCalledWith(expect.any(String), ["run-1", "Manual discovery run failed unexpectedly."]);
  });

  it("never throws a SECOND time when even the recovery UPDATE itself fails — the original error still propagates", async () => {
    withTenantContextMock
      .mockImplementationOnce(async () => {
        throw new Error("connection lost");
      })
      .mockImplementationOnce(async () => {
        throw new Error("recovery update also failed");
      });

    await expect(processManualDiscoveryJob(fakeJob())).rejects.toThrow("connection lost");
  });
});
