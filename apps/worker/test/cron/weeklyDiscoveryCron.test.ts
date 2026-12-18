import { describe, it, expect, vi, beforeEach } from "vitest";

// Same DB-mocking pattern as apps/worker/test/jobs/stalledDealCron.test.ts.
const withTenantContextMock = vi.fn();
vi.mock("../../src/db.js", () => ({
  withTenantContext: withTenantContextMock,
  pool: {},
}));

// Mocks the REAL cross-app dynamic imports weeklyDiscoveryCron.ts performs
// (see that file's header comment) so this test never needs apps/api to
// actually be built first — same convention as stalledDealCron.test.ts's
// mock of ../../../api/dist/lib/salesPipeline.js.
const runDiscoveryWaterfallMock = vi.fn();
const persistDiscoveryResultMock = vi.fn();
const persistDiscoverySourceAttemptsMock = vi.fn().mockResolvedValue(undefined);
const classifyDiscoveryWaterfallOutcomeMock = vi.fn().mockReturnValue({ status: "completed", errorMessage: null });
vi.mock("../../../api/dist/lib/discoveryRun.js", () => ({
  runDiscoveryWaterfall: (...args: unknown[]) => runDiscoveryWaterfallMock(...args),
  persistDiscoveryResult: (...args: unknown[]) => persistDiscoveryResultMock(...args),
  persistDiscoverySourceAttempts: (...args: unknown[]) => persistDiscoverySourceAttemptsMock(...args),
  classifyDiscoveryWaterfallOutcome: (...args: unknown[]) => classifyDiscoveryWaterfallOutcomeMock(...args),
}));

const evaluateLeadQualificationMock = vi.fn();
vi.mock("../../../api/dist/lib/leadQualification.js", () => ({
  evaluateLeadQualification: (...args: unknown[]) => evaluateLeadQualificationMock(...args),
}));

// Same convention for the three new stages added by the Prospect
// Intelligence Pipeline sprint.
const matchOrganizationToIcpMock = vi.fn().mockResolvedValue({ score: 0 });
vi.mock("../../../api/dist/lib/companyIcpMatching.js", () => ({
  matchOrganizationToIcp: (...args: unknown[]) => matchOrganizationToIcpMock(...args),
}));

const discoverContactsForOrganizationMock = vi.fn().mockResolvedValue({ status: "not_configured", newContactIds: [] });
const verifyContactEmailMock = vi.fn().mockResolvedValue({ status: "not_configured" });
vi.mock("../../../api/dist/lib/hunterContactDiscovery.js", () => ({
  discoverContactsForOrganization: (...args: unknown[]) => discoverContactsForOrganizationMock(...args),
  verifyContactEmail: (...args: unknown[]) => verifyContactEmailMock(...args),
}));

// Contact correspondence check (identity/domain/employment evidence layer) —
// same cross-app dynamic-import convention as the mocks above.
const verifyContactCorrespondenceMock = vi.fn().mockResolvedValue({});
vi.mock("../../../api/dist/lib/contactCorrespondenceVerification.js", () => ({
  verifyContactCorrespondence: (...args: unknown[]) => verifyContactCorrespondenceMock(...args),
}));

// companyVerification.ts lives inside apps/worker itself (not a cross-app
// dynamic import) — mocked the normal vi.mock way so these tests never need
// a real CRAWL4AI_BASE_URL/network call.
const verifyOrganizationWebsiteMock = vi.fn().mockResolvedValue({ status: "not_configured", reason: "test stub", evidenceText: "" });
vi.mock("../../src/agents/companyVerification.js", () => ({
  verifyOrganizationWebsite: (...args: unknown[]) => verifyOrganizationWebsiteMock(...args),
}));

// Sprint 1.5 — directory-to-institution extraction. extractInstitutionCandidates
// lives inside apps/worker (not a cross-app import); getConnector is the real
// @devlaunch/agent-sdk registry, mocked here so these tests never make a real
// Tavily network call.
const extractInstitutionCandidatesMock = vi.fn().mockResolvedValue({ directoryUrl: "", candidates: [], skipped: [] });
vi.mock("../../src/agents/directoryExtraction.js", () => ({
  extractInstitutionCandidates: (...args: unknown[]) => extractInstitutionCandidatesMock(...args),
  MAX_CANDIDATES_PER_DIRECTORY: 20,
}));

const tavilyDiscoverMock = vi.fn();
vi.mock("@devlaunch/agent-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@devlaunch/agent-sdk")>();
  return {
    ...actual,
    getConnector: vi.fn((id: string) =>
      id === "tavily-search" ? { id, type: "licensed_api", termsNote: "test", defaultRateLimitPerMinute: 10, discover: tavilyDiscoverMock } : undefined,
    ),
  };
});

const {
  findEligibleProjectsForWeeklyDiscovery,
  currentIsoWeekStartUtc,
  computeScheduledSlotUtc,
  isScheduledSlotDue,
  runWeeklyDiscoveryCronTick,
  runDiscoveryPipelineForProject,
} = await import("../../src/cron/weeklyDiscoveryCron.js");

// Real (unmocked) phoneVerification module — item 3's wiring test proves the
// actual free-tier E.164 formatting result flows through, not a mock value.
const realPhoneVerificationModule = await import("../../../api/dist/lib/phoneVerification.js");

// A fixed "now" (Thursday of the 2026-11-23 ISO week — matches the
// currentIsoWeekStartUtc tests below) so every runWeeklyDiscoveryCronTick
// test is deterministic regardless of when it's actually executed. Tests
// that exercise eligibility/idempotency (not scheduling itself) give every
// mock project a schedule_day_of_week/schedule_hour_utc that's already due
// by this fixed instant (Monday 00:00 UTC — the earliest possible slot in
// the week), same as how discovery_automation_settings' own DB defaults
// (schedule_day_of_week=1, schedule_hour_utc=6) work out in practice once a
// few hours into Monday.
const FIXED_NOW = new Date("2026-11-26T15:00:00Z");
function eligibleProject(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    tenant_id: "tenant-1",
    project_id: "project-1",
    icp_profile_id: "icp-1",
    weekly_target: 10,
    schedule_day_of_week: 1,
    schedule_hour_utc: 0,
    timezone: "UTC",
    ...overrides,
  };
}

