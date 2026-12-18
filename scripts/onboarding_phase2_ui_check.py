#!/usr/bin/env python3
"""Real, honest Playwright check of the Phase 2 onboarding wizard UI against
the actual running dashboard+api containers (http://localhost:3000 /
http://localhost:4000). Registers a real user via the API, injects the real
tokens into localStorage, then drives the real wizard UI end-to-end and
screenshots it at 1440/1280/768/390px.

Run: python3 scripts/onboarding_phase2_ui_check.py
"""
import json
import random
import string
import sys
import urllib.request

from playwright.sync_api import sync_playwright

API_BASE = "http://localhost:4000/api/v1"
APP_BASE = "http://localhost:3000"
SHOT_DIR = "/tmp/onboarding_phase2_shots"

failures = []


def ok(name):
    print(f"PASS - {name}")


def bad(name, detail=""):
    failures.append(name)
    print(f"FAIL - {name} {detail}")


def rand(n=8):
    return "".join(random.choices(string.ascii_lowercase + string.digits, k=n))


def api(method, path, body=None, token=None):
    headers = {"content-type": "application/json"}
    if token:
        headers["authorization"] = f"Bearer {token}"
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(f"{API_BASE}{path}", data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req) as resp:
            return resp.status, json.loads(resp.read().decode())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode())


def main():
    import os

    os.makedirs(SHOT_DIR, exist_ok=True)

    email = f"p2ui-{rand()}@example.com"
    status, reg = api("POST", "/auth/register", {"email": email, "password": "correct horse battery staple", "fullName": "Phase2 UI User"})
    if status != 201:
        bad("register user", str(reg))
        sys.exit(1)
    ok("register user")
    token = reg["accessToken"]
    refresh = reg.get("refreshToken", "")

    status, tenant_res = api("POST", "/tenants", {"slug": f"p2ui-{rand()}", "name": "Phase2 UI Workspace", "industry": "testing"}, token)
    if status != 201:
        bad("create tenant", str(tenant_res))
        sys.exit(1)
    ok("create tenant")
    tenant_id = tenant_res["tenant"]["id"]

    status, projects_res = api("GET", f"/tenants/{tenant_id}/projects", None, token)
    project_id = projects_res["projects"][0]["id"]
    ok("resolve auto-created project")

    with sync_playwright() as p:
        browser = p.chromium.launch()

        def new_page(viewport):
            ctx = browser.new_context(viewport=viewport)
            page = ctx.new_page()
            page.goto(APP_BASE)
            page.evaluate(
                """([token, refresh]) => {
                    localStorage.setItem('devlaunch_access_token', token);
                    localStorage.setItem('devlaunch_refresh_token', refresh);
                }""",
                [token, refresh],
            )
            return ctx, page

        # --- Fill the wizard at desktop size, verify Step 1/2/3/Done ---
        ctx, page = new_page({"width": 1440, "height": 900})
        page.goto(f"{APP_BASE}/tenants/{tenant_id}/projects/{project_id}/onboarding")
        page.wait_for_timeout(1500)

        try:
            page.fill("input[type='url']", "https://acme-ui-check.example")
            page.fill("input[placeholder='Acme Inc.']", "Acme UI Check Co")
            page.fill("textarea[placeholder^='What do you sell, and to whom']", "We help B2B SaaS teams find their ICP faster.")
            page.fill("textarea[placeholder^='A short description']", "A revenue intelligence platform.")
            page.fill("textarea[placeholder^='What do you sell? List']", "Forecasting, pipeline analytics")
            page.fill("input[placeholder^='e.g. United States']", "United States, Canada")
            page.fill("textarea[placeholder^='What are you trying to achieve']", "Grow qualified pipeline 2x")
            page.fill("textarea[placeholder^='Who are your main customer']", "RevOps leaders")
            page.fill("textarea[placeholder^='Anything you know about your market']", "Competitive space")
            ok("Step 1: filled all richer business fields")
        except Exception as e:
            bad("Step 1: fill fields", str(e))

        page.screenshot(path=f"{SHOT_DIR}/step1_1440.png", full_page=True)

        try:
            page.click("button:has-text('Next: pick an industry')")
            page.wait_for_timeout(800)
            page.wait_for_selector("text=From industry template", timeout=5000)
            ok("Step 2: shows 'From industry template' badge (honest source label)")
        except Exception as e:
            bad("Step 2: badge check", str(e))

        page.screenshot(path=f"{SHOT_DIR}/step2_1440.png", full_page=True)

        try:
            page.click("input[name='industryTemplate']")
            page.click("button:has-text('Next: review')")
            page.wait_for_timeout(500)
            page.wait_for_selector("text=You entered this")
            page.wait_for_selector("text=Acme UI Check Co")
            ok("Step 3: review shows entered business name under 'You entered this'")
        except Exception as e:
            bad("Step 3: review check", str(e))

        page.screenshot(path=f"{SHOT_DIR}/step3_1440.png", full_page=True)

        try:
            page.click("button:has-text('Apply template')")
            page.wait_for_selector("text=Your workspace is ready!", timeout=10000)
            ok("Apply: reaches Done screen")
            page.wait_for_selector("text=AI growth recommendations")
            page.wait_for_selector("text=AI recommendations are currently unavailable.")
            ok("Done screen: AI card honestly shows not_configured (no real LLM key wired into this container)")
        except Exception as e:
            bad("Apply/Done screen", str(e))

        page.screenshot(path=f"{SHOT_DIR}/done_1440.png", full_page=True)

        # --- Responsive checks across viewports, including Done screen ---
        for w, h in [(1440, 900), (1280, 800), (768, 1024), (390, 844)]:
            ctx2, page2 = new_page({"width": w, "height": h})
            page2.goto(f"{APP_BASE}/tenants/{tenant_id}/projects/{project_id}/onboarding")
            page2.wait_for_selector("text=Your workspace is ready!", timeout=10000)
            page2.wait_for_timeout(500)
            overflow = page2.evaluate(
                "() => ({scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth})"
            )
            if overflow["scrollWidth"] > overflow["clientWidth"] + 1:
                bad(f"Done screen @ {w}px: horizontal overflow", str(overflow))
            else:
                ok(f"Done screen @ {w}px: no horizontal overflow ({overflow})")
            page2.screenshot(path=f"{SHOT_DIR}/done_{w}.png", full_page=True)

            # Also check Step 1 (richer form) for overflow at each size.
            page2.goto(f"{APP_BASE}/tenants/{tenant_id}/projects/{project_id}/onboarding")
            page2.wait_for_timeout(300)
            page2.click("button:has-text('Review setup')")
            page2.wait_for_timeout(500)
            overflow2 = page2.evaluate(
                "() => ({scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth})"
            )
            if overflow2["scrollWidth"] > overflow2["clientWidth"] + 1:
                bad(f"Step 1 (review mode) @ {w}px: horizontal overflow", str(overflow2))
            else:
                ok(f"Step 1 (review mode) @ {w}px: no horizontal overflow ({overflow2})")
            page2.screenshot(path=f"{SHOT_DIR}/step1_review_{w}.png", full_page=True)
            ctx2.close()

        ctx.close()
        browser.close()

    print(f"\nScreenshots saved under {SHOT_DIR}")
    if failures:
        print(f"\n{len(failures)} CHECK(S) FAILED: {failures}")
        sys.exit(1)
    print("\nALL UI CHECKS PASSED")


if __name__ == "__main__":
    main()
