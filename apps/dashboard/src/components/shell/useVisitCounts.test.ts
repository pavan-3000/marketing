import { describe, expect, it } from "vitest";
import { addVisit, topFrequent } from "./useVisitCounts";

describe("frequently used pages", () => {
  it("counts repeat visits to the same page", () => {
    let c = addVisit({}, "/a", 1);
    c = addVisit(c, "/a", 2);
    expect(c["/a"]).toEqual({ n: 2, t: 2 });
  });

  it("only lists pages opened at least 3 times, most used first", () => {
    const c = { "/a": { n: 5, t: 1 }, "/b": { n: 9, t: 1 }, "/c": { n: 2, t: 9 } };
    expect(topFrequent(c, [])).toEqual(["/b", "/a"]);
  });

  it("skips pages already shown elsewhere and caps at 3", () => {
    const c = { "/a": { n: 5, t: 1 }, "/b": { n: 6, t: 1 }, "/c": { n: 7, t: 1 }, "/d": { n: 8, t: 1 }, "/e": { n: 9, t: 1 } };
    expect(topFrequent(c, ["/e"])).toEqual(["/d", "/c", "/b"]);
  });

  it("forgets the least used page when too many are tracked", () => {
    const c = addVisit({ "/a": { n: 1, t: 1 }, "/b": { n: 4, t: 1 } }, "/c", 5, 2);
    expect(Object.keys(c).sort()).toEqual(["/b", "/c"]);
  });
});
