import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { activeGroupId, activeSubgroupId, buildNavGroups, isNavItemActive, searchNav } from "./navConfig";

const T = "t1";
const P = "p1";
const groups = buildNavGroups(T, P);
const items = groups.flatMap((g) => g.items);

describe("sidebar navigation", () => {
  it("uses the groups from the brief, in order", () => {
    // Project Overview is its own top-level group now (Navigation & Account
    // redesign) — it used to be buried inside Settings. My Workspace's old
    // single combined group was split into one top-level expandable group
    // per area (Acquisition/Marketing/Engagement/Sales & CRM), same plain
    // flat-list pattern as Settings — each area's own overview page also
    // carries a WorkspaceTabs strip to the same sub-pages.
    expect(groups.map((g) => g.label)).toEqual([
      "Growth Overview",
      "Project Overview",
      "Growth Journey",
      "Acquisition",
      "Marketing",
      "Engagement",
      "Sales & CRM",
      "AI Center",
      "Analytics",
      "Settings",
    ]);
  });

  it("links every clickable item to a route that exists in App.tsx", () => {
    const app = readFileSync(resolve(__dirname, "../../App.tsx"), "utf8");
    const routes = [...app.matchAll(/path="([^"]+)"/g)].map((m) => m[1] ?? "");
    const toRegex = (r: string) => new RegExp(`^${r.replace(/:[A-Za-z]+/g, "[^/]+")}$`);
    for (const item of items.filter((i) => !i.soon)) {
      const path = item.to.split("#")[0] ?? "";
      expect(routes.some((r) => toRegex(r).test(path)), `${item.label} → ${path}`).toBe(true);
    }
  });

  it("shows brief items without a page as Coming soon, with no link", () => {
    const soon = items.filter((i) => i.soon);
    expect(soon.map((i) => i.label)).toEqual(
      expect.arrayContaining(["Lead Magnets", "Contacts", "Deal Health", "Organization"]),
    );
    for (const i of soon) expect(i.to).toBe("");
  });

  it("hides Workflow Builder and Approval Center entirely — no route or page exists for either, so they're removed from customer navigation rather than shown as 'Soon' forever (sidebar consolidation)", () => {
    expect(items.some((i) => i.id === "workflow-builder")).toBe(false);
    expect(items.some((i) => i.id === "approvals")).toBe(false);
    expect(items.some((i) => i.label === "Workflow Builder")).toBe(false);
    expect(items.some((i) => i.label === "Approval Center")).toBe(false);
  });

  it("no longer lists Team & Permissions as a Settings placeholder — it's a real page now, reachable from the account menu", () => {
    expect(items.some((i) => i.id === "team")).toBe(false);
    expect(items.some((i) => i.label.includes("Team"))).toBe(false);
  });

  it("links Growth Journey to the real per-project route once a project is selected", () => {
    const item = items.find((i) => i.id === "growth-journey")!;
    expect(item.soon).toBeUndefined();
    expect(item.to).toBe(`/tenants/${T}/projects/${P}/growth-journey`);
  });

  it("falls back to a Coming soon placeholder for Growth Journey without a project", () => {
    const groupsNoProject = buildNavGroups(T, undefined);
    const item = groupsNoProject.flatMap((g) => g.items).find((i) => i.id === "growth-journey")!;
    expect(item.soon).toBe(true);
    expect(item.to).toBe("");
  });

  it("links Growth Overview to the real per-project route once a project is selected", () => {
    const item = items.find((i) => i.id === "growth-overview")!;
    expect(item.soon).toBeUndefined();
    expect(item.to).toBe(`/tenants/${T}/projects/${P}/growth-overview`);
  });

  it("falls back to a Coming soon placeholder for Growth Overview without a project", () => {
    const groupsNoProject = buildNavGroups(T, undefined);
    const item = groupsNoProject.flatMap((g) => g.items).find((i) => i.id === "growth-overview")!;
    expect(item.soon).toBe(true);
    expect(item.to).toBe("");
  });

  it("never highlights or searches Coming soon items", () => {
    const soon = items.find((i) => i.soon)!;
    expect(isNavItemActive(soon, "")).toBe(false);
    expect(searchNav(groups, "approval center").some((r) => r.item.soon)).toBe(false);
  });

  it("has no duplicate pages in the menu", () => {
    const targets = items.filter((i) => !i.soon).map((i) => i.to);
    expect(new Set(targets).size).toBe(targets.length);
  });

  it("ranks pages whose name matches the search first", () => {
    expect(searchNav(groups, "site")[0]?.item.label).toBe("Site Analytics");
  });

  it("highlights the deepest matching page", () => {
    // Project Overview is its own top-level group now, not inside Settings.
    expect(activeGroupId(groups, `/tenants/${T}/projects/${P}`)).toBe("project-overview");
    // Campaigns now lives in its own top-level "Engagement" group.
    expect(activeGroupId(groups, `/tenants/${T}/projects/${P}/campaigns/c9`)).toBe("engagement");
  });

  it("without a project, only shows workspace-level pages", () => {
    // No project selected: show the tenant-wide Growth Overview and Growth
    // Journey placeholders and Settings (the only groups with pages that
    // don't need a project).
    expect(buildNavGroups(T, undefined).map((g) => g.id)).toEqual(["growth-overview", "growth-journey", "settings"]);
    expect(buildNavGroups(undefined, undefined)).toEqual([]);
  });

  it("surfaces Acquisition, Marketing, Engagement and Sales & CRM as their own top-level expandable groups", () => {
    for (const id of ["acquisition", "marketing", "engagement", "sales"]) {
      const g = groups.find((grp) => grp.id === id)!;
      expect(g, id).toBeDefined();
      expect(g.items.length).toBeGreaterThan(1);
      expect(g.sections).toBeUndefined();
    }
    const overviewOf = (id: string) => groups.find((g) => g.id === id)!.items[0];
    expect(overviewOf("acquisition").to).toBe(`/tenants/${T}/projects/${P}/acquisition`);
    expect(overviewOf("marketing").to).toBe(`/tenants/${T}/projects/${P}/marketing`);
    expect(overviewOf("engagement").to).toBe(`/tenants/${T}/projects/${P}/engagement`);
    expect(overviewOf("sales").to).toBe(`/tenants/${T}/projects/${P}/sales-crm`);
  });

  it("files every area page under its own top-level group", () => {
    const groupOf = (id: string) => groups.find((g) => g.items.some((i) => i.id === id))?.id;
    expect(groupOf("acquisition-overview")).toBe("acquisition");
    expect(groupOf("discovery")).toBe("acquisition");
    expect(groupOf("seo")).toBe("marketing");
    expect(groupOf("campaigns")).toBe("engagement");
    expect(groupOf("pipeline")).toBe("sales");
  });

  it("no longer lists the retired Lead Generation Workflow page", () => {
    expect(items.some((i) => i.id === "lead-generation-workflow")).toBe(false);
    expect(items.some((i) => i.label === "Lead Generation Workflow")).toBe(false);
  });

  it("surfaces Project Overview as its own top-level group with one direct destination", () => {
    const projectOverview = groups.find((g) => g.id === "project-overview")!;
    expect(projectOverview.items).toHaveLength(1);
    expect(projectOverview.items[0].to).toBe(`/tenants/${T}/projects/${P}`);
    expect(projectOverview.items[0].exact).toBe(true);
    expect(projectOverview.sections).toBeUndefined();
  });

  it("has no Project Overview group without a project selected", () => {
    expect(buildNavGroups(T, undefined).some((g) => g.id === "project-overview")).toBe(false);
  });

  it("groups Workflow Automation and Autonomous Agents under an Automation sub-group inside AI Center", () => {
    const ai = groups.find((g) => g.id === "ai-center")!;
    expect(ai.subgroups?.map((s) => s.label)).toEqual(["Automation", "Optimization & Insights"]);
    const workflowAutomation = ai.items.find((i) => i.id === "workflow-automation")!;
    const autonomousAgents = ai.items.find((i) => i.id === "workflows")!;
    expect(workflowAutomation.subgroup).toBe("automation");
    expect(autonomousAgents.subgroup).toBe("automation");
    // Renamed in the customer-facing nav; route/id behind it are unchanged.
    expect(autonomousAgents.label).toBe("Autonomous Agents");
    expect(autonomousAgents.to).toBe(`/tenants/${T}/projects/${P}/workflows`);
  });

  it("groups Growth Experiments and Feedback & Surveys under an Optimization & Insights sub-group inside AI Center", () => {
    const ai = groups.find((g) => g.id === "ai-center")!;
    const experiments = ai.items.find((i) => i.id === "experiments")!;
    const feedback = ai.items.find((i) => i.id === "feedback")!;
    expect(experiments.subgroup).toBe("optimization");
    expect(feedback.subgroup).toBe("optimization");
  });

  it("does not put Growth Advisor, AI Growth Assistant or Agent Execution History in any sub-group", () => {
    const ai = groups.find((g) => g.id === "ai-center")!;
    for (const id of ["growth-advisor", "growth-assistant", "executions"]) {
      expect(ai.items.find((i) => i.id === id)?.subgroup).toBeUndefined();
    }
  });

  it("resolves the active sub-group from the current path (so the sidebar can auto-expand it)", () => {
    expect(activeSubgroupId(groups, `/tenants/${T}/projects/${P}/workflow-automation`)).toBe("automation");
    expect(activeSubgroupId(groups, `/tenants/${T}/projects/${P}/workflows`)).toBe("automation");
    expect(activeSubgroupId(groups, `/tenants/${T}/projects/${P}/growth-experiments`)).toBe("optimization");
    expect(activeSubgroupId(groups, `/tenants/${T}/projects/${P}/feedback-surveys`)).toBe("optimization");
    expect(activeSubgroupId(groups, `/tenants/${T}/projects/${P}/growth-advisor`)).toBeUndefined();
  });
});
