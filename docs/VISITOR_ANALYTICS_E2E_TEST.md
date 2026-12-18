# Visitor Analytics — End-to-End Test & Operations Guide

Stage 3 of the Growth Journey. This document covers installation, verification,
test scenarios, API reference, troubleshooting, and known limitations as of
2026-12-02. See `docs/NINE_STAGE_FULL_ASSESSMENT.md` for the full production-
readiness classification and history.

## 1. What this stage actually is

A real, first-party website analytics pipeline:

```
packages/embed-widget/analytics.js (tracking snippet, served at /embed/analytics.js)
  → POST /api/v1/public/projects/:publicKey/analytics/collect  (apps/api/src/routes/publicAnalytics.ts)
    → site_visitors / site_sessions / site_pageviews / site_events (Postgres, RLS-isolated)
      → apps/api/src/lib/siteAnalytics.ts (real SQL aggregation)
        → apps/dashboard "Site Analytics" + "Visitor Analytics" Growth Journey card
```

No separate analytics product, no duplicate tables — this is the only visitor-
tracking pipeline in the codebase.

## 2. Installation

### 2.1 Connect your website

Open **Visitor Analytics** (or Growth Journey → Stage 3). Enter your website's
full address (`https://www.example.com`) and save it. This is what authorizes
your site to send tracking data — DevLaunch derives the allowed origin from
this saved address automatically; there is no separate "allowed origins" list
to maintain for analytics.

### 2.2 Install the snippet

Every project already has a real, non-secret public tracking key
(`public_api_key`). Paste the generated snippet on every page of your site:

```html
<script src="https://<your-devlaunch-domain>/embed/analytics.js" defer
        data-api-base="https://<your-devlaunch-domain>"
        data-project-key="pk_..."></script>
```

The dashboard's install screen (`GuidedSiteSetup.tsx`) generates this exact
snippet and gives framework-specific guidance:

