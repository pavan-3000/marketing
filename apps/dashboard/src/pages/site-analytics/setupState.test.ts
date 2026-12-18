import { describe, expect, it } from "vitest";
import {
  currentSetupStep,
  dashboardViewState,
  setupStepIndex,
  shouldShowGuidedSetup,
  verificationState,
  type InstallationStatusLike,
} from "./setupState";

function status(overrides: Partial<InstallationStatusLike> = {}): InstallationStatusLike {
  return {
    thresholdHours: 24,
    verified: false,
    lastEventAt: null,
    lastEventDomain: null,
    totalSessionsEver: 0,
    domainMismatch: false,
    trackingSetupVerifiedAt: null,
    ...overrides,
  };
}

describe("verificationState", () => {
  it("is not_verified when no status and no error", () => {
    expect(verificationState(null, false)).toBe("not_verified");
  });

  it("is not_verified when tracking setup has never been verified, even with real visitor history", () => {
    expect(
      verificationState(status({ verified: true, lastEventAt: "2026-01-01T00:00:00Z", totalSessionsEver: 3 }), false),
    ).toBe("not_verified");
  });

  it("is setup_verified once tracking setup has been verified, even with zero real visitors ever", () => {
    expect(
      verificationState(
        status({ verified: false, totalSessionsEver: 0, trackingSetupVerifiedAt: "2026-11-30T00:00:00Z" }),
        false,
      ),
    ).toBe("setup_verified");
  });

  it("is verification_failed when the check itself errored, even with a verified status in hand", () => {
    expect(
      verificationState(status({ trackingSetupVerifiedAt: "2026-11-30T00:00:00Z" }), true),
    ).toBe("verification_failed");
  });
});

describe("currentSetupStep", () => {
  it("is connect when no website URL is saved yet", () => {
    expect(currentSetupStep({ websiteUrl: null, setupVerified: false })).toBe("connect");
    expect(currentSetupStep({ websiteUrl: "  ", setupVerified: false })).toBe("connect");
  });

  it("is verify once a website is connected but setup isn't verified", () => {
    expect(currentSetupStep({ websiteUrl: "https://example.com", setupVerified: false })).toBe("verify");
  });

  it("is analytics once setup is verified — no real visitor required", () => {
    expect(currentSetupStep({ websiteUrl: "https://example.com", setupVerified: true })).toBe("analytics");
  });
});

describe("setupStepIndex", () => {
  it("maps connect/install/analytics to their literal position", () => {
    expect(setupStepIndex("connect")).toBe(0);
    expect(setupStepIndex("install")).toBe(1);
    expect(setupStepIndex("analytics")).toBe(3);
  });

  it("points 'verify' at the 'install' index (1), not its own literal position (2), so the Stepper never marks install done before setup is genuinely verified", () => {
    expect(setupStepIndex("verify")).toBe(1);
    expect(setupStepIndex("verify")).toBe(setupStepIndex("install"));
  });
});

describe("shouldShowGuidedSetup", () => {
  it("shows guided setup until setup is genuinely verified", () => {
    expect(shouldShowGuidedSetup(false)).toBe(true);
    expect(shouldShowGuidedSetup(true)).toBe(false);
  });
});

describe("dashboardViewState", () => {
  it("is tracking_disabled when the owner has turned tracking off, regardless of verification", () => {
    expect(dashboardViewState({ trackingEnabled: false, setupVerified: true, hasRecentData: true })).toBe(
      "tracking_disabled",
    );
    expect(dashboardViewState({ trackingEnabled: false, setupVerified: false, hasRecentData: false })).toBe(
      "tracking_disabled",
    );
  });

  it("is setup when tracking is enabled but not yet verified", () => {
    expect(dashboardViewState({ trackingEnabled: true, setupVerified: false, hasRecentData: false })).toBe("setup");
  });

  it("is verified_no_data when setup is verified but the selected period has no real sessions", () => {
    expect(dashboardViewState({ trackingEnabled: true, setupVerified: true, hasRecentData: false })).toBe(
      "verified_no_data",
    );
  });

  it("is active only once setup is verified AND the selected period has real data", () => {
    expect(dashboardViewState({ trackingEnabled: true, setupVerified: true, hasRecentData: true })).toBe("active");
  });
});
