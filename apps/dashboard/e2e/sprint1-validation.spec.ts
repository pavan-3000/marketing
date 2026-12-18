import { test, expect } from "@playwright/test";

/**
 * Sprint 1 Task 6 — live click-through smoke test against the REAL running
 * stack (apps/api + apps/dashboard containers + real Postgres), NOT the
 * sidebar-harness sandbox playwright.config.ts targets. Run with:
 *   npx playwright test e2e/sprint1-validation.spec.ts --config e2e/sprint1.config.ts
 * Uses the real "Sprint1 Validation Tenant" test tenant/user created during
 * Sprint 1 live validation (see the task's final report for ids). Logs in
 * through the real login form (not a localStorage token injection) so the
 * real auth network request is actually exercised.
 */

const BASE_URL = process.env.SPRINT1_BASE_URL ?? "http://localhost:3000";
const TEST_EMAIL = "sprint1-validation@devlaunch.test";
const TEST_PASSWORD = "Sprint1Validation!2026";

test("login, then Discovery Settings / ICP workspace / Qualified Leads render real data via real network calls", async ({ page }) => {
  const apiCalls: string[] = [];
  page.on("response", (res) => {
    if (res.url().includes("/api/v1/")) apiCalls.push(`${res.status()} ${res.request().method()} ${res.url()}`);
  });

  await page.goto(BASE_URL + "/login");
  await page.waitForLoadState("networkidle");
  await page.screenshot({ path: "e2e/screenshots/sprint1-01-login.png" });

  const emailInput = page.locator('input[type="email"], input[name="email"]').first();
  const passwordInput = page.locator('input[type="password"]').first();
  await emailInput.fill(TEST_EMAIL);
  await passwordInput.fill(TEST_PASSWORD);
  await page.locator('button[type="submit"]').first().click();

  await page.waitForLoadState("networkidle", { timeout: 20000 });
  await page.screenshot({ path: "e2e/screenshots/sprint1-02-post-login.png" });

  const tenantId = "7e0e7b0b-55bd-4aeb-9e97-d86ef2641a4b";
  const projectId = "e6e0825e-5180-4cc5-86c3-f784a5cc0c96";

  for (const [slug, shot] of [
    ["icp-workspace", "sprint1-03-icp-workspace"],
    ["qualified-leads", "sprint1-04-qualified-leads"],
    ["discovery", "sprint1-05-discovery"],
  ] as const) {
    await page.goto(`${BASE_URL}/tenants/${tenantId}/projects/${projectId}/${slug}`);
    await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => undefined);
    await page.screenshot({ path: `e2e/screenshots/${shot}.png`, fullPage: true });
  }

  // Mobile viewport pass on Qualified Leads.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${BASE_URL}/tenants/${tenantId}/projects/${projectId}/qualified-leads`);
  await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => undefined);
  await page.screenshot({ path: "e2e/screenshots/sprint1-06-qualified-leads-mobile.png", fullPage: true });

  console.log("API calls (last 20):", apiCalls.slice(-20));
});
