// Client-side-only convenience: which Growth Journey stage a user was last
// looking at, per project. Fixes a real bug: GrowthJourneyPage's stage
// selection lived only in React state, so navigating into a stage's own
// page (e.g. Stage 5's lead-generation/discovery workspace) and back
// unmounted/remounted the journey page, which then defaulted the selection
// back to the server's `currentStage` (the first NOT-YET-COMPLETE stage in
// order) — often an earlier stage than the one the user was just working
// in. That looked like "the journey reset to Step 1", even though no real
// progress was ever lost (every stage's actual status is still computed
// live from real data — see journey.ts). This only remembers which stage
// card was open; it is never the source of truth for completion.
const keyFor = (projectBasePath: string) => `devlaunch_last_viewed_stage_${projectBasePath}`;

export function getLastViewedStage(projectBasePath: string): string | null {
  try {
    return localStorage.getItem(keyFor(projectBasePath));
  } catch {
    return null;
  }
}

export function setLastViewedStage(projectBasePath: string, stageKey: string): void {
  try {
    localStorage.setItem(keyFor(projectBasePath), stageKey);
  } catch {
    // ignore — private mode / blocked storage, just won't be remembered
  }
}
