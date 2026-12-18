import { describe, expect, it } from "vitest";
import { classifyFit, fitScoreRange, FIT_THRESHOLDS } from "./leadScore";

describe("classifyFit", () => {
  it("returns null for a missing score — never a fabricated default tier", () => {
    expect(classifyFit(null)).toBeNull();
    expect(classifyFit(undefined)).toBeNull();
  });

  it("returns null for a non-numeric score", () => {
    expect(classifyFit("not-a-number")).toBeNull();
  });

  it("classifies using the real documented thresholds (>=70 high, >=40 medium, else low)", () => {
    expect(classifyFit(FIT_THRESHOLDS.HIGH)).toBe("high");
    expect(classifyFit(100)).toBe("high");
    expect(classifyFit(FIT_THRESHOLDS.MEDIUM)).toBe("medium");
    expect(classifyFit(FIT_THRESHOLDS.HIGH - 1)).toBe("medium");
    expect(classifyFit(FIT_THRESHOLDS.MEDIUM - 1)).toBe("low");
    expect(classifyFit(0)).toBe("low");
  });

  it("accepts a numeric string score (as total_score comes back from the API)", () => {
    expect(classifyFit("85")).toBe("high");
  });
});

describe("fitScoreRange", () => {
  it("produces inclusive, contiguous, non-overlapping bands that cover 0-100", () => {
    const low = fitScoreRange("low");
    const medium = fitScoreRange("medium");
    const high = fitScoreRange("high");

    expect(low.min).toBe(0);
    expect(low.max).toBe(FIT_THRESHOLDS.MEDIUM - 1);
    expect(medium.min).toBe(FIT_THRESHOLDS.MEDIUM);
    expect(medium.max).toBe(FIT_THRESHOLDS.HIGH - 1);
    expect(high.min).toBe(FIT_THRESHOLDS.HIGH);
    expect(high.max).toBe(100);
  });

  it("every integer score 0-100 falls in exactly one band, matching classifyFit", () => {
    for (let score = 0; score <= 100; score++) {
      const tier = classifyFit(score)!;
      const range = fitScoreRange(tier);
      expect(score).toBeGreaterThanOrEqual(range.min);
      expect(score).toBeLessThanOrEqual(range.max);
    }
  });
});
