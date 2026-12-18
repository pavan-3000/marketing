import { describe, it, expect } from "vitest";
import {
  buildStageSummaries,
  currentStageId,
  computeCounters,
  buildSourceActivity,
  buildActivityFeed,
  isRunStale,
  type StageExecutionRow,
} from "../src/lib/discoveryRunProgress.js";

function row(overrides: Partial<StageExecutionRow> & Pick<StageExecutionRow, "stage" | "status">): StageExecutionRow {
  return {
    organization_id: null,
    detail: {},
    error_message: null,
    started_at: "2026-01-01T00:00:00.000Z",
    completed_at: "2026-01-01T00:01:00.000Z",
    ...overrides,
  };
}

describe("buildStageSummaries", () => {
  it("marks every stage waiting when nothing has run yet (run still 'running')", () => {
    const summaries = buildStageSummaries([], "running");
    expect(summaries.every((s) => s.status === "waiting")).toBe(true);
  });

  it("marks an earlier stage completed once a later stage has real activity, without claiming every org finished it", () => {
    const rows: StageExecutionRow[] = [
      row({ stage: "discovery_source_attempt", status: "succeeded" }),
      row({ stage: "company_verification", status: "succeeded", organization_id: "org-1" }),
      row({ stage: "icp_matching", status: "succeeded", organization_id: "org-1" }),
      row({ stage: "decision_maker_discovery", status: "succeeded", organization_id: "org-1", detail: { status: "found" } }),
    ];
    const summaries = buildStageSummaries(rows, "running");
    const byId = Object.fromEntries(summaries.map((s) => [s.id, s]));
    expect(byId.discovering_organizations.status).toBe("completed");
    expect(byId.verifying_companies.status).toBe("completed");
    expect(byId.identifying_decision_makers.status).toBe("running"); // the current, most-recent stage with no later activity yet
    expect(byId.verifying_contacts.status).toBe("waiting");
    expect(byId.qualifying_leads.status).toBe("waiting");
  });

  it("never marks a stage failed while the run is still active, even if every attempt so far failed (might recover on another org)", () => {
    const rows: StageExecutionRow[] = [row({ stage: "company_verification", status: "failed", organization_id: "org-1" })];
    const summaries = buildStageSummaries(rows, "running");
    const stage = summaries.find((s) => s.id === "verifying_companies")!;
    expect(stage.status).toBe("running");
  });

  it("marks a stage genuinely failed once the run is terminal and that stage never succeeded and nothing progressed past it", () => {
    const rows: StageExecutionRow[] = [row({ stage: "company_verification", status: "failed", organization_id: "org-1" })];
    const summaries = buildStageSummaries(rows, "failed");
    const stage = summaries.find((s) => s.id === "verifying_companies")!;
    expect(stage.status).toBe("failed");
  });

  it("marks every untouched stage 'skipped' (not 'waiting') once the run reaches a terminal state", () => {
    const rows: StageExecutionRow[] = [row({ stage: "discovery_source_attempt", status: "succeeded" })];
    const summaries = buildStageSummaries(rows, "completed");
    expect(summaries.find((s) => s.id === "verifying_companies")!.status).toBe("skipped");
  });
});

describe("currentStageId", () => {
  it("returns null when nothing has happened yet", () => {
    expect(currentStageId(buildStageSummaries([], "running"))).toBeNull();
  });

  it("returns the one actively-running stage", () => {
    const rows: StageExecutionRow[] = [row({ stage: "company_verification", status: "succeeded", organization_id: "org-1" })];
    expect(currentStageId(buildStageSummaries(rows, "running"))).toBe("verifying_companies");
  });
});

