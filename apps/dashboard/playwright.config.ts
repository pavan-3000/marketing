import { defineConfig, devices } from "@playwright/test";

/**
 * Sidebar-only Playwright config. Runs against the Vite dev server for
 * /dev/sidebar-harness (see src/pages/dev/SidebarHarnessPage.tsx) — this
 * sandbox has no backend (AGENTS.md), so the suite doesn't exercise
 * anything that needs one. Not wired into any CI config.
 */
export default defineConfig({
  testDir: "./e2e",
  // Serial, not parallel: this sandbox is CPU-constrained and running
  // chromium+firefox concurrently produced spurious 30s navigation timeouts
  // that disappeared once workers were capped to 1.
  fullyParallel: false,
  workers: 1,
  retries: 1,
  timeout: 60_000,
  reporter: [["list"], ["html", { outputFolder: "e2e/report", open: "never" }]],
  outputDir: "e2e/test-results",
  use: {
    baseURL: "http://localhost:4173",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    actionTimeout: 15_000,
    navigationTimeout: 45_000,
  },
  webServer: {
    // Use the Vite dev server, not `preview` (which serves the last build
    // in dist/ — easy to run stale against uncommitted source changes).
    command: "npm run dev -- --port 4173 --host",
    url: "http://localhost:4173",
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
  ],
});