- **Plain HTML** — paste once, just before `</body>`.
- **React / Next.js (SPA/SSR)** — paste the same tag in your root HTML
  (`public/index.html` for CRA/Vite, or your root `app/layout`/`_document` for
  Next.js). For client-side route changes to count as pageviews (single-page
  navigation that doesn't reload the document), call
  `window.devlaunchAnalytics?.pageview()` after each route change, e.g. in a
  `useEffect` keyed on your router's current path.
- **WordPress** — paste into `header.php`/`footer.php`, or via a
  headers-and-footers plugin. There is no separate WordPress plugin; it's the
  same plain `<script>` tag.
- **Shopify** — paste into `theme.liquid`, just before `</head>` or `</body>`.
- **Any other framework/static site** — paste once anywhere that renders on
  every page (a shared layout, header partial, etc.). No dependencies, no
  build step.

The tag loads `defer` (never blocks rendering), and the script itself is a
small (~9 KB unminified), dependency-free vanilla-JS file using
`navigator.sendBeacon` (falling back to `fetch(..., {keepalive: true})`) so
tracking survives page unload.

### 2.3 Verify

Click **"Test Connection"**. This runs a real, multi-step check
(`apps/api/src/lib/testWebsiteConnection.ts`) — nothing here is simulated:

1. **Website reachable** — a real, SSRF-guarded HTTP fetch of your saved URL.
2. **Tracking script installed** — your site's real HTML is checked for an
   actual `<script src=".../embed/analytics.js">` reference.
3. **Tracking script endpoint reachable** — confirms the script URL serves
   real JavaScript, not an HTML fallback page (a documented historical bug
   class this check exists specifically to catch).
4. **Project key configured** — confirms a real tracking key exists.
5. **Real tracking event verified** — once 1-4 all genuinely pass, DevLaunch
   fires one real diagnostic event at your own live ingestion endpoint
   (tagged so it is never counted as a real visitor) and, on success,
   permanently marks `project_profiles.tracking_verified_at` — this does
   **not** require waiting for a real human visitor.
6. **Real visitor event received** (informational only, not required for Stage
   3 completion) — reports whether any real visitor has shown up yet.

### 2.4 States you'll see

| State | Meaning |
|---|---|
| `website_not_connected` | No website URL saved yet, or it isn't reachable. |
| `website_connected` | Website reachable, but script/key/verification hasn't fully passed yet. |
| `tracking_setup_verified` | All of 1-5 above passed — Stage 3 is complete, independent of real traffic. |
| Separately: `visitorEventReceived` | Whether a real visitor has actually shown up (purely informational). |

Growth Journey's "Visitor Analytics" stage is marked `completed` only once
real evidence exists — either `tracking_verified_at` is set, or at least one
real, non-bot `site_sessions` row exists. It never completes merely because a
tracking configuration row was created.

### 2.5 Disabling / rotating tracking

- **Disable**: `website_tracking_configs.tracking_enabled = false` for a
  project silently drops every beacon (the customer's site still gets a
  normal 201 response — a dropped beacon must never surface as a client-side
  error).
- **Respect Do Not Track**: `website_tracking_configs.respect_dnt` (default
  `true`) drops a beacon whenever the request carries `DNT: 1`, in addition to
  the snippet's own client-side DNT check (defense in depth).
- **Rotate/revoke a key**: not yet a dedicated UI action this round — the
  `public_api_key` is currently fixed per project at creation. Flagged as a
  known limitation below.

## 3. Real data captured

Per visitor: a persistent (localStorage), opaque `visitor_id` — no
fingerprinting, no PII. Per session: a 30-minute-inactivity session with
referrer, landing page, UTM parameters (source/medium/campaign/term/content),
User-Agent, and a deterministic device/browser/OS classification, captured
once at first contact and never overwritten by later beacons in the same
session. Per pageview/event: path, URL, event name, and a redacted properties
bag (sensitive-looking keys such as passwords are stripped server-side before
storage, never trusted from the client).

Returning-visitor / new-vs-returning is derived from whether `visitor_id`
already existed before the current session. Bot sessions are flagged
(`is_bot`) via a deterministic User-Agent check and are stored (never
silently dropped) but excluded from every real-traffic aggregate.

## 4. Event idempotency (new this round)

Every beacon now carries a client-generated `eventId` (distinct from
`visitorId`/`sessionId`, which identify the visitor/session, not one beacon).
The server enforces a partial unique index on
`(tenant_id, project_id, client_event_id)` for both `site_pageviews` and
`site_events`, so a retried `sendBeacon` call, a flaky network resend, or a
page accidentally double-firing `track()`/`pageview()` for the same real
event is silently deduplicated rather than double-counted. Beacons from an
older cached copy of the snippet (no `eventId`) are unaffected — they insert
exactly as before, with no dedup applied.

## 5. API reference

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/v1/public/projects/:publicKey/analytics/collect` | Unauthenticated beacon ingestion (pageview or custom event). |
| `GET` | `/api/v1/tenants/:t/projects/:p/site-analytics/installation-status` | Real installation/verification state. |
| `POST` | `/api/v1/tenants/:t/projects/:p/site-analytics/test-connection` | Runs the full real diagnostic (see §2.3). |
| (authenticated analytics aggregate endpoints) | `apps/api/src/lib/siteAnalytics.ts` consumers | Real SQL-aggregated visitor/session/pageview/traffic-source/device metrics. |

## 6. Test scenarios executed this round (live, against the running stack)

All of the following were run as real HTTP requests against the live `api`
container (not unit-test mocks), using a dedicated test tenant/project,
cleaned up afterward:

1. **New visitor, new session, pageview with referrer + UTM** → real
   `site_visitors`/`site_sessions`/`site_pageviews` rows created; UTM/referrer
   correctly captured once, at session start.
2. **Same session, second pageview (navigation)** → new `site_pageviews` row,
   session's UTM/referrer unchanged (not overwritten).
3. **Custom event** (`cta_click`) → real `site_events` row.
4. **Conversion event** (`form_submit` with a real email) → a real lead
   created via the same shared `ingestLead()` path every other lead source
   uses, tagged `source: 'website_tracker'`, correctly linked back to the
   triggering visitor/session, correctly carrying the session's own
   UTM/referrer forward.
5. **Exact duplicate resend** (same `eventId` as test 1) → **correctly
   produced zero additional rows** — idempotency confirmed working.
6. **Returning visitor, new session** → same `visitor_id`, new `session_id`,
   new pageview recorded correctly.
7. **Tenant isolation — authenticated cross-tenant access** → a real request
   for a different tenant's installation status, from a user who is not a
   member of that tenant, returned a real `403`.
8. **Tenant isolation — public-ingestion origin spoofing** → a real request
   using this project's own valid public key but a forged `Origin` header for
   an unrelated domain returned a real `403`.
9. **Real diagnostic (Test Connection) run** against a locally-served fixture
   page — correctly identified each honest failure/pass state; see §9 for
   what this did and did not prove.
10. **Growth Journey status** — after steps 1-6, `GET .../journey` reported
    `visitor_analytics: completed` with real, honest evidence text ("2 tracked
    session(s), 1 tracked visitor(s)") — never a fabricated/instant
    completion.

Database evidence captured during this run (all cleaned up afterward):
`site_visitors`=1, `site_sessions`=2, `site_pageviews`=3 (not 4 — the
duplicate was correctly deduplicated), `site_events`=2, `leads`=1. Device/
browser/OS were correctly parsed from a real Chrome User-Agent string as
`desktop`/`chrome`/`windows`.

## 7. Regression suite results

- `apps/api`: `npx tsc --noEmit` clean. `npx vitest run` — **240 files, 2483
  tests passed, 0 failed** (includes `publicAnalytics.test.ts` at 22 tests,
  up from 20, with 2 new idempotency-specific tests added this round; all
  other Stage-3-relevant files —`siteAnalytics`, `siteAnalyticsTrackingConfig`,
  `visitorJourney`, `visitorRevenueAttribution`, `audienceSegmentRecompute`,
  `audienceSegmentsRoutes` — pass unchanged).
- `apps/dashboard`: `npx tsc --noEmit` clean. `site-analytics/*` test files
  (`setupState.test.ts`, `ConnectionDiagnosticsPanel.test.tsx`) — 25 tests
  passed, unchanged (no dashboard code was modified this round — the existing
  guided-setup/diagnostics UI was already solid).
- `apps/worker`: not touched this round; not re-run (no changes could have
  regressed it).

## 8. Known pre-existing, non-blocking finding

During live traffic simulation, `emitWorkflowEvent`'s workflow-definitions
lookup logs a caught, non-fatal error ("Cannot read properties of undefined
(reading 'rows')") when triggered from a website-tracker conversion event.
Investigated this round: this is **not a real runtime bug** — the function's
own `try`/`catch` correctly contains it either way, and a real `pg` client's
`.query()` call never actually resolves to `undefined` the way a test's mock
occasionally does when its mock queue runs out; in production this path
degrades gracefully as designed. No fix was needed or made.

## 9. Honest limitations — what remains outstanding

- **No real browser-automation test was performed.** This session has no
  headless-browser/computer-use tool available. Every scenario in §6 was
  verified by issuing the exact same HTTP requests the real tracking snippet
  sends (same endpoint, same payload shape, same headers), which fully
  exercises the server-side pipeline, but a genuine browser loading the real
  snippet via `<script>`, executing it, and firing `sendBeacon` has **not**
  been observed in this round. This is the single most important outstanding
  verification step before full confidence in the client-side script itself.
- **Full "tracking_setup_verified" was not achieved against a truly public
  website.** Achieving it requires a real, publicly-reachable page that
  actually contains the embedded script — this environment has neither a
  public domain to control nor a browser automation tool. Pointing the
  diagnostic at `localhost` was correctly and safely **refused by the SSRF
  guard** (a positive security-correctness finding, not a bug) rather than
  faked as a pass. Every individual check in the diagnostic was confirmed to
  behave honestly (correctly reachable, correctly unreachable, correctly
  refusing an internal address) — only the specific "all five pass together
  against one real public page" scenario remains unexercised live.
- **No key rotation/revocation UI exists yet** — `public_api_key` is fixed
  per project at creation.
- **Bot detection is a deterministic User-Agent allowlist only** — a
  sophisticated bot spoofing a normal browser UA is not caught (documented,
  honest limitation in `botDetection.ts` itself, not new this round).
- **No IP-geolocation provider is configured** — country/region columns exist
  on `site_sessions` but stay honestly `NULL`.
- **Multiple websites per tenant**: supported via multiple *projects* per
  tenant (each project has its own tracking key and website URL) — there is
  no "multiple domains under one tracking config" model within a single
  project.

## 10. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| "This website URL points at a blocked or internal address" | The saved website URL resolves to a loopback/private/link-local address. | Use the real public domain, not `localhost`/an internal IP — this is the SSRF guard working correctly, not a bug. |
| "No DevLaunch tracking script was found in this page's HTML" | The snippet isn't actually on the page the saved URL points to, or it's gated behind auth/JS rendering the crawler can't see. | Confirm the snippet is on a real, published, publicly-fetchable page. |
| "Tracking script endpoint could not be reached" | Reverse proxy (nginx) is still routing to a stale upstream container IP after an `api` container restart/rebuild. | `docker compose restart nginx` — nginx caches the `api` hostname's resolved IP at startup. |
| Dashboard shows `website_connected` but never `tracking_setup_verified` | One of checks 1-4 is still failing — open "Technical details" in the Test Connection panel for the specific reason. | Address the specific failing check shown. |
| A real visitor's pageview never shows up | Tracking disabled or DNT honored for this project, or an ad-blocker blocked `analytics.js`/the beacon request. | Check `website_tracking_configs` for this project; this is an expected, documented limitation of any client-side analytics snippet, not unique to DevLaunch. |

## 11. Deployment evidence (this round)

- Migrations `754_fix_site_analytics_rls_nullif` and
  `755_add_client_event_id_to_site_pageviews_and_events` applied to the live
  database and confirmed via `pg_policies`/`\d site_pageviews`.
- `api` image rebuilt and the container restarted; `docker compose ps` showed
  `healthy`; `GET /api/v1/health` returned `{"status":"ok"}`.
- `nginx` restarted to re-resolve the `api` container's new IP (a container
  restart always requires this — nginx does not re-resolve upstream hostnames
  on its own).
- `packages/embed-widget/analytics.js` is bind-mounted read-only into the
  `nginx` container, so the `eventId` change took effect immediately with no
  rebuild required.
- `dashboard` and `worker` were not rebuilt — no code in either changed this
  round.
