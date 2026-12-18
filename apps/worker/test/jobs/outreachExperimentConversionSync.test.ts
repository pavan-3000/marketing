import { describe, it, expect, vi, beforeEach } from "vitest";

// Same DB-mocking pattern as apps/worker/test/jobs/inboxPollingCron.test.ts /
// experimentActionExecutor.ts: withTenantContext is mocked so this test
// never needs a real Postgres connection.
const withTenantContextMock = vi.fn();
vi.mock("../../src/db.js", () => ({
  withTenantContext: withTenantContextMock,
  pool: {},
}));

// Mocks the REAL cross-app dynamic import outreachExperimentConversionSync.ts
// performs (see that file's header comment) so this test never needs apps/api
// to actually be built first — same convention as
// apps/worker/test/jobs/inboxPollingCron.test.ts's mocked
// api/dist/lib/*.js imports.
const recordConversionMock = vi.fn();
vi.mock("../../../api/dist/lib/experimentEngine.js", () => ({
  recordConversion: (...args: unknown[]) => recordConversionMock(...args),
}));

const {
  findExperimentConversionCandidates,
  runOutreachExperimentConversionSyncTick,
} = await import("../../src/jobs/outreachExperimentConversionSync.js");

function makePool(rows: unknown[]) {
  return { query: vi.fn().mockResolvedValue({ rows }) };
}

beforeEach(() => {
  withTenantContextMock.mockReset();
  withTenantContextMock.mockImplementation(async (_tenantId: string, fn: (client: unknown) => unknown) => fn({ query: vi.fn() }));
  recordConversionMock.mockReset();
});

describe("findExperimentConversionCandidates", () => {
  it("issues one real cross-tenant scan query and returns whatever candidate rows it finds", async () => {
    const candidateRow = { tenant_id: "tenant-1", experiment_id: "exp-1", visitor_id: "lead-1" };
    const pool = makePool([candidateRow]);

    const result = await findExperimentConversionCandidates(pool as never);

    expect(result).toEqual([candidateRow]);
    expect(pool.query).toHaveBeenCalledTimes(1);
    const [sql] = pool.query.mock.calls[0];
    // Real guardrails this query must encode — asserted directly against the
    // literal SQL text, same as other worker-job tests in this codebase
    // asserting a query's real WHERE clause (e.g. stalledDealCron.test.ts).
    expect(sql).toContain("target_entity_type = 'email_subject'");
    expect(sql).toContain("status IN ('running', 'concluded')");
    expect(sql).toContain("positive_interest");
    expect(sql).toContain("meeting_request");
    expect(sql).toContain("NOT EXISTS");
  });

  it("returns an empty array (not a fabricated candidate) when nothing qualifies yet", async () => {
    const pool = makePool([]);
    const result = await findExperimentConversionCandidates(pool as never);
    expect(result).toEqual([]);
  });
});

describe("runOutreachExperimentConversionSyncTick", () => {
  it("calls the real recordConversion for every real candidate found, inside a real tenant-scoped context", async () => {
    const pool = makePool([
      { tenant_id: "tenant-1", experiment_id: "exp-1", visitor_id: "lead-1" },
      { tenant_id: "tenant-1", experiment_id: "exp-1", visitor_id: "lead-2" },
    ]);

    const result = await runOutreachExperimentConversionSyncTick(pool as never);

    expect(result).toEqual({ candidatesFound: 2, recorded: 2 });
    expect(withTenantContextMock).toHaveBeenCalledTimes(2);
    expect(withTenantContextMock).toHaveBeenNthCalledWith(1, "tenant-1", expect.any(Function));
    expect(recordConversionMock).toHaveBeenCalledTimes(2);
    expect(recordConversionMock).toHaveBeenNthCalledWith(1, expect.anything(), "tenant-1", "exp-1", "lead-1");
    expect(recordConversionMock).toHaveBeenNthCalledWith(2, expect.anything(), "tenant-1", "exp-1", "lead-2");
  });

  it("never fails the whole batch when one candidate's recordConversion call throws", async () => {
    const pool = makePool([
      { tenant_id: "tenant-1", experiment_id: "exp-1", visitor_id: "lead-1" },
      { tenant_id: "tenant-1", experiment_id: "exp-1", visitor_id: "lead-2" },
    ]);
    recordConversionMock.mockRejectedValueOnce(new Error("db exploded")).mockResolvedValueOnce(undefined);

    const result = await runOutreachExperimentConversionSyncTick(pool as never);

    // One real failure logged, never thrown — the second candidate still
    // gets its real conversion recorded, same "never fail the whole batch"
    // guarantee as experimentActionExecutor.ts / stalledDealCron.ts.
    expect(result).toEqual({ candidatesFound: 2, recorded: 1 });
  });

  it("is an honest no-op when there is nothing real to sync yet", async () => {
    const pool = makePool([]);
    const result = await runOutreachExperimentConversionSyncTick(pool as never);
    expect(result).toEqual({ candidatesFound: 0, recorded: 0 });
    expect(recordConversionMock).not.toHaveBeenCalled();
  });
});
