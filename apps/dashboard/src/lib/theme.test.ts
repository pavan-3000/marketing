import { describe, expect, it } from "vitest";
import { brandCssVars, contrastRatio, hexToRgb } from "./theme";

function parseRgb(value: string) {
  const m = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(value);
  if (!m) throw new Error(`not rgb(): ${value}`);
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]) };
}

const WHITE = { r: 255, g: 255, b: 255 };

describe("brandCssVars (per-workspace brand color)", () => {
  it("returns null when the workspace has no valid brand color, so the default theme is kept", () => {
    expect(brandCssVars(null)).toBeNull();
    expect(brandCssVars("")).toBeNull();
    expect(brandCssVars("green")).toBeNull();
    expect(brandCssVars("#12345")).toBeNull();
  });

  it("keeps the brand color itself as --primary", () => {
    expect(brandCssVars("#10b981")?.["--primary"]).toBe("#10b981");
  });

  it.each(["#10b981", "#facc15", "#ffffff", "#1d4ed8", "#000000", "#ef4444", "#22d3ee"])(
    "text on the %s button passes WCAG AA (4.5:1)",
    (hex) => {
      const vars = brandCssVars(hex);
      const bg = hexToRgb(hex);
      if (!vars || !bg) throw new Error("expected vars");
      expect(contrastRatio(bg, parseRgb(vars["--primary-foreground"]))).toBeGreaterThanOrEqual(4.5);
    },
  );

  it.each(["#10b981", "#facc15", "#ffffff", "#22d3ee"])(
    "brand-colored text derived from %s passes WCAG AA on white",
    (hex) => {
      const vars = brandCssVars(hex);
      if (!vars) throw new Error("expected vars");
      expect(contrastRatio(parseRgb(vars["--primary-text"]), WHITE)).toBeGreaterThanOrEqual(4.5);
    },
  );
});