describe("computeCounters — every number traced to a real detail field, never a project-wide substitute", () => {
  it("counts real verified companies, found decision-makers, verified contacts and qualified/disqualified orgs", () => {
    const rows: StageExecutionRow[] = [
      row({ stage: "company_verification", status: "succeeded", organization_id: "org-1", detail: { status: "verified" } }),
      row({ stage: "company_verification", status: "succeeded", organization_id: "org-2", detail: { status: "unverified" } }),
      row({ stage: "decision_maker_discovery", status: "succeeded", organization_id: "org-1", detail: { status: "found" } }),
      row({ stage: "contact_verification", status: "succeeded", organization_id: "org-1", detail: { contactId: "c1", combinedStatus: "verified" } }),
      row({ stage: "qualification", status: "succeeded", organization_id: "org-1", detail: { qualified: true } }),
      row({ stage: "qualification", status: "succeeded", organization_id: "org-2", detail: { qualified: false } }),
    ];
    const counters = computeCounters(rows);
    expect(counters.organizationsDiscovered).toBe(2);
    expect(counters.companiesVerified).toBe(1); // org-2 ran verification but wasn't actually 'verified'
    expect(counters.decisionMakersIdentified).toBe(1);
    expect(counters.contactsVerified).toBe(1);
    expect(counters.qualifiedLeads).toBe(1);
    expect(counters.disqualified).toBe(1);
  });

  it("returns all-zero counters honestly on an empty run, never fabricating a number", () => {
    expect(computeCounters([])).toEqual({
      organizationsDiscovered: 0,
      companiesVerified: 0,
      decisionMakersIdentified: 0,
      contactsVerified: 0,
      qualifiedLeads: 0,
      disqualified: 0,
      companiesNeedingReview: 0,
      relevantDecisionMakers: 0,
    });
  });

  it("counts companiesNeedingReview from needs_review detail.status, without double-counting into companiesVerified", () => {
    const rows: StageExecutionRow[] = [
      row({ stage: "company_verification", status: "succeeded", organization_id: "org-1", detail: { status: "needs_review" } }),
      row({ stage: "company_verification", status: "succeeded", organization_id: "org-2", detail: { status: "verified" } }),
    ];
    const counters = computeCounters(rows);
    expect(counters.companiesNeedingReview).toBe(1);
    expect(counters.companiesVerified).toBe(1);
    // org-1 must appear in exactly one of the two sets, never both.
    expect(counters.companiesNeedingReview + counters.companiesVerified).toBe(2);
  });

  it("uses the MOST RECENT company_verification row per org for companiesNeedingReview, never a stale earlier outcome", () => {
    const rows: StageExecutionRow[] = [
      row({
        stage: "company_verification",
        status: "succeeded",
        organization_id: "org-1",
        detail: { status: "needs_review" },
        started_at: "2026-01-01T00:00:00.000Z",
        completed_at: "2026-01-01T00:01:00.000Z",
      }),
      row({
        stage: "company_verification",
        status: "succeeded",
        organization_id: "org-1",
        detail: { status: "verified" },
        started_at: "2026-01-01T00:02:00.000Z",
        completed_at: "2026-01-01T00:03:00.000Z",
      }),
    ];
    const counters = computeCounters(rows);
    expect(counters.companiesNeedingReview).toBe(0);
    expect(counters.companiesVerified).toBe(1);
  });

  it("counts relevantDecisionMakers only for bestContactClassification === 'decision_maker', never for influencer/other categories", () => {
    const rows: StageExecutionRow[] = [
      row({
        stage: "decision_maker_discovery",
        status: "succeeded",
        organization_id: "org-1",
        detail: { status: "found", bestContactClassification: "decision_maker" },
      }),
      row({
        stage: "decision_maker_discovery",
        status: "succeeded",
        organization_id: "org-2",
        detail: { status: "found", bestContactClassification: "influencer" },
      }),
      row({
        stage: "decision_maker_discovery",
        status: "succeeded",
        organization_id: "org-3",
        detail: { status: "found", bestContactClassification: "department_contact" },
      }),
    ];
    const counters = computeCounters(rows);
    // All three orgs found SOME contact (the existing binary counter), but
    // only org-1's best contact is specifically a decision_maker.
    expect(counters.decisionMakersIdentified).toBe(3);
    expect(counters.relevantDecisionMakers).toBe(1);
  });
});

describe("buildSourceActivity", () => {
  it("never fabricates a candidate count the data doesn't carry", () => {
    const rows: StageExecutionRow[] = [
      row({ stage: "discovery_source_attempt", status: "succeeded", detail: { sourceName: "Tavily", connectorType: "licensed_api", outcome: "success", durationMs: 1200 } }),
    ];
    const activity = buildSourceActivity(rows);
    expect(activity).toHaveLength(1);
    expect(activity[0].sourceName).toBe("Tavily");
    expect(activity[0]).not.toHaveProperty("candidatesFound");
  });

  it("surfaces the coarse errorCategory discoveryRun.ts already computed, so the UI can show actionable guidance instead of only the raw provider error", () => {
    const rows: StageExecutionRow[] = [
      row({
        stage: "discovery_source_attempt",
        status: "failed",
        detail: { sourceName: "Business & institution directories (OpenStreetMap)", connectorType: "public_directory", outcome: "error", errorCategory: "missing_geography" },
        error_message: "geography is required for a public directory search",
      }),
    ];
    const activity = buildSourceActivity(rows);
    expect(activity[0].errorCategory).toBe("missing_geography");
  });
});

describe("buildActivityFeed", () => {
  it("produces a readable, newest-first message per real row, using the org's real name when known", () => {
    const rows: StageExecutionRow[] = [
      row({ stage: "company_verification", status: "succeeded", organization_id: "org-1", completed_at: "2026-01-01T00:01:00.000Z" }),
      row({ stage: "qualification", status: "succeeded", organization_id: "org-1", detail: { qualified: true }, completed_at: "2026-01-01T00:05:00.000Z" }),
    ];
    const feed = buildActivityFeed(rows, new Map([["org-1", "Acme Corp"]]));
    expect(feed[0].message).toContain("Acme Corp");
    expect(feed[0].message).toContain("completed");
    expect(new Date(feed[0].timestamp).getTime()).toBeGreaterThan(new Date(feed[1].timestamp).getTime());
  });
});

describe("isRunStale", () => {
  it("is never stale for a non-running run", () => {
    expect(isRunStale("completed", null)).toBe(false);
  });

  it("is stale when running with no heartbeat at all", () => {
    expect(isRunStale("running", null)).toBe(true);
  });

  it("is stale once last_heartbeat_at is older than the threshold", () => {
    const now = new Date("2026-01-01T00:10:00.000Z");
    expect(isRunStale("running", "2026-01-01T00:00:00.000Z", now, 60_000)).toBe(true);
  });

  it("is not stale when the heartbeat is recent", () => {
    const now = new Date("2026-01-01T00:00:30.000Z");
    expect(isRunStale("running", "2026-01-01T00:00:00.000Z", now, 60_000)).toBe(false);
  });
});