beforeEach(() => {
  withTenantContextMock.mockReset();
  runDiscoveryWaterfallMock.mockReset();
  persistDiscoveryResultMock.mockReset();
  persistDiscoverySourceAttemptsMock.mockReset().mockResolvedValue(undefined);
  classifyDiscoveryWaterfallOutcomeMock.mockReset().mockReturnValue({ status: "completed", errorMessage: null });
  evaluateLeadQualificationMock.mockReset();
  matchOrganizationToIcpMock.mockReset().mockResolvedValue({ score: 0 });
  discoverContactsForOrganizationMock.mockReset().mockResolvedValue({ status: "not_configured", newContactIds: [] });
  verifyContactEmailMock.mockReset().mockResolvedValue({ status: "not_configured" });
  verifyOrganizationWebsiteMock.mockReset().mockResolvedValue({ status: "not_configured", reason: "test stub", evidenceText: "" });
  extractInstitutionCandidatesMock.mockReset().mockResolvedValue({ directoryUrl: "", candidates: [], skipped: [] });
  tavilyDiscoverMock.mockReset();
});

describe("currentIsoWeekStartUtc", () => {
  it("returns the Monday of the ISO week for a mid-week date", () => {
    // 2026-11-26 is a Thursday.
    expect(currentIsoWeekStartUtc(new Date("2026-11-26T15:00:00Z"))).toBe("2026-11-23");
  });

  it("returns the same Monday for a Sunday (ISO week wraps to the prior Monday, not the next one)", () => {
    expect(currentIsoWeekStartUtc(new Date("2026-11-29T23:59:00Z"))).toBe("2026-11-23");
  });

  it("returns itself for a Monday", () => {
    expect(currentIsoWeekStartUtc(new Date("2026-11-23T00:00:00Z"))).toBe("2026-11-23");
  });
});

describe("findEligibleProjectsForWeeklyDiscovery", () => {
  it("only selects projects with automation enabled AND a currently-approved ICP (join, not just enabled flag)", async () => {
    const poolQueryMock = vi.fn().mockResolvedValue({
      rows: [{ tenant_id: "tenant-1", project_id: "project-1", icp_profile_id: "icp-1", weekly_target: 10 }],
    });

    const rows = await findEligibleProjectsForWeeklyDiscovery({ query: poolQueryMock } as never);

    expect(rows).toHaveLength(1);
    const [sql] = poolQueryMock.mock.calls[0];
    expect(sql).toContain("das.enabled = true");
    expect(sql).toContain("icp.status = 'approved'");
  });
});

