import { describe, expect, it } from "vitest";
import { resolveEffectiveCollapsed, resolveSidebarMode, shouldShowSidebarHint } from "./sidebarResponsive";

describe("resolveSidebarMode", () => {
  it("is mobile below 768px", () => {
    expect(resolveSidebarMode(320)).toBe("mobile");
    expect(resolveSidebarMode(767)).toBe("mobile");
  });

  it("is tablet from 768px up to 1023px", () => {
    expect(resolveSidebarMode(768)).toBe("tablet");
    expect(resolveSidebarMode(1023)).toBe("tablet");
  });

  it("is desktop from 1024px up (matches Tailwind's lg breakpoint)", () => {
    expect(resolveSidebarMode(1024)).toBe("desktop");
    expect(resolveSidebarMode(1920)).toBe("desktop");
  });
});

describe("resolveEffectiveCollapsed", () => {
  it("forces collapsed on tablet regardless of the desktop preference", () => {
    expect(resolveEffectiveCollapsed("tablet", false)).toBe(true);
    expect(resolveEffectiveCollapsed("tablet", true)).toBe(true);
  });

  it("ignores the preference on mobile (drawer handles mobile, not the rail)", () => {
    expect(resolveEffectiveCollapsed("mobile", true)).toBe(false);
  });

  it("follows the saved preference on desktop", () => {
    expect(resolveEffectiveCollapsed("desktop", true)).toBe(true);
    expect(resolveEffectiveCollapsed("desktop", false)).toBe(false);
  });
});

describe("shouldShowSidebarHint", () => {
  it("shows only on desktop, with no saved preference and not dismissed", () => {
    expect(shouldShowSidebarHint({ mode: "desktop", hasStoredCollapsedPref: false, hintDismissed: false })).toBe(true);
  });

  it("never shows on tablet or mobile", () => {
    expect(shouldShowSidebarHint({ mode: "tablet", hasStoredCollapsedPref: false, hintDismissed: false })).toBe(false);
    expect(shouldShowSidebarHint({ mode: "mobile", hasStoredCollapsedPref: false, hintDismissed: false })).toBe(false);
  });

  it("never shows once a collapsed preference is saved", () => {
    expect(shouldShowSidebarHint({ mode: "desktop", hasStoredCollapsedPref: true, hintDismissed: false })).toBe(false);
  });

  it("never shows once dismissed", () => {
    expect(shouldShowSidebarHint({ mode: "desktop", hasStoredCollapsedPref: false, hintDismissed: true })).toBe(false);
  });
});
