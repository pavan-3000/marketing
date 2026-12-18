import { describe, expect, it } from "vitest";
import { goalsText, isValidWebsite, normalizeWebsite, slugify } from "./onboardingLogic";

describe("first-time workspace setup", () => {
  it("builds the workspace address from the company name", () => {
    expect(slugify("  Acme Inc. & Co ")).toBe("acme-inc-co");
  });

  it("saves chosen goals one per line, followed by notes", () => {
    expect(goalsText(["Grow website traffic", "Get more qualified leads"], " Focus on the UK ")).toBe(
      "- Grow website traffic\n- Get more qualified leads\n\nFocus on the UK",
    );
  });

  it("saves nothing when no goal was chosen", () => {
    expect(goalsText([], "  ")).toBeNull();
  });

  it("lets the website be skipped but rejects a non-web address", () => {
    expect(isValidWebsite("")).toBe(true);
    expect(isValidWebsite("https://acme.com")).toBe(true);
    expect(isValidWebsite("ftp://acme.com")).toBe(false);
  });

  it("adds https:// when only a domain is typed", () => {
    expect(normalizeWebsite("acme.com")).toBe("https://acme.com");
    expect(normalizeWebsite("http://acme.com")).toBe("http://acme.com");
  });
});