describe("runWeeklyDiscoveryCronTick", () => {
  it("creates exactly one job per eligible project and runs discovery + qualification through the REAL shared functions", async () => {
    const poolQueryMock = vi.fn().mockResolvedValue({
      rows: [eligibleProject()],
    });

    const tenantQuery = vi
      .fn()
      // INSERT weekly_discovery_runs ... RETURNING id (job created)
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: "run-1" }] })
      // SELECT discovery_sources (enabled)
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: "source-1", connector_type: "public_directory", enabled: true }] })
      // UPDATE weekly_discovery_runs (final status) — every subsequent call
      // this tick's new per-organization stages make (pipeline_stage_
      // executions inserts, discovered_contacts lookups, etc.) falls through
      // to this same generic "found nothing in particular" response.
      .mockResolvedValueOnce({ rowCount: 1, rows: [] })
      .mockResolvedValue({ rowCount: 1, rows: [] });

    withTenantContextMock.mockImplementation(async (_tenantId: string, fn: (client: unknown) => unknown) => {
      return fn({ query: tenantQuery });
    });

    runDiscoveryWaterfallMock.mockResolvedValue({
      result: { organizations: [{ name: "Acme Co" }] },
      answeredBySourceId: "source-1",
    });
    persistDiscoveryResultMock.mockResolvedValue({ organizations: [{ id: "org-1" }] });
    evaluateLeadQualificationMock.mockResolvedValue({ qualified: true });

    const result = await runWeeklyDiscoveryCronTick({ query: poolQueryMock } as never, FIXED_NOW);

    expect(result.jobsCreated).toBe(1);
    expect(result.jobsSkippedAlreadyExists).toBe(0);
    expect(result.projectsSkippedScheduleNotDue).toBe(0);
    expect(result.organizationsDiscoveredTotal).toBe(1);
    expect(result.organizationsQualifiedTotal).toBe(1);
    expect(result.failures).toBe(0);
    expect(persistDiscoveryResultMock).toHaveBeenCalledWith(
      expect.anything(),
      "tenant-1",
      "project-1",
      "source-1",
      expect.anything(),
    );
    expect(evaluateLeadQualificationMock).toHaveBeenCalledWith(
      expect.anything(),
      "tenant-1",
      "project-1",
      "org-1",
      "icp-1",
    );
  });

  it("is idempotent: a project that already has a weekly_discovery_runs row for this week is skipped (never runs discovery twice)", async () => {
    const poolQueryMock = vi.fn().mockResolvedValue({
      rows: [eligibleProject()],
    });

    // ON CONFLICT DO NOTHING RETURNING id -> no row returned.
    const tenantQuery = vi.fn().mockResolvedValueOnce({ rowCount: 0, rows: [] });

    withTenantContextMock.mockImplementation(async (_tenantId: string, fn: (client: unknown) => unknown) => {
      return fn({ query: tenantQuery });
    });

    const result = await runWeeklyDiscoveryCronTick({ query: poolQueryMock } as never, FIXED_NOW);

    expect(result.jobsCreated).toBe(0);
    expect(result.jobsSkippedAlreadyExists).toBe(1);
    expect(runDiscoveryWaterfallMock).not.toHaveBeenCalled();
    expect(persistDiscoveryResultMock).not.toHaveBeenCalled();
  });

  it("records a project with no enabled discovery_sources as a real failure, not a fabricated success", async () => {
    const poolQueryMock = vi.fn().mockResolvedValue({
      rows: [eligibleProject()],
    });

    const tenantQuery = vi
      .fn()
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: "run-1" }] })
      .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // no enabled sources
      .mockResolvedValueOnce({ rowCount: 1, rows: [] }); // UPDATE ... status = 'failed'

    withTenantContextMock.mockImplementation(async (_tenantId: string, fn: (client: unknown) => unknown) => {
      return fn({ query: tenantQuery });
    });

    const result = await runWeeklyDiscoveryCronTick({ query: poolQueryMock } as never, FIXED_NOW);

    expect(result.jobsCreated).toBe(1);
    expect(runDiscoveryWaterfallMock).not.toHaveBeenCalled();
    const failedUpdateCall = tenantQuery.mock.calls.find((call) => String(call[0]).includes("status = 'failed'"));
    expect(failedUpdateCall).toBeDefined();
  });

  it("one project's failure never aborts another project's run in the same tick", async () => {
    const poolQueryMock = vi.fn().mockResolvedValue({
      rows: [
        eligibleProject(),
        eligibleProject({ tenant_id: "tenant-2", project_id: "project-2", icp_profile_id: "icp-2" }),
      ],
    });

    let call = 0;
    withTenantContextMock.mockImplementation(async (tenantId: string, fn: (client: unknown) => unknown) => {
      call += 1;
      if (tenantId === "tenant-1") {
        throw new Error("simulated tenant-1 failure");
      }
      const tenantQuery = vi
        .fn()
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: `run-${call}` }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: "source-2", connector_type: "public_directory", enabled: true }] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [] });
      return fn({ query: tenantQuery });
    });

    runDiscoveryWaterfallMock.mockResolvedValue({ result: { organizations: [] }, answeredBySourceId: "source-2" });
    persistDiscoveryResultMock.mockResolvedValue({ organizations: [] });

    const result = await runWeeklyDiscoveryCronTick({ query: poolQueryMock } as never, FIXED_NOW);

    expect(result.failures).toBe(1);
    expect(result.jobsCreated).toBe(1);
  });

  it("does not attempt a project whose configured weekly slot hasn't arrived yet this week — no weekly_discovery_runs row is created, no DB write happens for it at all", async () => {
    // FIXED_NOW is Thursday 2026-11-26T15:00Z. A project scheduled for
    // Friday (day 5) at 00:00 UTC hasn't reached its slot yet this week.
    const poolQueryMock = vi.fn().mockResolvedValue({
      rows: [eligibleProject({ schedule_day_of_week: 5, schedule_hour_utc: 0 })],
    });

    const result = await runWeeklyDiscoveryCronTick({ query: poolQueryMock } as never, FIXED_NOW);

    expect(result.jobsCreated).toBe(0);
    expect(result.jobsSkippedAlreadyExists).toBe(0);
    expect(result.projectsSkippedScheduleNotDue).toBe(1);
    expect(withTenantContextMock).not.toHaveBeenCalled();
  });

  it("treats a slot already passed this week as immediately due (catch-up after a worker restart or late start)", async () => {
    // Scheduled for Monday 00:00 UTC — already well past by Thursday 15:00Z.
    const poolQueryMock = vi.fn().mockResolvedValue({
      rows: [eligibleProject({ schedule_day_of_week: 1, schedule_hour_utc: 0 })],
    });

    const tenantQuery = vi
      .fn()
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: "run-1" }] })
      .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // no enabled sources -> real failure, not the point of this test
      .mockResolvedValueOnce({ rowCount: 1, rows: [] });

    withTenantContextMock.mockImplementation(async (_tenantId: string, fn: (client: unknown) => unknown) => {
      return fn({ query: tenantQuery });
    });

    const result = await runWeeklyDiscoveryCronTick({ query: poolQueryMock } as never, FIXED_NOW);

    expect(result.projectsSkippedScheduleNotDue).toBe(0);
    expect(result.jobsCreated).toBe(1);
  });
});

describe("computeScheduledSlotUtc / isScheduledSlotDue", () => {
  it("computes the configured day/hour within the given ISO week as a real UTC Date", () => {
    // week_start_date 2026-11-23 is the Monday; day 3 (Wednesday) at 14:00 UTC.
    const slot = computeScheduledSlotUtc("2026-11-23", 3, 14);
    expect(slot.toISOString()).toBe("2026-11-25T14:00:00.000Z");
  });

  it("maps Sunday (0) to the end of the ISO week, not the start", () => {
    const slot = computeScheduledSlotUtc("2026-11-23", 0, 6);
    expect(slot.toISOString()).toBe("2026-11-29T06:00:00.000Z");
  });

  it("Monday (1) at hour 0 is the week's own start", () => {
    const slot = computeScheduledSlotUtc("2026-11-23", 1, 0);
    expect(slot.toISOString()).toBe("2026-11-23T00:00:00.000Z");
  });

  it("is not due before the configured slot and becomes due exactly at/after it", () => {
    const schedule = { schedule_day_of_week: 3, schedule_hour_utc: 14 }; // Wed 14:00 UTC
    expect(isScheduledSlotDue("2026-11-23", schedule, new Date("2026-11-25T13:59:59Z"))).toBe(false);
    expect(isScheduledSlotDue("2026-11-23", schedule, new Date("2026-11-25T14:00:00Z"))).toBe(true);
    expect(isScheduledSlotDue("2026-11-23", schedule, new Date("2026-11-27T00:00:00Z"))).toBe(true);
  });
});

