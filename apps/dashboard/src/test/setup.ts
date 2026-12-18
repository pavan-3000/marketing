import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";
import "@testing-library/jest-dom/vitest";

afterEach(() => {
  cleanup();
});

// jsdom has no ResizeObserver; the sidebar's scroll-shadow tracking
// (useSidebarNavScroll) uses one. A no-op stand-in is enough for tests that
// don't assert on resize-driven shadow visibility.
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
