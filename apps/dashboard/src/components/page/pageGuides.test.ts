import { describe, expect, it } from "vitest";
import { buildNavGroups } from "../shell/navConfig";
import { PAGE_GUIDES } from "./pageGuides";
import { moduleCrumbs } from "./PageHeader";

const groups = buildNavGroups("t1", "p1");
const items = groups.flatMap((g) => g.items);
// Each area is its own top-level navConfig group now (ids "acquisition" /
// "marketing" / "engagement" / "sales"), matching PageGuide.area exactly —
// no separate `.section` tag needed any more.
const groupIdOf = (itemId: string) => groups.find((g) => g.items.some((i) => i.id === itemId))?.id;

describe("page guides", () => {
  it("belong to a real menu page, in the matching top-level area group", () => {
    for (const [id, guide] of Object.entries(PAGE_GUIDES)) {
      const item = items.find((i) => i.id === id);
      expect(item, id).toBeDefined();
      expect(item?.soon, id).toBeUndefined();
      expect(groupIdOf(id), id).toBe(guide.area);
    }
  });

  it("answer every help question", () => {
    for (const [id, g] of Object.entries(PAGE_GUIDES)) {
      for (const field of [g.description, g.why, g.when, g.needs, g.result]) expect(field.trim(), id).not.toBe("");
    }
  });

  it("build Workspace › Area › Page breadcrumbs linking to the area overview", () => {
    expect(moduleCrumbs("t1", "p1", "campaigns")).toEqual([
      { label: "Workspace", to: "/tenants/t1" },
      { label: "Engagement", to: "/tenants/t1/projects/p1/engagement" },
      { label: "Campaigns" },
    ]);
  });
});