// Regression coverage for the confirmed live bug: project
// 01c6d4da-5097-4e7f-ae30-d55225210b58's two Overpass-only discovery_sources
// both genuinely errored (all 3 mirrors unreachable/banned), yet the run was
// recorded as 'completed', 0/0, with a blank error_message — silently
// indistinguishable from a genuine zero-match search. These exercise
// runDiscoveryPipelineForProject directly (not the whole tick) against the
// real classification/persistence calls on the mocked discoveryRun module.
describe("runDiscoveryPipelineForProject — honest status when sources fail", () => {
  function tenantDbMock() {
    const query = vi
      .fn()
      // SELECT discovery_sources
      .mockResolvedValueOnce({
        rowCount: 2,
        rows: [
          { id: "s1", name: "school in India", connector_type: "public_directory", enabled: true },
          { id: "s2", name: "college in India", connector_type: "public_directory", enabled: true },
        ],
      });
    query.mockResolvedValue({ rowCount: 1, rows: [] });
    return { query };
  }

  function modules() {
    return {
      discoveryRun: {
        runDiscoveryWaterfall: runDiscoveryWaterfallMock,
        persistDiscoveryResult: persistDiscoveryResultMock,
        persistDiscoverySourceAttempts: persistDiscoverySourceAttemptsMock,
        classifyDiscoveryWaterfallOutcome: classifyDiscoveryWaterfallOutcomeMock,
      },
      leadQualification: { evaluateLeadQualification: evaluateLeadQualificationMock },
      companyIcpMatching: { matchOrganizationToIcp: matchOrganizationToIcpMock },
      hunterContactDiscovery: {
        discoverContactsForOrganization: discoverContactsForOrganizationMock,
        verifyContactEmail: verifyContactEmailMock,
      },
    } as never;
  }

  it("every configured source erroring -> UPDATE ... status='failed' with the real per-source reasons, never a silent 'completed' 0/0", async () => {
    const tenantDb = tenantDbMock();
    const attempts = [
      { provider: "school in India", status: "error" as const, error: "406 Not Acceptable", durationMs: 50 },
      { provider: "college in India", status: "error" as const, error: "timeout", durationMs: 100 },
    ];
    runDiscoveryWaterfallMock.mockResolvedValue({ result: null, answeredBySourceId: null, attempts });
    classifyDiscoveryWaterfallOutcomeMock.mockReturnValue({
      status: "failed",
      errorMessage: "All 2 discovery source(s) failed. school in India: 406 Not Acceptable; college in India: timeout",
    });

    const outcome = await runDiscoveryPipelineForProject(tenantDb as never, eligibleProject(), "run-1", modules());

    expect(outcome).toEqual({ status: "failed", organizationsDiscovered: 0, organizationsQualified: 0 });
    expect(persistDiscoverySourceAttemptsMock).toHaveBeenCalledWith(
      tenantDb,
      { tenantId: "tenant-1", projectId: "project-1", weeklyDiscoveryRunId: "run-1" },
      expect.arrayContaining([expect.objectContaining({ id: "s1" }), expect.objectContaining({ id: "s2" })]),
      attempts,
    );
    const updateCall = tenantDb.query.mock.calls.find((c: unknown[]) => String(c[0]).includes("UPDATE weekly_discovery_runs") && String(c[0]).includes("SET status"));
    expect(updateCall).toBeDefined();
    expect(updateCall![1]).toEqual(["failed", expect.stringContaining("All 2 discovery source(s) failed"), "run-1"]);
  });

  it("every source executes cleanly and finds nothing -> 'completed', 0/0, no error_message (an honest zero)", async () => {
    const tenantDb = tenantDbMock();
    runDiscoveryWaterfallMock.mockResolvedValue({
      result: null,
      answeredBySourceId: null,
      attempts: [
        { provider: "school in India", status: "no_result", durationMs: 1200 },
        { provider: "college in India", status: "no_result", durationMs: 900 },
      ],
    });
    classifyDiscoveryWaterfallOutcomeMock.mockReturnValue({ status: "completed", errorMessage: null });

    const outcome = await runDiscoveryPipelineForProject(tenantDb as never, eligibleProject(), "run-1", modules());

    expect(outcome).toEqual({ status: "completed", organizationsDiscovered: 0, organizationsQualified: 0 });
    const updateCall = tenantDb.query.mock.calls.find((c: unknown[]) => String(c[0]).includes("UPDATE weekly_discovery_runs") && String(c[0]).includes("SET status"));
    expect(updateCall![1]).toEqual(["completed", null, "run-1"]);
  });

  it("Overpass fails but a Tavily fallback source succeeds -> organizations are discovered and persisted, status 'completed'", async () => {
    const tenantDb = tenantDbMock();
    runDiscoveryWaterfallMock.mockResolvedValue({
      result: { organizations: [{ name: "Acme Co" }] },
      answeredBySourceId: "s2",
      attempts: [
        { provider: "school in India (Overpass)", status: "error", error: "406 Not Acceptable", durationMs: 50 },
        { provider: "school in India (Tavily)", status: "success", durationMs: 800 },
      ],
    });
    persistDiscoveryResultMock.mockResolvedValue({ organizations: [{ id: "org-1" }] });
    evaluateLeadQualificationMock.mockResolvedValue({ qualified: true });
    classifyDiscoveryWaterfallOutcomeMock.mockReturnValue({ status: "completed", errorMessage: null });

    const outcome = await runDiscoveryPipelineForProject(tenantDb as never, eligibleProject(), "run-1", modules());

    expect(outcome).toEqual({ status: "completed", organizationsDiscovered: 1, organizationsQualified: 1 });
    expect(persistDiscoveryResultMock).toHaveBeenCalledWith(tenantDb, "tenant-1", "project-1", "s2", expect.anything());
  });

  it("one source succeeds and another fails -> overall status 'partial', real organizations are kept (never discarded for an unrelated source's failure)", async () => {
    const tenantDb = tenantDbMock();
    runDiscoveryWaterfallMock.mockResolvedValue({
      result: { organizations: [{ name: "Acme Co" }] },
      answeredBySourceId: "s1",
      attempts: [
        { provider: "school in India", status: "success", durationMs: 800 },
        { provider: "college in India", status: "error", error: "timeout", durationMs: 20000 },
      ],
    });
    persistDiscoveryResultMock.mockResolvedValue({ organizations: [{ id: "org-1" }] });
    evaluateLeadQualificationMock.mockResolvedValue({ qualified: true });
    classifyDiscoveryWaterfallOutcomeMock.mockReturnValue({
      status: "partial",
      errorMessage: 'Found organizations via "school in India", but 1 of 2 discovery source(s) failed: college in India: timeout',
    });

    const outcome = await runDiscoveryPipelineForProject(tenantDb as never, eligibleProject(), "run-1", modules());

    expect(outcome).toEqual({ status: "partial", organizationsDiscovered: 1, organizationsQualified: 1 });
    const updateCall = tenantDb.query.mock.calls.find((c: unknown[]) => String(c[0]).includes("UPDATE weekly_discovery_runs") && String(c[0]).includes("SET status"));
    expect(updateCall![1][0]).toBe("partial");
    expect(String(updateCall![1][3])).toContain("college in India");
  });
});

