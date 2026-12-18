import { useEffect, useRef, useState, type RefObject } from "react";

const SCROLLING_CLASS_TIMEOUT_MS = 800;

export interface SidebarNavScrollState {
  navRef: RefObject<HTMLElement>;
  showTopShadow: boolean;
  showBottomShadow: boolean;
  isScrolling: boolean;
}

/**
 * Tracks the sidebar nav's scroll position so the caller can show/hide the
 * top/bottom edge shadows and the "currently scrolling" scrollbar state.
 * Also keeps the active nav item in view and re-measures on resize.
 */
export function useSidebarNavScroll(deps: readonly unknown[]): SidebarNavScrollState {
  const navRef = useRef<HTMLElement>(null);
  const [showTopShadow, setShowTopShadow] = useState(false);
  const [showBottomShadow, setShowBottomShadow] = useState(false);
  const [isScrolling, setIsScrolling] = useState(false);

  useEffect(() => {
    const el = navRef.current;
    if (!el) return;

    let scrollingTimer: ReturnType<typeof setTimeout> | undefined;

    function measure() {
      if (!el) return;
      setShowTopShadow(el.scrollTop > 0);
      setShowBottomShadow(el.scrollTop + el.clientHeight < el.scrollHeight - 1);
    }

    function onScroll() {
      measure();
      setIsScrolling(true);
      if (scrollingTimer) clearTimeout(scrollingTimer);
      scrollingTimer = setTimeout(() => setIsScrolling(false), SCROLLING_CLASS_TIMEOUT_MS);
    }

    measure();
    el.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(measure);
    ro.observe(el);

    return () => {
      el.removeEventListener("scroll", onScroll);
      ro.disconnect();
      if (scrollingTimer) clearTimeout(scrollingTimer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  useEffect(() => {
    const el = navRef.current;
    const active = el?.querySelector<HTMLElement>('[aria-current="page"]');
    active?.scrollIntoView({ block: "nearest" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  return { navRef, showTopShadow, showBottomShadow, isScrolling };
}
