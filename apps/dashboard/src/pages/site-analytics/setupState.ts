// Pure helpers for the Visitor Analytics guided setup flow (Growth Journey
// Stage 3). Kept separate from the components so the "what step/state are
// we in" logic is unit-testable without rendering anything — same
// convention as growth-journey/journeyLogic.ts.
//
// Every value these functions consume is real backend state (the project's
// saved website URL, and GET .../site-analytics/installation-status's real
// DB-backed fields from apps/api/src/lib/siteInstallationStatus.ts) — there
// is no client-only "I clicked next" flag anywhere here, so refreshing the
// page, or opening this flow from a different device, resumes at the same
// real step.

export interface InstallationStatusLike {
  thresholdHours: number;
  verified: boolean;
  lastEventAt: string | null;
  lastEventDomain: string | null;
  totalSessionsEver: number;
  domainMismatch: boolean;
  /**
   * Growth Journey Stage 3 fix: set once a real diagnostic tracking event has
   * been accepted end-to-end (apps/api/src/lib/testWebsiteConnection.ts's
   * `trackingVerified` check, persisted to
   * project_profiles.tracking_verified_at). This is the real completion
   * signal for Stage 3 — deliberately independent of `verified`/
   * `totalSessionsEver` above, which describe real HUMAN VISITOR activity,
   * not setup correctness. A project can be `trackingSetupVerifiedAt`-set
   * with zero real visitors ever, by design (see setupState's
   * `verificationState`).
   */
  trackingSetupVerifiedAt: string | null;
}

/**
 * The three honest verification states a customer can be in, now driven by
 * real technical setup verification rather than waiting for a real human
 * visitor (Growth Journey Stage 3 fix spec). Whether a real visitor has
 * actually arrived yet is reported separately (see
 * GuidedSiteSetup.tsx's secondary "Waiting for your first visitor" /
 * real-session-count line) — it is informational only and never blocks
 * reaching `setup_verified`.
 */
export type VerificationState = "not_verified" | "setup_verified" | "verification_failed";

/**
 * Derives the honest verification state from a real installation-status
 * response (or a check error). `checkError` wins over everything else: a
 * failed request tells us nothing about real installation state, so it must
 * never be silently read as "not verified yet".
 */
export function verificationState(
  status: InstallationStatusLike | null,
  checkError: boolean,
): VerificationState {
  if (checkError) return "verification_failed";
  if (status?.trackingSetupVerifiedAt) return "setup_verified";
  return "not_verified";
}

export const VERIFICATION_COPY: Record<
  VerificationState,
  { title: string; description: string; tone: "neutral" | "warning" | "success" | "danger" }
> = {
  not_verified: {
    title: "Verify your installation",
    description:
      'Run "Test Connection" above to confirm your tracking code is installed and genuinely working — you do not need a real visitor for this.',
    tone: "neutral",
  },
  setup_verified: {
    title: "Tracking setup verified",
    description: "Your website is connected and ready to collect visitor data.",
    tone: "success",
  },
  verification_failed: {
    title: "Couldn't check your installation",
    description: "Something went wrong while checking. Please try again.",
    tone: "danger",
  },
};

/** The four user-facing guided-setup steps (spec Section: Stage 3 intro screen). */
export type SetupStepKey = "connect" | "install" | "verify" | "analytics";

export const SETUP_STEPS: { key: SetupStepKey; label: string; description: string }[] = [
  { key: "connect", label: "Connect website", description: "Confirm your website address" },
  { key: "install", label: "Install tracking code", description: "Paste one snippet on your site" },
  { key: "verify", label: "Verify installation", description: "Confirm it's really working" },
  { key: "analytics", label: "Start viewing analytics", description: "See real visitor data" },
];

/**
 * Which guided-setup step is current, derived entirely from real state:
 *   - no saved website URL yet -> connect
 *   - a website URL is saved, but tracking setup isn't verified yet ->
 *     install/verify (these two share one screen — see GuidedSiteSetup.tsx's
 *     doc comment for why: there's no real backend signal that separates
 *     "code pasted, not verified yet" from "code never pasted")
 *   - tracking setup is verified (Growth Journey Stage 3 fix: does NOT
 *     require a real visitor) -> analytics
 */
