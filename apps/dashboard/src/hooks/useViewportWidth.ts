import { useEffect, useState } from "react";

/** Current `window.innerWidth`, updated on resize. SSR-safe (falls back to a desktop width). */
export function useViewportWidth(fallback = 1280): number {
  const [width, setWidth] = useState(() => (typeof window === "undefined" ? fallback : window.innerWidth));

  useEffect(() => {
    function onResize() {
      setWidth(window.innerWidth);
    }
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  return width;
}
