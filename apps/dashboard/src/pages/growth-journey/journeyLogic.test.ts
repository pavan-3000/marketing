import { describe, expect, it } from "vitest";
import type { JourneyStage, JourneyStageKey } from "../../api/types";
import { JOURNEY_STAGE_KEYS, STAGE_GUIDE, greetingName, journeyMode, nextStageKey, stageDisclosure, stageRoutePath, stageState } from "./journeyLogic";

function stage(key: JourneyStageKey, overrides: Partial<JourneyStage> = {}): JourneyStage {
  return {
    key,
    status: "not_started",
    evidence: "0 thing(s)",
    dismissed: false,
    lastViewedAt: null,
    route: "whatever",
    ...overrides,
  };
}

const ALL_COMPLETED: JourneyStage[] = JOURNEY_STAGE_KEYS.map((k) => stage(k, { status: "completed" }));

describe("stageRoutePath", () => {
  it("maps every stage key to a real frontend route, not the backend's route hint", () => {
    const P = "/tenants/t1/projects/p1";
    expect(stageRoutePath("business_setup", P)).toBe(`${P}/onboarding`);
    // Stage 2 opens Market Intelligence's own Overview tab (the default tab
    // with no `?tab=`), not the Growth Intelligence Report tab — that tab's
    // empty-state stack was the actual Stage 2 navigation bug being fixed.
    expect(stageRoutePath("market_intelligence", P)).toBe(`${P}/market-intelligence`);
    expect(stageRoutePath("visitor_analytics", P)).toBe(`${P}/site-analytics`);
    expect(stageRoutePath("icp", P)).toBe(`${P}/icp-workspace`);
    expect(stageRoutePath("lead_generation", P)).toBe(`${P}/discovery`);
    expect(stageRoutePath("marketing_engagement", P)).toBe(`${P}/campaigns`);
    expect(stageRoutePath("outreach", P)).toBe(`${P}/follow-ups`);
    expect(stageRoutePath("sales_conversion", P)).toBe(`${P}/sales-pipeline`);
    expect(stageRoutePath("growth_optimization", P)).toBe(`${P}/growth-optimization`);
  });
});

describe("journeyMode", () => {
  it("is guided when any stage is still actionable", () => {
    const stages = JOURNEY_STAGE_KEYS.map((k) => stage(k));
    expect(journeyMode(stages)).toBe("guided");
  });

  it("is condensed once every stage is completed (100%)", () => {
    expect(journeyMode(ALL_COMPLETED)).toBe("condensed");
  });

  it("is condensed when the only remaining stages are dismissed, not completed", () => {
    const stages = JOURNEY_STAGE_KEYS.map((k, i) => (i === 0 ? stage(k, { dismissed: true }) : stage(k, { status: "completed" })));
    expect(journeyMode(stages)).toBe("condensed");
  });

  it("stays guided if even one stage is neither completed nor dismissed", () => {
    const stages = JOURNEY_STAGE_KEYS.map((k, i) =>
      i === JOURNEY_STAGE_KEYS.length - 1 ? stage(k) : stage(k, { status: "completed" }),
    );
    expect(journeyMode(stages)).toBe("guided");
  });
});

describe("stageDisclosure", () => {
  it("expands the current stage and the next one, collapses the rest", () => {
    // business_setup, market_intelligence, visitor_analytics completed (indices 0-2); icp (index 3) is current.
    const stages = JOURNEY_STAGE_KEYS.map((k, i) => stage(k, { status: i < 3 ? "completed" : "not_started" }));
    const disclosure = stageDisclosure(stages, "icp");
    expect(disclosure.get("business_setup")).toBe("completed");
    expect(disclosure.get("market_intelligence")).toBe("completed");
    expect(disclosure.get("visitor_analytics")).toBe("completed");
    expect(disclosure.get("icp")).toBe("current");
    expect(disclosure.get("lead_generation")).toBe("next");
    expect(disclosure.get("marketing_engagement")).toBe("future");
    expect(disclosure.get("outreach")).toBe("future");
    expect(disclosure.get("sales_conversion")).toBe("future");
    expect(disclosure.get("growth_optimization")).toBe("future");
  });

  it("skips a dismissed stage when picking the 'next' preview", () => {
    // business_setup, market_intelligence, visitor_analytics completed (indices 0-2); icp (index 3) dismissed.
    const stages = JOURNEY_STAGE_KEYS.map((k, i) =>
      stage(k, {
        status: i < 3 ? "completed" : "not_started",
        dismissed: i === 3,
      }),
    );
    // current is still "icp" (index 3) per the API's currentStage contract even though dismissed stages
    // are skipped for *next*; this test only exercises the disclosure map's own next-skipping logic.
    const disclosure = stageDisclosure(stages, "icp");
    expect(disclosure.get("icp")).toBe("current");
    expect(disclosure.get("lead_generation")).toBe("next");
  });

  it("marks every stage completed when the journey is fully done", () => {
    const disclosure = stageDisclosure(ALL_COMPLETED, "growth_optimization");
    for (const k of JOURNEY_STAGE_KEYS) expect(disclosure.get(k)).toBe("completed");
  });
});

describe("Growth Journey guide", () => {
  it("has a description, tasks, call to action and expected result for all 9 stages", () => {
    expect(JOURNEY_STAGE_KEYS).toHaveLength(9);
    for (const key of JOURNEY_STAGE_KEYS) {
      const g = STAGE_GUIDE[key];
      expect(g.tasks.length, key).toBeGreaterThan(0);
      expect(g.cta, key).not.toBe("");
      expect(g.outcome, key).not.toBe("");
    }
  });

  it("uses the brief's wording for Business Setup", () => {
    expect(STAGE_GUIDE.business_setup.cta).toBe("Complete Business Setup");
    expect(STAGE_GUIDE.business_setup.description).toBe("Tell DevLauch about your business.");
  });

  it("points each stage at the next one, ending after Growth Optimization", () => {
    expect(nextStageKey("business_setup")).toBe("market_intelligence");
    expect(nextStageKey("growth_optimization")).toBeNull();
  });

  it("only shows a stage as complete when the data says so, never because it was opened", () => {
    const viewed = { key: "icp" as const, status: "not_started" as const, dismissed: false };
    expect(stageState(viewed, "business_setup")).toBe("upcoming");
    expect(stageState({ ...viewed, status: "completed" }, "icp")).toBe("completed");
    expect(stageState({ ...viewed, dismissed: true }, "icp")).toBe("skipped");
    expect(stageState(viewed, "icp")).toBe("current");
  });

  it("surfaces the backend's real in_progress status as its own state, distinct from current/upcoming", () => {
    const partial = { key: "icp" as const, status: "in_progress" as const, dismissed: false };
    // in_progress even when it's also the current recommended stage.
    expect(stageState(partial, "icp")).toBe("in_progress");
    // in_progress even when some OTHER stage is current.
    expect(stageState(partial, "business_setup")).toBe("in_progress");
    // An explicit dismissal still wins over real in_progress evidence.
    expect(stageState({ ...partial, dismissed: true }, "icp")).toBe("skipped");
  });

  it("greets by first name, or by email when there's no name", () => {
    expect(greetingName("Maya Patel", "maya@x.io")).toBe("Maya");
    expect(greetingName(null, "sam@x.io")).toBe("sam");
  });
});
