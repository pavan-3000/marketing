import { describe, expect, it } from "vitest";
import { computeToggleFavorite, favoritesStorageKey } from "./useFavorites";

describe("useFavorites storage key", () => {
  it("namespaces the key by scope", () => {
    expect(favoritesStorageKey("t1:u1")).toBe("devlaunch.favorites.t1:u1");
  });
});

describe("computeToggleFavorite", () => {
  it("adds a favorite that isn't present", () => {
    expect(computeToggleFavorite([], "/a")).toEqual(["/a"]);
  });

  it("removes a favorite that is already present (toggle off)", () => {
    expect(computeToggleFavorite(["/a", "/b"], "/a")).toEqual(["/b"]);
  });

  it("does not create duplicates when toggled on repeatedly without an intervening remove", () => {
    let list: string[] = [];
    list = computeToggleFavorite(list, "/a"); // add
    list = computeToggleFavorite(list, "/a"); // remove
    list = computeToggleFavorite(list, "/a"); // add again
    expect(list).toEqual(["/a"]);
    expect(list.filter((x) => x === "/a").length).toBe(1);
  });

  it("caps the list at max, dropping the oldest entry first", () => {
    let list: string[] = [];
    for (let i = 0; i < 5; i++) list = computeToggleFavorite(list, `/p${i}`, 3);
    expect(list).toEqual(["/p2", "/p3", "/p4"]);
  });
});
