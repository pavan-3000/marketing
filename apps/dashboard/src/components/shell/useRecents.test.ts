import { describe, expect, it } from "vitest";
import { computeAddRecent, recentsStorageKey } from "./useRecents";

describe("useRecents storage key", () => {
  it("namespaces the key by scope", () => {
    expect(recentsStorageKey("t1:u1")).toBe("devlaunch.recents.t1:u1");
  });
});

describe("computeAddRecent", () => {
  it("adds a new path to the front", () => {
    expect(computeAddRecent(["/b", "/c"], "/a")).toEqual(["/a", "/b", "/c"]);
  });

  it("moves an existing entry to the front instead of duplicating it", () => {
    const result = computeAddRecent(["/a", "/b", "/c"], "/c");
    expect(result).toEqual(["/c", "/a", "/b"]);
    expect(result.filter((p) => p === "/c").length).toBe(1);
  });

  it("revisiting the same page repeatedly keeps a single entry at the front", () => {
    let list: string[] = [];
    list = computeAddRecent(list, "/a");
    list = computeAddRecent(list, "/b");
    list = computeAddRecent(list, "/a");
    list = computeAddRecent(list, "/a");
    expect(list).toEqual(["/a", "/b"]);
  });

  it("caps the list at max (default 5), dropping the oldest", () => {
    let list: string[] = [];
    for (const p of ["/1", "/2", "/3", "/4", "/5", "/6"]) list = computeAddRecent(list, p);
    expect(list).toEqual(["/6", "/5", "/4", "/3", "/2"]);
    expect(list.length).toBe(5);
  });

  it("respects a custom max", () => {
    let list: string[] = [];
    for (const p of ["/1", "/2", "/3"]) list = computeAddRecent(list, p, 2);
    expect(list).toEqual(["/3", "/2"]);
  });
});
