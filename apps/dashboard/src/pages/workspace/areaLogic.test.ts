import { describe, expect, it } from "vitest";
import type { IntegrationEntry } from "../../api/types";
import {
  approvalStatus,
  campaignCounts,
  cappedCount,
  channelStatus,
  discoveryStatus,
  icpStatus,
  nextActions,
  publishedLandingPages,
  queueStatus,
  scoringStatus,
  sendingStatus,
} from "./areaLogic";
import { AREA_WORKFLOWS, MODULE_DESCRIPTIONS } from "./areaConfig";
import { buildNavGroups, flattenNavItems } from "../../components/shell/navConfig";

const entry = (provider: string, status: string, label = provider): IntegrationEntry =>
  ({ provider, status, label, category: "", scopes: [], config: {}, hasSecret: false, real: true, updatedAt: null }) as unknown as IntegrationEntry;

describe("workspace step status never guesses", () => {
  it("treats a failed or missing load as not checked, never done", () => {
    for (const s of [icpStatus(null), discoveryStatus(null), scoringStatus(null), queueStatus(null), sendingStatus(null), channelStatus(null), approvalStatus(null), publishedLandingPages(null)]) {
      expect(s.state).toBe("unknown");
    }
  });

  it("counts the ideal customer step done only when a profile is marked main", () => {
    expect(icpStatus([{ is_primary: false }]).state).toBe("todo");
    expect(icpStatus([{ is_primary: false }, { is_primary: true }]).state).toBe("done");
  });

  it("needs a switched-on search source for discovery", () => {
    expect(discoveryStatus([{ enabled: false }]).state).toBe("todo");
    expect(discoveryStatus([{ enabled: true }]).state).toBe("done");
  });

  it("needs an active scoring rule", () => {
    expect(scoringStatus([{ is_active: false }]).state).toBe("todo");
    expect(scoringStatus([{ is_active: true }]).state).toBe("done");
  });

  it("counts landing pages as done only when one is published", () => {
    expect(publishedLandingPages([{ status: "draft" }]).state).toBe("todo");
    expect(publishedLandingPages([{ status: "published" }]).state).toBe("done");
  });

  it("needs both SPF and DKIM to pass for sending", () => {
    expect(sendingStatus([{ spf_status: "pass", dkim_status: "unchecked" }]).state).toBe("todo");
    expect(sendingStatus([{ spf_status: "pass", dkim_status: "pass" }]).state).toBe("done");
  });

  it("only counts Listmonk, Chatwoot or Postiz as connected channels", () => {
    expect(channelStatus([entry("twenty", "connected"), entry("listmonk", "pending_setup")]).state).toBe("todo");
    expect(channelStatus([entry("postiz", "connected", "Postiz")]).note).toBe("Connected: Postiz");
  });

  it("counts approval done only for approved campaigns, not pending ones", () => {
    const pending = campaignCounts([{ status: "pending_approval" }, { status: "draft" }]);
    expect(pending).toMatchObject({ total: 2, pending: 1, approved: 0 });
    expect(approvalStatus(pending).state).toBe("todo");
    expect(approvalStatus(campaignCounts([{ status: "approved" }])).state).toBe("done");
  });

  it("suggests the first open steps in order, skipping unchecked ones", () => {
    const steps = [{ key: "a" }, { key: "b" }, { key: "c" }, { key: "d" }, { key: "e" }];
    const st = { a: { state: "done", note: "" }, b: { state: "unknown", note: "" }, c: { state: "todo", note: "" }, d: { state: "todo", note: "" }, e: { state: "todo", note: "" } } as const;
    expect(nextActions(steps, st, 2).map((s) => s.key)).toEqual(["c", "d"]);
  });

  it("shows 200+ when a list hit the 200-row cap", () => {
    expect(cappedCount(new Array(200).fill(0))).toBe("200+");
    expect(cappedCount([1, 2])).toBe("2");
    expect(cappedCount(null)).toBeNull();
  });
});

describe("workspace overview copy", () => {
  const nav = flattenNavItems(buildNavGroups("t", "p"));
  it("links every guided step to a real menu page", () => {
    for (const steps of Object.values(AREA_WORKFLOWS)) {
      for (const s of steps) expect(nav.some((i) => i.id === s.moduleId), s.moduleId).toBe(true);
    }
  });
  it("describes every page in the four workspace areas", () => {
    const groups = buildNavGroups("t", "p");
    const items = ["acquisition", "marketing", "engagement", "sales"].flatMap(
      (id) => groups.find((g) => g.id === id)!.items.filter((i) => !i.id.endsWith("-overview")),
    );
    for (const i of items) expect(MODULE_DESCRIPTIONS[i.id], i.id).toBeTruthy();
  });
});
