/**
 * Pure breakpoint/decision logic for the sidebar's responsive behavior,
 * kept free of DOM/React so it can be unit tested directly (see
 * sidebarResponsive.test.ts), matching this file's siblings (navConfig.ts,
 * useFavorites.ts).
 */

/** Below this width: no persistent sidebar, mobile drawer only. Matches Tailwind's `md` breakpoint (768px). */
export const MOBILE_MAX_WIDTH = 767;
/**
 * From MOBILE_MAX_WIDTH+1 to this width: rail always visible, never covers
 * content. Matches Tailwind's `lg` breakpoint (1024px) so this JS-computed
 * mode never disagrees with `lg:`/`xl:` CSS classes about which layout band
 * the viewport is in (previously 1099, which created a 1024-1099px band
 * where CSS had already switched to its desktop layout while the sidebar
 * was still JS-forced into tablet/collapsed mode).
 */
export const TABLET_MAX_WIDTH = 1023;

export type SidebarMode = "mobile" | "tablet" | "desktop";

export function resolveSidebarMode(width: number): SidebarMode {
  if (width <= MOBILE_MAX_WIDTH) return "mobile";
  if (width <= TABLET_MAX_WIDTH) return "tablet";
  return "desktop";
}

/**
 * Whether the sidebar is shown as an icon-only rail. On tablet this is
 * forced (never persisted); on desktop it follows the user's saved choice.
 */
export function resolveEffectiveCollapsed(mode: SidebarMode, desktopCollapsedPref: boolean): boolean {
  if (mode === "tablet") return true;
  if (mode === "mobile") return false; // irrelevant: mobile uses the drawer, not the rail
  return desktopCollapsedPref;
}

export function shouldShowSidebarHint(opts: {
  mode: SidebarMode;
  hasStoredCollapsedPref: boolean;
  hintDismissed: boolean;
}): boolean {
  return opts.mode === "desktop" && !opts.hasStoredCollapsedPref && !opts.hintDismissed;
}
