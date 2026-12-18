import { describe, expect, it } from "vitest";
import { cn } from "./cn";

describe("cn keeps custom design tokens apart", () => {
  it("keeps a text color next to a custom font size", () => {
    expect(cn("text-body text-white")).toBe("text-body text-white");
    expect(cn("text-primary-foreground", "text-body-sm")).toBe("text-primary-foreground text-body-sm");
  });
  it("still lets a later font size replace an earlier one", () => {
    expect(cn("text-body", "text-caption")).toBe("text-caption");
  });
});