describe("runDiscoveryPipelineForProject — Sprint 1.5 directory-to-institution extraction", () => {
  function tenantDbMock() {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: "s1", name: "engineering colleges India (Tavily)", connector_type: "licensed_api", enabled: true }] });
    query.mockResolvedValue({ rowCount: 1, rows: [] });
    return { query };
  }

  function modules() {
    return {
      discoveryRun: {
        runDiscoveryWaterfall: runDiscoveryWaterfallMock,
        persistDiscoveryResult: persistDiscoveryResultMock,
        persistDiscoverySourceAttempts: persistDiscoverySourceAttemptsMock,
        classifyDiscoveryWaterfallOutcome: classifyDiscoveryWaterfallOutcomeMock,
      },
      leadQualification: { evaluateLeadQualification: evaluateLeadQualificationMock },
      companyIcpMatching: { matchOrganizationToIcp: matchOrganizationToIcpMock },
      hunterContactDiscovery: {
        discoverContactsForOrganization: discoverContactsForOrganizationMock,
        verifyContactEmail: verifyContactEmailMock,
      },
    } as never;
  }

  const directoryOrgRow = {
    id: "dir-1",
    name: "Top Private Engineering Colleges in India 2026: Ranking",
    domain: null,
    source_url: "https://collegedunia.com/engineering-colleges-in-india",
    discovery_source_id: "s1",
    website_source_classification: "directory_listing",
  };

  it("extracts a real institution candidate from a directory page, resolves its official site, and promotes it into the SAME qualification pipeline once it clears all three verification gates", async () => {
    const tenantDb = tenantDbMock();
    runDiscoveryWaterfallMock.mockResolvedValue({
      result: { organizations: [{ name: directoryOrgRow.name }] },
      answeredBySourceId: "s1",
      attempts: [{ provider: "engineering colleges India (Tavily)", status: "success", durationMs: 500 }],
    });
    classifyDiscoveryWaterfallOutcomeMock.mockReturnValue({ status: "completed", errorMessage: null });

    persistDiscoveryResultMock
      .mockResolvedValueOnce({ organizations: [directoryOrgRow] }) // main discovery result
      .mockResolvedValueOnce({ organizations: [{ id: "org-2", name: "ABC Institute of Technology", domain: "abc.edu" }] }); // extracted candidate

    extractInstitutionCandidatesMock.mockResolvedValue({
      directoryUrl: directoryOrgRow.source_url,
      candidates: [{ name: "ABC Institute of Technology", listingUrl: "https://collegedunia.com/college/abc", matchedTrigger: "institute of technology" }],
      skipped: [],
    });
    tavilyDiscoverMock.mockResolvedValue({
      organizations: [{ name: "ABC Institute of Technology", domain: "abc.edu", sourceUrl: "https://abc.edu", discoveredAt: new Date().toISOString(), rawMetadata: {} }],
      contacts: {},
    });
    verifyOrganizationWebsiteMock.mockResolvedValue({
      status: "verified",
      reason: "test",
      evidenceText: "ABC Institute of Technology offers B.Tech in Computer Science Engineering with a dedicated Training and Placement Cell.",
    });
    evaluateLeadQualificationMock.mockResolvedValue({ qualified: true });

    const outcome = await runDiscoveryPipelineForProject(tenantDb as never, eligibleProject(), "run-1", modules());

    // The directory row itself (domain: null) and the newly-promoted
    // institution candidate both count — the directory publisher is never
    // excluded from the count by DELETING it, only ever by never being
    // promoted past 'needs_review' (asserted via the extraction call + the
    // explicit non-domain UPDATE path below).
    expect(outcome.organizationsDiscovered).toBe(2);
    expect(extractInstitutionCandidatesMock).toHaveBeenCalledWith(expect.any(String), directoryOrgRow.source_url, expect.objectContaining({ icpTerms: expect.any(Array) }));
    expect(tavilyDiscoverMock).toHaveBeenCalledWith(
      expect.objectContaining({ query: "ABC Institute of Technology official website" }),
      expect.anything(),
    );
    // The extracted candidate is persisted via the SAME persistDiscoveryResult
    // call every other organization uses — never a second persistence path.
    expect(persistDiscoveryResultMock).toHaveBeenCalledTimes(2);
    expect(persistDiscoveryResultMock.mock.calls[1][3]).toBe("s1"); // same discovery_source_id as the directory row
    // It joins the normal qualification pipeline (evaluateLeadQualification
    // called for it, same as any other organization).
    expect(evaluateLeadQualificationMock).toHaveBeenCalledWith(expect.anything(), "tenant-1", "project-1", "org-2", "icp-1");
  });

  it("never promotes an extracted candidate when no official website can be resolved — UPDATEs it to needs_review instead of joining qualification", async () => {
    const tenantDb = tenantDbMock();
    runDiscoveryWaterfallMock.mockResolvedValue({
      result: { organizations: [{ name: directoryOrgRow.name }] },
      answeredBySourceId: "s1",
      attempts: [{ provider: "engineering colleges India (Tavily)", status: "success", durationMs: 500 }],
    });
    classifyDiscoveryWaterfallOutcomeMock.mockReturnValue({ status: "completed", errorMessage: null });

    persistDiscoveryResultMock
      .mockResolvedValueOnce({ organizations: [directoryOrgRow] })
      .mockResolvedValueOnce({ organizations: [{ id: "org-3", name: "Unknown Institute", domain: null }] });

    extractInstitutionCandidatesMock.mockResolvedValue({
      directoryUrl: directoryOrgRow.source_url,
      candidates: [{ name: "Unknown Institute", listingUrl: "https://collegedunia.com/college/unknown", matchedTrigger: "institute" }],
      skipped: [],
    });
    tavilyDiscoverMock.mockResolvedValue({ organizations: [], contacts: {} }); // no official domain resolvable

    const outcome = await runDiscoveryPipelineForProject(tenantDb as never, eligibleProject(), "run-1", modules());

    expect(outcome.organizationsDiscovered).toBe(1); // only the directory row itself — the candidate never joined
    expect(evaluateLeadQualificationMock).not.toHaveBeenCalledWith(expect.anything(), "tenant-1", "project-1", "org-3", expect.anything());
    const needsReviewUpdate = tenantDb.query.mock.calls.find(
      (c: unknown[]) => String(c[0]).includes("SET status = 'needs_review'") && (c[1] as unknown[])?.includes("org-3"),
    );
    expect(needsReviewUpdate).toBeDefined();
    expect(String(needsReviewUpdate![1][0])).toContain("No official website could be independently identified");
  });

  it("one malformed directory page does not abort the run — extraction failure is recorded, not thrown", async () => {
    const tenantDb = tenantDbMock();
    runDiscoveryWaterfallMock.mockResolvedValue({
      result: { organizations: [{ name: directoryOrgRow.name }] },
      answeredBySourceId: "s1",
      attempts: [{ provider: "engineering colleges India (Tavily)", status: "success", durationMs: 500 }],
    });
    classifyDiscoveryWaterfallOutcomeMock.mockReturnValue({ status: "completed", errorMessage: null });
    persistDiscoveryResultMock.mockResolvedValueOnce({ organizations: [directoryOrgRow] });
    extractInstitutionCandidatesMock.mockRejectedValue(new Error("crawl4ai connection refused"));

    const outcome = await runDiscoveryPipelineForProject(tenantDb as never, eligibleProject(), "run-1", modules());

    // The run completes normally; the directory_extraction stage recorded
    // its own failure (recordStage's INSERT called with status 'failed')
    // rather than throwing out of the whole pipeline.
    expect(outcome.status).not.toBe("failed");
    const stageInsertCalls = tenantDb.query.mock.calls.filter((c: unknown[]) => String(c[0]).includes("INSERT INTO pipeline_stage_executions"));
    expect(stageInsertCalls.some((c: unknown[]) => (c[1] as unknown[]).includes("directory_extraction") && (c[1] as unknown[]).includes("failed"))).toBe(true);
  });
});

