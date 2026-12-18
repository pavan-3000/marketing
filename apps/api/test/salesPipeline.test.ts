import { describe, it, expect } from "vitest";
import { assertValidDealStageTransition, DEAL_STAGES, TERMINAL_DEAL_STAGES } from "../src/lib/salesPipeline.js";

/**
 * Core Hardening Sprint Priority 3: direct unit tests for the one real
 * stage-transition rule this codebase enforces (terminal states are truly
 * terminal), now extracted as its own named function out of routes/deals.ts.
 * See that function's own header comment for why a stricter forward-only
 * state machine and sales_pipeline_setup.active_stage_keys enforcement were
 * both deliberately NOT added.
 */
describe("assertValidDealStageTransition", () => {
  it("allows any non-terminal stage to move to any other non-terminal stage, forward or backward", () => {
    expect(() => assertValidDealStageTransition("new_lead", "qualified")).not.toThrow();
    expect(() => assertValidDealStageTransition("negotiation", "contacted")).not.toThrow(); // legitimate backward re-engagement
    expect(() => assertValidDealStageTransition("proposal_sent", "negotiation")).not.toThrow();
  });

  it("allows any non-terminal stage to move to 'won' or 'lost'", () => {
    for (const stage of DEAL_STAGES.filter((s) => !TERMINAL_DEAL_STAGES.has(s))) {
      expect(() => assertValidDealStageTransition(stage, "won")).not.toThrow();
      expect(() => assertValidDealStageTransition(stage, "lost")).not.toThrow();
    }
  });

  it("allows re-sending the SAME terminal stage (e.g. patching wonReason without changing stage)", () => {
    expect(() => assertValidDealStageTransition("won", "won")).not.toThrow();
    expect(() => assertValidDealStageTransition("lost", "lost")).not.toThrow();
  });

  it("rejects moving a 'won' deal to any different stage", () => {
    for (const stage of DEAL_STAGES.filter((s) => s !== "won")) {
      expect(() => assertValidDealStageTransition("won", stage)).toThrow(/already reached the terminal stage 'won'/);
    }
  });

  it("rejects moving a 'lost' deal to any different stage", () => {
    for (const stage of DEAL_STAGES.filter((s) => s !== "lost")) {
      expect(() => assertValidDealStageTransition("lost", stage)).toThrow(/already reached the terminal stage 'lost'/);
    }
  });
});
