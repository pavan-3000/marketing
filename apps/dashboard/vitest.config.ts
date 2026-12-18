// Vitest picks this file up over vite.config.ts automatically, so this one
// isn't in tsconfig.json's "include" (which only lists vite.config.ts) and
// doesn't hit the usual vitest/vite duplicate-type-version clash.
import { defineConfig, mergeConfig, configDefaults } from "vitest/config";
import viteConfig from "./vite.config";

export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      // `src/pages/workspace_old` and `src/components/page_old` are stale,
      // root-owned leftover copies of `workspace`/`page` created while
      // working around a WSL/Windows file-ownership quirk hit during the
      // Market Intelligence merge (see docs/DECISIONS.md) — the directories
      // themselves couldn't be removed (no write permission on their
      // root:root parent), so they're excluded here rather than left to
      // double-run stale tests. Safe to `sudo rm -rf` them later.
      // `e2e/**` is Playwright's own suite (sidebar.spec.ts): different test
      // runner, picked up by `npx playwright test`, not by Vitest.
      exclude: [...configDefaults.exclude, "src/pages/workspace_old/**", "src/components/page_old/**", "e2e/**"],
      // jsdom is required for the sidebar component tests (AppSidebar.test.tsx);
      // pure-logic tests (navConfig, sidebarResponsive, etc.) run fine under it too.
      environment: "jsdom",
      setupFiles: ["./src/test/setup.ts"],
    },
  }),
);