describe("runDiscoveryPipelineForProject — item 3: phone-verification wiring into contact correspondence", () => {
  function tenantDbMock() {
    const query = vi.fn(async (sql: string) => {
      if (/SELECT email, name, phone FROM discovered_contacts/.test(sql)) {
        return { rowCount: 1, rows: [{ email: "jane@acme.com", name: "Jane Doe", phone: "+1 415-555-0100" }] };
      }
      return { rowCount: 1, rows: [{ id: "s1", name: "a source", connector_type: "public_directory", enabled: true }] };
    });
    return { query };
  }

  function modules() {
    return {
      discoveryRun: {
        runDiscoveryWaterfall: runDiscoveryWaterfallMock,
        persistDiscoveryResult: persistDiscoveryResultMock,
        persistDiscoverySourceAttempts: persistDiscoverySourceAttemptsMock,
        classifyDiscoveryWaterfallOutcome: classifyDiscoveryWaterfallOutcomeMock,
      },
      leadQualification: { evaluateLeadQualification: evaluateLeadQualificationMock },
      companyIcpMatching: { matchOrganizationToIcp: matchOrganizationToIcpMock },
      hunterContactDiscovery: {
        discoverContactsForOrganization: discoverContactsForOrganizationMock,
        verifyContactEmail: verifyContactEmailMock,
      },
      contactCorrespondenceVerification: { verifyContactCorrespondence: verifyContactCorrespondenceMock },
      phoneVerification: realPhoneVerificationModule,
    } as never;
  }

  it("verifies a contact's real phone number (free-tier E.164 formatting) and passes the real result into contact correspondence, instead of the hardcoded null this used to always pass", async () => {
    const tenantDb = tenantDbMock();
    runDiscoveryWaterfallMock.mockResolvedValue({
      result: { organizations: [{ name: "Acme Co" }] },
      answeredBySourceId: "s1",
      attempts: [{ provider: "a source", status: "success", durationMs: 100 }],
    });
    classifyDiscoveryWaterfallOutcomeMock.mockReturnValue({ status: "completed", errorMessage: null });
    persistDiscoveryResultMock.mockResolvedValue({ organizations: [{ id: "org-1", name: "Acme Co", domain: "acme.com" }] });
    evaluateLeadQualificationMock.mockResolvedValue({ qualified: true });
    verifyOrganizationWebsiteMock.mockResolvedValue({ status: "not_configured", reason: "test", evidenceText: "" });
    discoverContactsForOrganizationMock.mockResolvedValue({ status: "succeeded", newContactIds: ["contact-1"] });
    verifyContactEmailMock.mockResolvedValue({ status: "succeeded", combinedStatus: "valid" });

    await runDiscoveryPipelineForProject(tenantDb as never, eligibleProject(), "run-1", modules());

    expect(verifyContactCorrespondenceMock).toHaveBeenCalledWith(
      tenantDb,
      expect.objectContaining({
        contactId: "contact-1",
        phoneVerification: expect.objectContaining({ normalized: "+14155550100", isPlausibleE164: true, provider: "format_e164" }),
      }),
    );
  });

  it("never fails contact verification when phone verification itself throws — degrades to phoneVerification: null", async () => {
    const tenantDb = tenantDbMock();
    runDiscoveryWaterfallMock.mockResolvedValue({
      result: { organizations: [{ name: "Acme Co" }] },
      answeredBySourceId: "s1",
      attempts: [{ provider: "a source", status: "success", durationMs: 100 }],
    });
    classifyDiscoveryWaterfallOutcomeMock.mockReturnValue({ status: "completed", errorMessage: null });
    persistDiscoveryResultMock.mockResolvedValue({ organizations: [{ id: "org-1", name: "Acme Co", domain: "acme.com" }] });
    evaluateLeadQualificationMock.mockResolvedValue({ qualified: true });
    verifyOrganizationWebsiteMock.mockResolvedValue({ status: "not_configured", reason: "test", evidenceText: "" });
    discoverContactsForOrganizationMock.mockResolvedValue({ status: "succeeded", newContactIds: ["contact-1"] });
    verifyContactEmailMock.mockResolvedValue({ status: "succeeded", combinedStatus: "valid" });

    const brokenPhoneModule = {
      buildPhoneVerificationWaterfallForTenant: vi.fn().mockRejectedValue(new Error("boom")),
      verifyPhone: vi.fn(),
    };
    const brokenModules = { ...modules(), phoneVerification: brokenPhoneModule } as never;

    const outcome = await runDiscoveryPipelineForProject(tenantDb as never, eligibleProject(), "run-1", brokenModules);

    expect(outcome.status).not.toBe("failed");
    expect(verifyContactCorrespondenceMock).toHaveBeenCalledWith(tenantDb, expect.objectContaining({ phoneVerification: null }));
  });
});

