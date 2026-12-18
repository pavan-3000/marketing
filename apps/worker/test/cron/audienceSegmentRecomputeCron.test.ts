import { describe, it, expect, vi, beforeEach } from "vitest";

const withTenantContextMock = vi.fn();
vi.mock("../../src/db.js", () => ({
  withTenantContext: withTenantContextMock,
  pool: {},
}));

// Mocks the REAL cross-app dynamic import audienceSegmentRecomputeCron.ts
// performs, so this test never needs apps/api to actually be built first.
const recomputeAudienceSegmentsMock = vi.fn();
vi.mock("../../../api/dist/lib/audienceSegments.js", () => ({
  recomputeAudienceSegments: (...args: unknown[]) => recomputeAudienceSegmentsMock(...args),
}));

const { findProjectsWithLeads, runAudienceSegmentRecomputeTick } = await import(
  "../../src/cron/audienceSegmentRecomputeCron.js"
);

beforeEach(() => {
  withTenantContextMock.mockReset();
  recomputeAudienceSegmentsMock.mockReset();
});

describe("findProjectsWithLeads", () => {
  it("queries every distinct (tenant, project) pair with at least one real lead", async () => {
    const poolQueryMock = vi.fn().mockResolvedValue({
      rows: [{ tenant_id: "tenant-1", project_id: "project-1" }],
    });

    const rows = await findProjectsWithLeads({ query: poolQueryMock } as never);

    expect(rows).toEqual([{ tenant_id: "tenant-1", project_id: "project-1" }]);
    const [sql] = poolQueryMock.mock.calls[0];
    // Calls the RLS-safe SECURITY DEFINER function (migration
    // 748_add_rls_safe_cross_tenant_scan_functions.sql), not a raw
    // `FROM leads` scan — see findProjectsWithLeads's own updated comment.
    expect(sql).toContain("find_projects_with_leads()");
  });
});

describe("runAudienceSegmentRecomputeTick", () => {
  it("calls the REAL recomputeAudienceSegments (via withTenantContext) once per project, and totals the real join/left counts", async () => {
    const poolQueryMock = vi.fn().mockResolvedValue({
      rows: [
        { tenant_id: "tenant-1", project_id: "project-1" },
        { tenant_id: "tenant-2", project_id: "project-2" },
      ],
    });

    withTenantContextMock.mockImplementation(async (_tenantId: string, fn: (client: unknown) => unknown) => fn({ query: vi.fn() }));

    recomputeAudienceSegmentsMock
      .mockResolvedValueOnce([
        { segmentKey: "new_leads", joined: 2, left: 0, total: 2 },
        { segmentKey: "high_intent_leads", joined: 1, left: 1, total: 3 },
      ])
      .mockResolvedValueOnce([{ segmentKey: "new_leads", joined: 0, left: 0, total: 0 }]);

    const result = await runAudienceSegmentRecomputeTick({ query: poolQueryMock } as never);

    expect(result).toEqual({ projectsChecked: 2, totalJoined: 3, totalLeft: 1 });
    expect(recomputeAudienceSegmentsMock).toHaveBeenCalledTimes(2);
    expect(recomputeAudienceSegmentsMock).toHaveBeenCalledWith(expect.anything(), "tenant-1", "project-1");
    expect(recomputeAudienceSegmentsMock).toHaveBeenCalledWith(expect.anything(), "tenant-2", "project-2");
  });

  it("never fails the whole tick when one project's recompute call throws", async () => {
    const poolQueryMock = vi.fn().mockResolvedValue({
      rows: [
        { tenant_id: "tenant-1", project_id: "project-1" },
        { tenant_id: "tenant-2", project_id: "project-2" },
      ],
    });

    withTenantContextMock.mockImplementation(async (_tenantId: string, fn: (client: unknown) => unknown) => fn({ query: vi.fn() }));

    recomputeAudienceSegmentsMock
      .mockRejectedValueOnce(new Error("db connection lost"))
      .mockResolvedValueOnce([{ segmentKey: "new_leads", joined: 1, left: 0, total: 1 }]);

    const result = await runAudienceSegmentRecomputeTick({ query: poolQueryMock } as never);

    expect(result.projectsChecked).toBe(2);
    expect(result.totalJoined).toBe(1);
    expect(result.totalLeft).toBe(0);
  });

  it("does nothing and makes no tenant-scoped calls when no project has ever captured a lead", async () => {
    const poolQueryMock = vi.fn().mockResolvedValue({ rows: [] });

    const result = await runAudienceSegmentRecomputeTick({ query: poolQueryMock } as never);

    expect(result).toEqual({ projectsChecked: 0, totalJoined: 0, totalLeft: 0 });
    expect(withTenantContextMock).not.toHaveBeenCalled();
    expect(recomputeAudienceSegmentsMock).not.toHaveBeenCalled();
  });
});