export function currentSetupStep(opts: { websiteUrl: string | null | undefined; setupVerified: boolean }): SetupStepKey {
  if (!opts.websiteUrl || !opts.websiteUrl.trim()) return "connect";
  if (!opts.setupVerified) return "verify";
  return "analytics";
}

/**
 * 0-based index into SETUP_STEPS, for the Stepper's `current` prop.
 *
 * Bug fixed here: `currentSetupStep` never returns "install" on its own (see
 * its doc comment — "install" and "verify" share one screen because there's
 * no backend signal that separates them). A naive `SETUP_STEPS.findIndex`
 * off the "verify" key previously returned index 2, which made the Stepper
 * mark BOTH "Connect website" (index 0) AND "Install tracking code" (index
 * 1) as `done` — checkmark plus a sr-only "(completed)" label — the instant
 * a website URL was saved, regardless of whether the user had ever seen the
 * install snippet or genuinely installed anything. That is exactly the
 * reported regression ("Install tracking code: completed" shown with no
 * install ever having happened). "Install" has no real completion signal of
 * its own — only a verified real event proves it — so while waiting on
 * verification this points the Stepper at "install" (index 1, not 2): it
 * stays `current`, never prematurely `done`. Only once tracking is actually
 * verified (step === "analytics") does the index advance far enough (3) for
 * both "install" and "verify" to legitimately show as done, backed by a real
 * verified event — never a client-side guess.
 */
export function setupStepIndex(step: SetupStepKey): number {
  if (step === "verify") {
    return SETUP_STEPS.findIndex((s) => s.key === "install");
  }
  return SETUP_STEPS.findIndex((s) => s.key === step);
}

/** Whether the guided setup flow should be shown instead of the compact analytics dashboard. */
export function shouldShowGuidedSetup(setupVerified: boolean): boolean {
  return !setupVerified;
}

/**
 * The page-level view state for the Site Analytics page (tab-redesign pass).
 * Combines three independently-real backend signals — never a guess:
 *
 *   - `trackingEnabled`: the project owner's own on/off switch
 *     (GET .../tracking-config's trackingEnabled; defaults true, matching
 *     the column DEFAULT and what the public ingestion endpoint
 *     (apps/api/src/routes/publicAnalytics.ts) actually enforces — a
 *     project with trackingEnabled=false has every incoming event silently
 *     dropped server-side, so this is a real, distinct, reachable state
 *     ("tracking_disabled"), not cosmetic).
 *   - `setupVerified`: GET .../installation-status's `trackingSetupVerifiedAt`
 *     (a real diagnostic event was accepted end-to-end — Growth Journey
 *     Stage 3 fix: deliberately does NOT require any real human visitor).
 *   - `hasRecentData`: whether the selected analytics period actually
 *     contains any real sessions. `setupVerified` and "has data in the
 *     currently-selected period" are deliberately kept separate inputs, so a
 *     page must never claim "viewing your real analytics" off
 *     `setupVerified` alone — a newly-verified project with zero visitors
 *     correctly lands on `verified_no_data`, not `active`.
 *
 * Note on Do-Not-Track (spec state G): respecting DNT is enforced the same
 * way as trackingEnabled=false in publicAnalytics.ts (the event is silently
 * dropped for that one visitor), but there is no aggregate "how many visits
 * were DNT-dropped" counter anywhere in the schema — so, unlike
 * trackingEnabled, this can never be surfaced as its own page-level state.
 * A site with respectDnt=true and only DNT-sending visitors looks
 * identical, from every real signal this page has, to `verified_no_data`.
 * That is covered in the Advanced details copy, never invented as a 5th
 * state here.
 */
export type DashboardViewState = "tracking_disabled" | "setup" | "verified_no_data" | "active";

export function dashboardViewState(opts: {
  trackingEnabled: boolean;
  setupVerified: boolean;
  hasRecentData: boolean;
}): DashboardViewState {
  if (!opts.trackingEnabled) return "tracking_disabled";
  if (!opts.setupVerified) return "setup";
  if (!opts.hasRecentData) return "verified_no_data";
  return "active";
}