describe("runDiscoveryPipelineForProject — Sprint 1.5 gap fix: engineering-evidence check applies to EVERY organization, not just directory-extracted ones", () => {
  function tenantDbMock() {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: "s1", name: "engineering colleges India (Tavily)", connector_type: "licensed_api", enabled: true }] });
    query.mockResolvedValue({ rowCount: 1, rows: [] });
    return { query };
  }

  function modules() {
    return {
      discoveryRun: {
        runDiscoveryWaterfall: runDiscoveryWaterfallMock,
        persistDiscoveryResult: persistDiscoveryResultMock,
        persistDiscoverySourceAttempts: persistDiscoverySourceAttemptsMock,
        classifyDiscoveryWaterfallOutcome: classifyDiscoveryWaterfallOutcomeMock,
      },
      leadQualification: { evaluateLeadQualification: evaluateLeadQualificationMock },
      companyIcpMatching: { matchOrganizationToIcp: matchOrganizationToIcpMock },
      hunterContactDiscovery: {
        discoverContactsForOrganization: discoverContactsForOrganizationMock,
        verifyContactEmail: verifyContactEmailMock,
      },
    } as never;
  }

  it("downgrades a normally-discovered (non-directory) organization to needs_review when its identity is confirmed but no engineering-education evidence is found — live-found gap: 'MBA Colleges in Bangalore' previously reached status='new' untouched", async () => {
    const tenantDb = tenantDbMock();
    runDiscoveryWaterfallMock.mockResolvedValue({
      result: { organizations: [{ name: "MBA Colleges in Bangalore" }] },
      answeredBySourceId: "s1",
      attempts: [{ provider: "engineering colleges India (Tavily)", status: "success", durationMs: 500 }],
    });
    classifyDiscoveryWaterfallOutcomeMock.mockReturnValue({ status: "completed", errorMessage: null });
    persistDiscoveryResultMock.mockResolvedValue({
      organizations: [{ id: "org-1", name: "MBA Colleges in Bangalore", domain: "isbmb.ac.in", website_source_classification: "unknown" }],
    });
    verifyOrganizationWebsiteMock.mockResolvedValue({
      status: "verified",
      reason: "test",
      evidenceText: "ISBMB offers a 2-year full time MBA/PGDM program with specializations in Marketing, Finance and HR.",
    });
    evaluateLeadQualificationMock.mockResolvedValue({ qualified: false });

    await runDiscoveryPipelineForProject(tenantDb as never, eligibleProject(), "run-1", modules());

    const downgradeCall = tenantDb.query.mock.calls.find(
      (c: unknown[]) => String(c[0]).includes("SET status = 'needs_review'") && (c[1] as unknown[])?.includes("org-1"),
    );
    expect(downgradeCall).toBeDefined();
    expect(String(downgradeCall![1][0])).toContain("no engineering/technical-education evidence");
  });

  it("does NOT downgrade an organization whose crawled content genuinely carries engineering-education evidence", async () => {
    const tenantDb = tenantDbMock();
    runDiscoveryWaterfallMock.mockResolvedValue({
      result: { organizations: [{ name: "VIT Chennai" }] },
      answeredBySourceId: "s1",
      attempts: [{ provider: "engineering colleges India (Tavily)", status: "success", durationMs: 500 }],
    });
    classifyDiscoveryWaterfallOutcomeMock.mockReturnValue({ status: "completed", errorMessage: null });
    persistDiscoveryResultMock.mockResolvedValue({
      organizations: [{ id: "org-2", name: "VIT Chennai", domain: "vit.ac.in", website_source_classification: "unknown" }],
    });
    verifyOrganizationWebsiteMock.mockResolvedValue({
      status: "verified",
      reason: "test",
      evidenceText: "VIT Chennai is a premier Institute of Technology offering B.Tech programs with a dedicated Training and Placement Cell.",
    });
    evaluateLeadQualificationMock.mockResolvedValue({ qualified: true });

    await runDiscoveryPipelineForProject(tenantDb as never, eligibleProject(), "run-1", modules());

    const downgradeCall = tenantDb.query.mock.calls.find(
      (c: unknown[]) => String(c[0]).includes("SET status = 'needs_review'") && (c[1] as unknown[])?.includes("org-2"),
    );
    expect(downgradeCall).toBeUndefined();
  });
});

