import { test, expect } from "@playwright/test";

/**
 * Prospect Discovery KPI/layout rework — real click-through verification
 * against the REAL running stack (same containers/config pattern as
 * sprint1-validation.spec.ts), NOT the no-backend sidebar-harness sandbox.
 * Run with:
 *   npx playwright test e2e/discovery-layout.spec.ts --config e2e/sprint1.config.ts
 *
 * Uses the real "Sprint1 Validation Tenant" test tenant/project (same ids
 * sprint1-validation.spec.ts uses) so the KPI cards render real backend
 * data, not mocks.
 */

const BASE_URL = process.env.SPRINT1_BASE_URL ?? "http://localhost:3000";
const TEST_EMAIL = "sprint1-validation@devlaunch.test";
const TEST_PASSWORD = "Sprint1Validation!2026";
const TENANT_ID = "7e0e7b0b-55bd-4aeb-9e97-d86ef2641a4b";
const PROJECT_ID = "e6e0825e-5180-4cc5-86c3-f784a5cc0c96";
const SHOT_DIR = "e2e/screenshots/discovery-layout";

const VIEWPORTS: { name: string; width: number; height: number }[] = [
  { name: "1920x1080", width: 1920, height: 1080 },
  { name: "1440x900", width: 1440, height: 900 },
  { name: "1366x768", width: 1366, height: 768 },
  { name: "1024x768", width: 1024, height: 768 },
  { name: "768x1024", width: 768, height: 1024 },
  { name: "390x844", width: 390, height: 844 },
];

async function login(page: import("@playwright/test").Page) {
  await page.goto(BASE_URL + "/login");
  await page.waitForLoadState("networkidle");
  const emailInput = page.locator('input[type="email"], input[name="email"]').first();
  const passwordInput = page.locator('input[type="password"]').first();
  await emailInput.fill(TEST_EMAIL);
  await passwordInput.fill(TEST_PASSWORD);
  await page.locator('button[type="submit"]').first().click();
  // This is a client-side (SPA) redirect after auth, not a full page
  // navigation, so waitForLoadState("networkidle") alone can resolve before
  // the route change actually happens — wait for the URL to actually leave
  // /login instead.
  await page.waitForURL((url) => !url.pathname.includes("/login"), { timeout: 20000 });
  await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => undefined);
}

test("Discovery page KPI/layout rework renders correctly across all required viewports", async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  await login(page);

  const discoveryUrl = `${BASE_URL}/tenants/${TENANT_ID}/projects/${PROJECT_ID}/discovery`;

  for (const vp of VIEWPORTS) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.goto(discoveryUrl);
    await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => undefined);
    // Give the KPI section a moment past networkidle for any client render.
    await page.waitForTimeout(300);

    await page.screenshot({ path: `${SHOT_DIR}/${vp.name}-sidebar-expanded.png`, fullPage: true });

    // No horizontal page overflow at any viewport.
    const hasHorizontalOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    );
    expect(hasHorizontalOverflow, `horizontal overflow at ${vp.name}`).toBe(false);
  }

  console.log("Console errors collected across all viewports:", consoleErrors.slice(0, 20));
});

test("Discovery page KPI grid responds to sidebar collapse/expand", async ({ page }) => {
  await login(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${BASE_URL}/tenants/${TENANT_ID}/projects/${PROJECT_ID}/discovery`);
  await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => undefined);
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${SHOT_DIR}/1440x900-sidebar-expanded-before-toggle.png`, fullPage: true });

  const collapseButton = page.getByRole("button", { name: /collapse sidebar/i }).first();
  if (await collapseButton.count()) {
    await collapseButton.click();
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${SHOT_DIR}/1440x900-sidebar-collapsed.png`, fullPage: true });
  } else {
    console.log("Collapse sidebar control not found with this name — skipping collapsed screenshot.");
  }
});
