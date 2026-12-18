import type { PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import { safeFetch, SsrfBlockedError } from "./ssrfGuard.js";
import { computeInstallationStatus } from "./siteInstallationStatus.js";
import { ANALYTICS_DIAGNOSTIC_EVENT_NAME } from "./analyticsDiagnosticEvent.js";

/**
 * Real "Test Website Connection" checks for the Site Analytics install
 * screen. Every check below either makes a real, SSRF-guarded outbound
 * request (reusing ssrfGuard.ts's `safeFetch` — no new SSRF logic here) or
 * reads real persisted rows — nothing here is simulated or guessed.
 *
 * A (websiteReachable) and B (scriptInstalled) share a single fetch of the
 * configured website's HTML, since B needs the exact same page body A
 * already retrieves — fetching twice would be wasteful and risks a
 * TOCTOU-style inconsistency between the two checks.
 *
 * trackingVerified (Growth Journey Stage 3 fix): a customer must NOT have to
 * wait for a real human visitor to complete Stage 3. Once A-D have all
 * genuinely passed, this check fires one real, SSRF-guarded diagnostic event
 * at the project's own real public ingestion endpoint (same code path a
 * genuine browser beacon uses — see routes/publicAnalytics.ts), tagged with
 * the reserved ANALYTICS_DIAGNOSTIC_EVENT_NAME so that endpoint accepts it
 * (proving the full pipeline — key, origin allowlist, tracking-enabled gate
 * — genuinely works for this project) WITHOUT writing any
 * site_visitors/site_sessions/site_events row of its own. On real success,
 * this persists project_profiles.tracking_verified_at exactly once — never
 * overwritten, never cleared by a later transient failure — which is the
 * single source of truth journeyStages.ts's visitorAnalyticsSignal reads to
 * complete Stage 3 independently of whether any real visitor has ever
 * arrived.
 *
 * visitorEventReceived deliberately reuses computeInstallationStatus's
 * `lastEventAt` (real site_sessions aggregate) rather than querying
 * site_pageviews/site_events directly — this keeps "has a real visitor ever
 * been seen" defined in exactly one place, matching the honesty rule that
 * file's own header comment documents. A dashboard GET to this very route
 * (or to installation-status, or anything else under /site-analytics) never
 * writes to site_sessions, so running this test can never fabricate a
 * "visitor event" of its own. This remains purely informational — it is NOT
 * required for Stage 3 completion any more (see trackingVerified above).
 */

export type CheckStatus = "passed" | "failed" | "waiting";

/**
 * The three customer-facing states (non-technical redesign spec). Computed
 * purely from the checks below — never a second, independent judgment — so
 * "simple" and "technical" views of a single test run can never disagree.
 * Ordered as a funnel: each step is reached only once everything before it
 * is real and working. Reaching `tracking_setup_verified` does NOT require a
 * real human visitor — see trackingVerified's doc comment above — a real
 * visitor's arrival is reported separately via `checks.visitorEventReceived`.
 */
export type SimpleStatus = "website_not_connected" | "website_connected" | "tracking_setup_verified";

export interface SimpleSummary {
  status: SimpleStatus;
  title: string;
  description: string;
  /** One actionable next step, or null when there's nothing to fix. */
  fix: string | null;
}

export interface TestConnectionResult {
  testedAt: string;
  websiteUrl: string | null;
  simple: SimpleSummary;
  checks: {
    websiteReachable: { status: CheckStatus; httpStatus: number | null; finalUrl: string | null; message: string };
    scriptInstalled: { status: CheckStatus; message: string };
    scriptAccessible: { status: CheckStatus; httpStatus: number | null; scriptUrl: string; message: string };
    projectKeyConfigured: { status: CheckStatus; message: string };
    trackingVerified: { status: CheckStatus; message: string };
    visitorEventReceived: { status: CheckStatus; lastEventAt: string | null; message: string };
  };
}

function computeSimpleSummary(checks: TestConnectionResult["checks"]): SimpleSummary {
  if (checks.websiteReachable.status !== "passed") {
    return {
      status: "website_not_connected",
      title: "Website not connected",
      description: checks.websiteReachable.message,
      fix: "Double-check the website address is correct, spelled exactly as it appears in a browser, and publicly accessible (not password-protected or still under construction).",
    };
  }

  if (checks.scriptInstalled.status !== "passed") {
    return {
      status: "website_connected",
      title: "Website connected, but we can't find your tracking code yet",
      description: checks.scriptInstalled.message,
      fix: "Make sure you've pasted the install snippet onto a real, published page of your site (not just saved a draft), then test again.",
    };
  }

  if (checks.scriptAccessible.status !== "passed") {
    return {
      status: "website_connected",
      title: "Your tracking code is installed, but it isn't loading correctly",
      description: checks.scriptAccessible.message,
      fix: "This usually isn't something you need to fix — if it doesn't clear up on its own shortly, contact support.",
    };
  }

  if (checks.projectKeyConfigured.status !== "passed") {
    return {
      status: "website_connected",
      title: "This project is missing a tracking key",
      description: checks.projectKeyConfigured.message,
      fix: "This is a setup problem on our side, not something you need to configure — contact support.",
    };
  }

  if (checks.trackingVerified.status !== "passed") {
    return {
      status: "website_connected",
      title: "We couldn't verify your tracking setup yet",
      description: checks.trackingVerified.message,
      fix: "Fix the issue described above, then test again. If it keeps happening, contact support.",
    };
  }

  return {
    status: "tracking_setup_verified",
    title: "Tracking setup verified",
    description: "Your website is connected and ready to collect visitor data.",
    fix: null,
  };
}

const ANALYTICS_SCRIPT_PATH = "/embed/analytics.js";

/** Matches a <script src="...embed/analytics.js..."> reference, quote style and attribute order agnostic. */
const SCRIPT_REFERENCE_RE = /<script\b[^>]*\bsrc=["']([^"']*embed\/analytics\.js[^"']*)["'][^>]*>/i;

export async function computeTestConnectionResult(
  tenantDb: PoolClient,
  tenantId: string,
  projectId: string,
  opts: { requestOrigin: string },
): Promise<TestConnectionResult> {
  const projectResult = await tenantDb.query<{ public_api_key: string | null }>(
    `SELECT public_api_key FROM projects WHERE id = $1 AND tenant_id = $2`,
    [projectId, tenantId],
  );
  const project = projectResult.rows[0];

  const profileResult = await tenantDb.query<{ website_url: string | null }>(
    `SELECT website_url FROM project_profiles WHERE project_id = $1 AND tenant_id = $2`,
    [projectId, tenantId],
  );
  const websiteUrl = profileResult.rows[0]?.website_url ?? null;

  // --- A + B: fetch the configured website once, reuse the body for both ---
  let websiteReachable: TestConnectionResult["checks"]["websiteReachable"];
  let scriptInstalled: TestConnectionResult["checks"]["scriptInstalled"];
  let fetchedHtml: string | null = null;

  if (!websiteUrl) {
    websiteReachable = {
      status: "failed",
      httpStatus: null,
      finalUrl: null,
      message: "No website URL is configured for this project yet.",
    };
    scriptInstalled = {
      status: "failed",
      message: "Add your website URL first so DevLaunch can check for the tracking script.",
    };
  } else {
    try {
      const res = await safeFetch(websiteUrl, { method: "GET" }, { timeoutMs: 10_000 });
      fetchedHtml = await res.text().catch(() => null);
      websiteReachable = {
        status: res.ok ? "passed" : "failed",
        httpStatus: res.status,
        finalUrl: res.url,
        message: res.ok
          ? `Website responded with HTTP ${res.status}.`
          : `Website responded with HTTP ${res.status} — not a successful response.`,
      };
    } catch (err) {
      const message =
        err instanceof SsrfBlockedError
          ? "This website URL points at a blocked or internal address and cannot be tested."
          : err instanceof Error && /time(d)?[ -]?out/i.test(err.message)
            ? "The website did not respond in time."
            : "The website could not be reached.";
      websiteReachable = { status: "failed", httpStatus: null, finalUrl: null, message };
    }

    if (websiteReachable.status !== "passed" || fetchedHtml === null) {
      scriptInstalled = {
        status: "failed",
        message:
          websiteReachable.status === "passed"
            ? "Could not read the website's HTML to check for the tracking script."
            : "The website must be reachable before DevLaunch can check for the tracking script.",
      };
    } else {
      const match = SCRIPT_REFERENCE_RE.exec(fetchedHtml);
      const keyPresent = Boolean(project?.public_api_key) && fetchedHtml.includes(project!.public_api_key as string);
      scriptInstalled = match
        ? {
            status: "passed",
            message: keyPresent
              ? "Found the DevLaunch tracking script with this project's key on the page."
              : "Found a DevLaunch tracking script reference on the page.",
          }
        : {
            status: "failed",
            message: "No DevLaunch tracking script was found in this page's HTML.",
          };
    }
  }

  // --- C: tracking script endpoint itself reachable ---
  //
  // A plain "is this a 2xx" check is NOT sufficient here: this project's own
  // nginx config (see nginx/templates/default.conf.template) catch-all-
  // proxies any unmatched path to the dashboard's SPA, which returns its
  // own index.html with a 200 for literally any URL that doesn't match a
  // real asset — including this one, if the script isn't actually being
  // served at this path. A naive status-only check would report "passed"
  // for a request that silently got the dashboard's HTML shell instead of
  // real JS, which is exactly the kind of fabricated-looking success this
  // feature exists to prevent. So an apparently-OK response is only
  // trusted when its body actually looks like the real script, not markup.
  const scriptUrl = `${opts.requestOrigin}${ANALYTICS_SCRIPT_PATH}`;
  let scriptAccessible: TestConnectionResult["checks"]["scriptAccessible"];
  try {
    const res = await safeFetch(scriptUrl, { method: "GET" }, { timeoutMs: 10_000 });
    const contentType = res.headers.get("content-type") ?? "";
    const body = res.ok ? await res.text().catch(() => "") : "";
    const looksLikeHtmlFallback = /^\s*<!doctype html|^\s*<html/i.test(body) || /text\/html/i.test(contentType);
    scriptAccessible =
      res.ok && !looksLikeHtmlFallback
        ? {
            status: "passed",
            httpStatus: res.status,
            scriptUrl,
            message: `Tracking script endpoint responded with HTTP ${res.status}.`,
          }
        : res.ok
          ? {
              status: "failed",
              httpStatus: res.status,
              scriptUrl,
              message:
                "This endpoint returned a webpage instead of the tracking script — it isn't actually serving the script file at this URL.",
            }
          : {
              status: "failed",
              httpStatus: res.status,
              scriptUrl,
              message: `Tracking script endpoint responded with HTTP ${res.status}.`,
            };
  } catch {
    scriptAccessible = {
      status: "failed",
      httpStatus: null,
      scriptUrl,
      message: "Tracking script endpoint could not be reached.",
    };
  }

  // --- D: project key configuration (tenant/project-scoped by the WHERE clause above; never returns the key value) ---
  //
  // Deliberately NOT gated on projects.public_widget_enabled any more: that
  // flag controls the SEPARATE lead-capture/chat widget (see
  // publicAnalytics.ts's resolveProject doc comment) and a customer should
  // never have to touch it just to get visitor analytics working. Analytics
  // authorization is now derived automatically from the saved website URL
  // itself (checked as part of A/B above) — the only thing left for this
  // check to honestly confirm is that a tracking key actually exists at all
  // (auto-generated at project creation, but defensively checked here in
  // case that ever isn't true).
  const projectKeyConfigured: TestConnectionResult["checks"]["projectKeyConfigured"] = project?.public_api_key
    ? { status: "passed", message: "A tracking key is configured for this project." }
    : { status: "failed", message: "No tracking key has been generated for this project." };

  // --- trackingVerified: a real diagnostic event, accepted by the real
  // ingestion endpoint — see this file's header comment for the full
  // reasoning. Only attempted once every earlier check has genuinely
  // passed (no point firing a diagnostic ping at a project whose website,
  // script, or key aren't already confirmed real and working).
  let trackingVerified: TestConnectionResult["checks"]["trackingVerified"];
  const prerequisitesPassed =
    websiteReachable.status === "passed" &&
    scriptInstalled.status === "passed" &&
    scriptAccessible.status === "passed" &&
    projectKeyConfigured.status === "passed";

  if (!prerequisitesPassed) {
    trackingVerified = {
      status: "failed",
      message: "Fix the issues above first — DevLaunch can only verify real event delivery once your site, script and key all check out.",
    };
  } else {
    const diagnosticUrl = `${opts.requestOrigin}/api/v1/public/projects/${project!.public_api_key}/analytics/collect`;
    try {
      const res = await safeFetch(
        diagnosticUrl,
        {
          method: "POST",
          headers: { "content-type": "application/json", origin: new URL(websiteUrl as string).origin },
          body: JSON.stringify({
            type: "event",
            eventName: ANALYTICS_DIAGNOSTIC_EVENT_NAME,
            visitorId: `diag_${randomUUID()}`,
            sessionId: `diag_${randomUUID()}`,
          }),
        },
        { timeoutMs: 10_000 },
      );
      const json = res.ok ? await res.json().catch(() => null) : null;
      if (res.ok && json && (json as { tracked?: boolean }).tracked === true) {
        trackingVerified = {
          status: "passed",
          message: "A real diagnostic event was successfully sent to and accepted by DevLaunch's tracking endpoint.",
        };
        // Persisted exactly once — never overwritten by a later run, never
        // cleared by a subsequent failure (see migration 734's header
        // comment). journeyStages.ts's visitorAnalyticsSignal reads this
        // column as the real completion signal for Stage 3.
        await tenantDb.query(
          `UPDATE project_profiles SET tracking_verified_at = now()
           WHERE tenant_id = $1 AND project_id = $2 AND tracking_verified_at IS NULL`,
          [tenantId, projectId],
        );
      } else if (res.ok && json && (json as { tracked?: boolean }).tracked === false) {
        trackingVerified = {
          status: "failed",
          message: "Tracking is turned off for this project — enable it in Settings, then test again.",
        };
      } else {
        trackingVerified = {
          status: "failed",
          message: `Tracking endpoint responded with HTTP ${res.status} and did not accept the diagnostic event.`,
        };
      }
    } catch (err) {
      const message =
        err instanceof SsrfBlockedError
          ? "The tracking endpoint URL points at a blocked or internal address and cannot be tested."
          : err instanceof Error && /time(d)?[ -]?out/i.test(err.message)
            ? "The tracking endpoint did not respond in time."
            : "The diagnostic event could not be delivered to the tracking endpoint.";
      trackingVerified = { status: "failed", message };
    }
  }

  // --- E: real visitor event received ---
  const installationStatus = await computeInstallationStatus(tenantDb, tenantId, projectId, {});
  const visitorEventReceived: TestConnectionResult["checks"]["visitorEventReceived"] = installationStatus.lastEventAt
    ? {
        status: "passed",
        lastEventAt: installationStatus.lastEventAt,
        message: `Last real visitor event received at ${installationStatus.lastEventAt}.`,
      }
    : {
        status: "waiting",
        lastEventAt: null,
        message: "Waiting for first visitor.",
      };

  const checks = {
    websiteReachable,
    scriptInstalled,
    scriptAccessible,
    projectKeyConfigured,
    trackingVerified,
    visitorEventReceived,
  };

  return {
    testedAt: new Date().toISOString(),
    websiteUrl,
    simple: computeSimpleSummary(checks),
    checks,
  };
}