describe("runDiscoveryPipelineForProject — Sprint 1.6 Workstream 1: ICP-aware query reconciliation", () => {
  function modules() {
    return {
      discoveryRun: {
        runDiscoveryWaterfall: runDiscoveryWaterfallMock,
        persistDiscoveryResult: persistDiscoveryResultMock,
        persistDiscoverySourceAttempts: persistDiscoverySourceAttemptsMock,
        classifyDiscoveryWaterfallOutcome: classifyDiscoveryWaterfallOutcomeMock,
      },
      leadQualification: { evaluateLeadQualification: evaluateLeadQualificationMock },
      companyIcpMatching: { matchOrganizationToIcp: matchOrganizationToIcpMock },
      hunterContactDiscovery: {
        discoverContactsForOrganization: discoverContactsForOrganizationMock,
        verifyContactEmail: verifyContactEmailMock,
      },
    } as never;
  }

  it("rewrites a licensed_api source's generic, no-engineering-term query to one derived from the project's REAL saved ICP name + geography (live root-cause fix: 'college training and placement departments India' matched MBA colleges)", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [
          {
            id: "s-generic",
            name: "College training and placement departments in India (Tavily)",
            connector_type: "licensed_api",
            enabled: true,
            config: { provider: "tavily", industry: "college training and placement departments", geography: "India" },
          },
        ],
      })
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ name: "Engineering Colleges & Placement Offices (Bulk Academy Seats)", firmographics: { geography: "India" } }],
      });
    query.mockResolvedValue({ rowCount: 1, rows: [] });
    const tenantDb = { query };

    runDiscoveryWaterfallMock.mockResolvedValue({ result: { organizations: [] }, answeredBySourceId: null, attempts: [] });
    classifyDiscoveryWaterfallOutcomeMock.mockReturnValue({ status: "completed", errorMessage: null });

    await runDiscoveryPipelineForProject(tenantDb as never, eligibleProject(), "run-1", modules());

    const updateCall = query.mock.calls.find((c: unknown[]) => String(c[0]).includes("UPDATE discovery_sources SET config"));
    expect(updateCall).toBeDefined();
    const newConfig = JSON.parse(updateCall![1][0] as string);
    expect(newConfig.query).toContain("Engineering Colleges");
    expect(newConfig.query).not.toBe("college training and placement departments India");

    // The SAME regenerated config is used for THIS run's actual waterfall
    // call — not just persisted for next time.
    const waterfallSources = runDiscoveryWaterfallMock.mock.calls[0][0] as { config: { query?: string } }[];
    expect(waterfallSources[0].config.query).toContain("Engineering Colleges");
  });

  it("resolves the project's live ICP geography fresh on every run and passes geographyAreas through to the waterfall override — live Stage 5 bug fix ('geography is required for a public directory search', composite 'India (Bengaluru, Hyderabad, ... and nationwide remote)' geography)", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [
          {
            id: "s-pd",
            name: "Business & institution directories (OpenStreetMap)",
            connector_type: "public_directory",
            enabled: true,
            config: { industry: "college", geography: "" },
          },
        ],
      })
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [
          {
            name: "Engineering Colleges & Placement Offices (Bulk Academy Seats)",
            firmographics: {
              geography: "India (Bengaluru, Hyderabad, Chennai, Mumbai, Pune, Delhi NCR, and nationwide remote)",
            },
          },
        ],
      });
    query.mockResolvedValue({ rowCount: 1, rows: [] });
    const tenantDb = { query };

    runDiscoveryWaterfallMock.mockResolvedValue({ result: { organizations: [] }, answeredBySourceId: null, attempts: [] });
    classifyDiscoveryWaterfallOutcomeMock.mockReturnValue({ status: "completed", errorMessage: null });

    await runDiscoveryPipelineForProject(tenantDb as never, eligibleProject(), "run-1", modules());

    expect(runDiscoveryWaterfallMock).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({
        geography: "India (Bengaluru, Hyderabad, Chennai, Mumbai, Pune, Delhi NCR, and nationwide remote)",
        geographyAreas: ["Bengaluru", "Hyderabad", "Chennai", "Mumbai", "Pune", "Delhi NCR"],
      }),
      expect.anything(),
    );
  });

  it("never overrides a source that already has a curated config.query", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [
          {
            id: "s-curated",
            name: "Engineering colleges in India (Tavily)",
            connector_type: "licensed_api",
            enabled: true,
            config: { provider: "tavily", query: "engineering colleges in India official website" },
          },
        ],
      })
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ name: "Engineering Colleges", firmographics: { geography: "India" } }] });
    query.mockResolvedValue({ rowCount: 1, rows: [] });
    const tenantDb = { query };

    runDiscoveryWaterfallMock.mockResolvedValue({ result: { organizations: [] }, answeredBySourceId: null, attempts: [] });
    classifyDiscoveryWaterfallOutcomeMock.mockReturnValue({ status: "completed", errorMessage: null });

    await runDiscoveryPipelineForProject(tenantDb as never, eligibleProject(), "run-1", modules());

    const updateCall = query.mock.calls.find((c: unknown[]) => String(c[0]).includes("UPDATE discovery_sources SET config"));
    expect(updateCall).toBeUndefined();
  });
});
