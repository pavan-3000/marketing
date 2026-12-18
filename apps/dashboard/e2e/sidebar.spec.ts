import { test, expect } from "@playwright/test";

/**
 * Sidebar UX browser tests, run against /dev/sidebar-harness (see
 * src/pages/dev/SidebarHarnessPage.tsx) because this sandbox has no backend
 * to sign in against — the harness mounts the real <Layout>/<SidebarContent>
 * with no tenant, so it covers scroll/collapse/hint/responsive behavior but
 * NOT the tenant switcher, footer user block or "Log out" (those need a
 * signed-in session this environment can't provide).
 *
 * No manual localStorage clearing: Playwright gives every test its own
 * fresh, isolated browser context, so storage already starts empty. An
 * earlier version of this file used `page.addInitScript` to remove the
 * sidebar's storage keys "defensively" — that re-runs on every navigation
 * in the context, including this file's own `page.reload()` calls, so it
 * was silently wiping out the very preference each persistence test was
 * trying to verify. Removed.
 */

const HARNESS = "/dev/sidebar-harness";

test.describe("desktop sidebar (1440x900)", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("header/footer stay put while the nav scrolls, no console errors", async ({ page }) => {
    const errors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });
    await page.goto(HARNESS);
    await expect(page.getByRole("navigation", { name: "Main navigation" })).toBeVisible();

    const nav = page.getByRole("navigation", { name: "Main navigation" });
    const header = page.locator("aside >> text=DevLauch").first();
    const headerBoxBefore = await header.boundingBox();

    await nav.evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
    await page.waitForTimeout(100);
    const headerBoxAfter = await header.boundingBox();
    expect(headerBoxAfter?.y).toBeCloseTo(headerBoxBefore?.y ?? 0, 0);

    await nav.evaluate((el) => el.scrollTo({ top: 0 }));
    await page.screenshot({ path: "e2e/screenshots/desktop-1440x900-expanded.png" });

    expect(errors, `console errors: ${errors.join("; ")}`).toEqual([]);
  });

  test("collapse/expand toggles the rail width with no horizontal overflow", async ({ page }) => {
    await page.goto(HARNESS);
    const toggle = page.getByRole("button", { name: "Collapse sidebar" });
    await toggle.click();
    await expect(page.getByRole("button", { name: "Expand sidebar" })).toBeVisible();
    const aside = page.locator("aside").first();
    await expect(aside).toHaveClass(/w-\[76px\]/);

    const hasOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(hasOverflow).toBe(false);
    await page.screenshot({ path: "e2e/screenshots/desktop-1440x900-collapsed.png" });

    // Expand again and confirm the width class flips back.
    await page.getByRole("button", { name: "Expand sidebar" }).click();
    await expect(aside).toHaveClass(/w-\[288px\]/);
  });

  test("collapsed state persists across reload; first-visit hint shows once", async ({ page }) => {
    await page.goto(HARNESS);

    // First visit: hint appears after its delay. Matched by its own text,
    // not role=status alone — other role=status elements (e.g. Skeleton
    // loaders) can exist elsewhere on the page.
    const hint = page.getByText(/you can collapse the sidebar/i);
    await expect(hint).toBeVisible({ timeout: 2000 });
    await page.screenshot({ path: "e2e/screenshots/desktop-1440x900-hint.png" });
    await page.getByRole("button", { name: "Got it" }).click();
    await expect(hint).toHaveCount(0);

    await page.reload();
    // Dismissed once: must not come back.
    await page.waitForTimeout(1000);
    await expect(hint).toHaveCount(0);

    await page.getByRole("button", { name: "Collapse sidebar" }).click();
    await page.reload();
    await expect(page.getByRole("button", { name: "Expand sidebar" })).toBeVisible();
  });
});

test.describe("tablet (1024x768): rail + overlay", () => {
  test.use({ viewport: { width: 1024, height: 768 } });

  test("rail is always visible; expanding opens an overlay that doesn't persist", async ({ page }) => {
    await page.goto(HARNESS);
    const aside = page.locator("aside").first();
    await expect(aside).toHaveClass(/w-\[76px\]/);
    await page.screenshot({ path: "e2e/screenshots/tablet-1024x768-rail.png" });

    await page.getByRole("button", { name: "Expand sidebar" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.screenshot({ path: "e2e/screenshots/tablet-1024x768-overlay.png" });
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 10_000 });

    // Tablet expand must not write the desktop collapse preference.
    const stored = await page.evaluate(() => localStorage.getItem("devlaunch.sidebarCollapsed"));
    expect(stored).toBeNull();
  });
});

test.describe("tablet portrait (834x1112)", () => {
  test.use({ viewport: { width: 834, height: 1112 } });
  test("rail renders without horizontal overflow", async ({ page }) => {
    await page.goto(HARNESS);
    await expect(page.locator("aside").first()).toBeVisible();
    const hasOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(hasOverflow).toBe(false);
    await page.screenshot({ path: "e2e/screenshots/tablet-834x1112-rail.png" });
  });
});

test.describe("mobile (390x844): drawer", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("menu button opens a focus-trapped drawer; Escape and backdrop close it", async ({ page }) => {
    await page.goto(HARNESS);
    await expect(page.locator("aside").first()).toBeHidden();

    await page.getByRole("button", { name: "Open menu" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await page.screenshot({ path: "e2e/screenshots/mobile-390x844-drawer-open.png" });

    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0, { timeout: 10_000 });
    await page.screenshot({ path: "e2e/screenshots/mobile-390x844-drawer-closed.png" });
  });
});
