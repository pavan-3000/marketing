import { defineConfig, devices } from "@playwright/test";

/**
 * Sprint 1 Task 6 config — targets the REAL running containerized stack
 * (apps/dashboard-1 on :3000, backed by the real apps/api-1 + Postgres),
 * unlike the repo's existing e2e/sidebar harness config (sidebar.spec.ts /
 * the default playwright.config.ts), which deliberately targets a
 * no-backend Vite dev server sandbox. No webServer block here — the
 * container is already running.
 */
export default defineConfig({
  testDir: ".",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  reporter: [["list"]],
  outputDir: "e2e/sprint1-test-results",
  use: {
    baseURL: "http://localhost:3000",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
    viewport: { width: 1280, height: 800 },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
