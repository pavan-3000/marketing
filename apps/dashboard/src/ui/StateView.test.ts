import { describe, expect, it } from "vitest";
import { viewStateOf } from "./StateView";

describe("viewStateOf (every screen has loading / empty / error / populated)", () => {
  it("shows loading while a request is in flight, even if old data or an old error exists", () => {
    expect(viewStateOf({ loading: true, error: "boom", isEmpty: false })).toBe("loading");
  });
  it("shows the error (with Retry) instead of an empty state when the request failed", () => {
    expect(viewStateOf({ loading: false, error: new Error("x"), isEmpty: true })).toBe("error");
  });
  it("shows 'No data yet' when the API returned nothing", () => {
    expect(viewStateOf({ loading: false, error: null, isEmpty: true })).toBe("empty");
  });
  it("shows the real data otherwise", () => {
    expect(viewStateOf({ loading: false, error: null, isEmpty: false })).toBe("ready");
  });
});
