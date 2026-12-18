import { useEffect, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  CodeBlock,
  Collapsible,
  CopyField,
  Field,
  Input,
  ProgressBar,
  Stepper,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "../../ui";
import { api, ApiError, API_BASE_URL } from "../../api/client";
import type { Project } from "../../api/types";
import { SETUP_STEPS, VERIFICATION_COPY, currentSetupStep, setupStepIndex, verificationState, type InstallationStatusLike } from "./setupState";

/**
 * Growth Journey Stage 3 ("Visitor Analytics") guided setup flow.
 *
 * Audit finding this replaces: today clicking Stage 3 dropped a user
 * straight onto the full Site Analytics page, which — if no real visitor
 * data existed yet — just said "This project doesn't have a public key
 * configured yet" (InstallationVerification.tsx's old copy) with no
 * guidance on what to do about it. Every project actually already HAS a
 * real public_api_key from the moment it's created (see
 * apps/api/src/routes/projects.ts and routes/tenants.ts's auto-created
 * first project) — there is no "provisioning" step to build; the real gap
 * was that nobody ever told the user their key exists, what to do with it,
 * or whether it's actually working.
 *
 * Reuses 100% of existing backend infra — no new tracking system:
 *   - the project's real public_api_key (routes/projects.ts)
 *   - the real saved website URL (project_profiles via routes/profile.ts)
 *   - the real embed snippet (packages/embed-widget/analytics.js)
 *   - the real installation-status check
 *     (apps/api/src/lib/siteInstallationStatus.ts via
 *     GET .../site-analytics/installation-status), which only ever reports
 *     "verified" off a real, tenant-and-project-scoped site_sessions row —
 *     never a guessed/assumed boolean.
 *
 * Resuming: every "which step are we on" decision is derived from real
 * backend state the parent (SiteAnalyticsPage) already loaded — a saved
 * website URL, and a real installation-status check — never a client-only
 * flag. Reloading this page, or opening it on a different device, resumes
 * at the same real step.
 */

interface Profile {
  id?: string;
  tenant_id?: string;
  project_id?: string;
  company_name: string | null;
  industry: string | null;
  website_url: string | null;
  value_proposition: string | null;
  target_markets: string[] | null;
  goals: Record<string, unknown> | null;
  metadata: Record<string, unknown> | null;
}

function apiOrigin(): string {
  return API_BASE_URL.replace(/\/api\/v1\/?$/, "");
}

function htmlSnippet(base: string, publicApiKey: string): string {
  return `<script src="${base}/embed/analytics.js" defer
        data-api-base="${base}"
        data-project-key="${publicApiKey}"></script>`;
}

function reactSnippet(base: string, publicApiKey: string): string {
  return `<!-- public/index.html — add before </body>, same as any other static HTML site -->
<script src="${base}/embed/analytics.js" defer
        data-api-base="${base}"
        data-project-key="${publicApiKey}"></script>

// Optional, for single-page apps: call this after each client-side route
// change so route changes are tracked as pageviews too.
useEffect(() => {
  window.devlaunchAnalytics?.pageview();
}, [location.pathname]);`;
}

function wordpressSnippet(base: string, publicApiKey: string): string {
  return `<script src="${base}/embed/analytics.js" defer
        data-api-base="${base}"
        data-project-key="${publicApiKey}"></script>

<!-- Appearance > Theme File Editor > header.php or footer.php, just before
     </head> or </body>. If you'd rather not edit theme files, a
     "header/footer scripts" plugin (e.g. "Insert Headers and Footers" /
     "WPCode") has a field to paste this snippet into instead. There is no
     separate WordPress plugin — this is the same plain <script> tag used
     on any site. -->`;
}

function shopifySnippet(base: string, publicApiKey: string): string {
  return `<script src="${base}/embed/analytics.js" defer
        data-api-base="${base}"
        data-project-key="${publicApiKey}"></script>

<!-- Online Store > Themes > (Customize theme's menu) > Edit code >
     theme.liquid, just before </head> (or </body>). Shopify's separate
     "Custom pixels" tool (Settings > Customer events) is for Shopify's own
     consent-gated ads/analytics pixels — this is the same plain <script>
     tag used on any other site, so pasting it into theme.liquid is the
     simplest way to load it identically everywhere. -->`;
}

function customSnippet(base: string, publicApiKey: string): string {
  return `<script src="${base}/embed/analytics.js" defer
        data-api-base="${base}"
        data-project-key="${publicApiKey}"></script>

<!-- Works with any framework or static site: paste this once, anywhere
     that renders on every page (a root layout, a shared header/footer
     include, a global <head> partial, etc.). It has no dependencies and no
     build step. -->`;
}

function isValidHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function hostOf(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).host || null;
  } catch {
    return null;
  }
}

type CheckStatus = "passed" | "failed" | "waiting";
type SimpleStatus = "website_not_connected" | "website_connected" | "tracking_setup_verified";

interface TestConnectionResult {
  testedAt: string;
  websiteUrl: string | null;
  simple: { status: SimpleStatus; title: string; description: string; fix: string | null };
  checks: {
    websiteReachable: { status: CheckStatus; httpStatus: number | null; finalUrl: string | null; message: string };
    scriptInstalled: { status: CheckStatus; message: string };
    scriptAccessible: { status: CheckStatus; httpStatus: number | null; scriptUrl: string; message: string };
    projectKeyConfigured: { status: CheckStatus; message: string };
    trackingVerified: { status: CheckStatus; message: string };
    visitorEventReceived: { status: CheckStatus; lastEventAt: string | null; message: string };
  };
}

const CHECK_LABELS: Array<{ key: keyof TestConnectionResult["checks"]; label: string }> = [
  { key: "websiteReachable", label: "Website reachable" },
  { key: "scriptInstalled", label: "Tracking script installed on your site" },
  { key: "scriptAccessible", label: "Tracking script endpoint reachable" },
  { key: "projectKeyConfigured", label: "Project key configured" },
  { key: "trackingVerified", label: "Real tracking event verified" },
  { key: "visitorEventReceived", label: "Real visitor event received (optional)" },
];

function checkBadgeTone(status: CheckStatus): "success" | "danger" | "neutral" {
  if (status === "passed") return "success";
  if (status === "failed") return "danger";
  return "neutral";
}

function checkBadgeText(status: CheckStatus): string {
  if (status === "passed") return "Passed";
  if (status === "failed") return "Failed";
  return "Waiting";
}

function simpleBadgeTone(status: SimpleStatus): "success" | "warning" | "neutral" {
  if (status === "tracking_setup_verified") return "success";
  if (status === "website_connected") return "warning";
  return "neutral";
}

// How long to wait before silently re-checking on your behalf while setup
// hasn't verified yet — so you don't have to keep clicking Retry yourself
// while you fix something and come back.
const AUTO_REFRESH_MS = 15_000;
const AUTO_REFRESH_MAX_ATTEMPTS = 8; // ~2 minutes total

/**
 * The one "Test Connection" action a non-technical customer needs — see
 * apps/api/src/lib/testWebsiteConnection.ts's `computeSimpleSummary` for the
 * single source of truth behind the headline status/explanation/fix shown
 * here (never computed twice, so this view and "Technical details" below
 * can never disagree). The full check-by-check breakdown (A-E) stays
 * available but collapsed, for anyone who wants it — nobody has to open
 * DevTools or inspect Network requests to understand what's wrong.
 *
 * `onTrackingConfirmed` lets the parent's own installation-status state
 * (and therefore the Stepper above) advance the moment a real visitor event
 * is actually detected — reusing that existing progression mechanism
 * instead of inventing a second one.
 */
export function ConnectionDiagnosticsPanel({
  tenantId,
  projectId,
  onTrackingConfirmed,
  icpProfilesPath,
}: {
  tenantId: string | undefined;
  projectId: string | undefined;
  onTrackingConfirmed?: () => void;
  /** Where "Continue to Stage 4" should navigate — omitted, the button is hidden. */
  icpProfilesPath?: string;
}) {
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<TestConnectionResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showTechnicalDetails, setShowTechnicalDetails] = useState(false);

  async function runTest() {
    if (!tenantId || !projectId) return null;
    setTesting(true);
    setError(null);
    try {
      const res = await api.post<{ testConnection: TestConnectionResult }>(
        `/tenants/${tenantId}/projects/${projectId}/site-analytics/test-connection`,
      );
      setResult(res.testConnection);
      if (res.testConnection.simple.status === "tracking_setup_verified") onTrackingConfirmed?.();
      return res.testConnection;
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not run the connection test.");
      return null;
    } finally {
      setTesting(false);
    }
  }

  // Auto-refresh: once a website is connected but setup hasn't verified yet
  // (e.g. the script was just pasted and needs a moment to propagate), keep
  // quietly checking in the background so you don't have to remember to come
  // back and click Retry — stops as soon as setup verifies, you navigate
  // away, or a few minutes pass. Does NOT wait on a real visitor — setup
  // verification never depends on one.
  useEffect(() => {
    if (result?.simple.status !== "website_connected") return undefined;
    let cancelled = false;
    let attempts = 0;
    const timer = setInterval(async () => {
      attempts += 1;
      if (cancelled) return;
      const next = await runTest();
      if (cancelled) return;
      if (next?.simple.status === "tracking_setup_verified" || attempts >= AUTO_REFRESH_MAX_ATTEMPTS) {
        clearInterval(timer);
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, AUTO_REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result?.simple.status, tenantId, projectId]);

  return (
    <div className="mt-5 border-t border-border pt-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-body-sm font-medium">Test Connection</p>
          <p className="text-body-sm text-muted-foreground">
            Having a website address and tracking key saved doesn't by itself mean tracking is working — run a real
            check to find out.
          </p>
        </div>
        <Button onClick={runTest} disabled={testing}>
          {testing ? "Testing..." : result ? "Retry" : "Test Connection"}
        </Button>
      </div>

      {error ? <p className="mt-3 text-body-sm text-danger-fg">{error}</p> : null}

      {result ? (
        <div className="mt-4 flex flex-col gap-3">
          <div className="flex flex-col gap-2 rounded-md border border-border p-4">
            <div className="flex items-center gap-2">
              <Badge tone={simpleBadgeTone(result.simple.status)}>{result.simple.title}</Badge>
            </div>
            <p className="text-body-sm text-muted-foreground">{result.simple.description}</p>
            {result.simple.fix ? (
              <p className="text-body-sm font-medium">What to do: {result.simple.fix}</p>
            ) : null}
            {result.simple.status === "tracking_setup_verified" ? (
              <p className="text-body-sm text-muted-foreground">
                {result.checks.visitorEventReceived.status === "passed"
                  ? `Real visitor data is already coming in (last seen ${new Date(result.checks.visitorEventReceived.lastEventAt as string).toLocaleString()}).`
                  : "Waiting for your first visitor — this will update automatically once someone visits your site. Analytics will stay empty until then."}
              </p>
            ) : null}
            <p className="text-body-sm text-muted-foreground">
              Last tested: {new Date(result.testedAt).toLocaleString()}
            </p>
          </div>

          {result.simple.status === "tracking_setup_verified" && icpProfilesPath ? (
            <Button asChild variant="secondary" className="w-fit">
              <Link to={icpProfilesPath}>Continue to Stage 4: Ideal Customer Profile</Link>
            </Button>
          ) : null}

          <Collapsible
            title="Technical details"
            description="The individual checks behind the result above — for anyone who wants to see exactly what was tested."
            open={showTechnicalDetails}
            onOpenChange={setShowTechnicalDetails}
          >
            <ul className="flex flex-col gap-2">
              {CHECK_LABELS.map(({ key, label }) => {
                const check = result.checks[key];
                return (
                  <li key={key} className="flex flex-col gap-1 rounded-md border border-border p-3">
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-body-sm font-medium">{label}</span>
                      <Badge tone={checkBadgeTone(check.status)}>{checkBadgeText(check.status)}</Badge>
                    </div>
                    <p className="text-body-sm text-muted-foreground">{check.message}</p>
                  </li>
                );
              })}
            </ul>
          </Collapsible>
        </div>
      ) : null}
    </div>
  );
}

export function GuidedSiteSetup({
  tenantId,
  projectId,
  project,
  profile,
  onProfileSaved,
  installationStatus,
  checkingInstallation,
  checkError,
  onCheckInstallation,
  fullAnalyticsPath,
  hideAnalyticsCta,
}: {
  tenantId: string | undefined;
  projectId: string | undefined;
  project: Project | null;
  profile: Profile | null;
  onProfileSaved: (profile: Profile) => void;
  installationStatus: InstallationStatusLike | null;
  checkingInstallation: boolean;
  checkError: string | null;
  onCheckInstallation: () => void;
  fullAnalyticsPath: string;
  /** Suppress the "Open Full Site Analytics" card — used when this flow is embedded inline on that same page (the Advanced section), where linking to itself would be pointless. */
  hideAnalyticsCta?: boolean;
}) {
  const publicApiKey = project?.public_api_key ?? null;
  const websiteUrl = profile?.website_url ?? null;
  const setupVerified = Boolean(installationStatus?.trackingSetupVerifiedAt);
  const step = currentSetupStep({ websiteUrl, setupVerified });
  const stepIndex = setupStepIndex(step);
  const icpProfilesPath = tenantId && projectId ? `/tenants/${tenantId}/projects/${projectId}/icp-profiles` : undefined;

  const [urlDraft, setUrlDraft] = useState(websiteUrl ?? "");
  const [urlError, setUrlError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  async function handleConnect(e: FormEvent) {
    e.preventDefault();
    if (!tenantId || !projectId) return;
    const trimmed = urlDraft.trim();
    if (!isValidHttpUrl(trimmed)) {
      setUrlError("Enter a full website address, like https://example.com");
      return;
    }
    setUrlError(null);
    setSaveError(null);
    setSaving(true);
    try {
      // Merge onto the existing saved profile rather than sending only
      // websiteUrl: PUT /profile is a full upsert (ON CONFLICT DO UPDATE SET
      // every column to whatever was sent), so omitting a field would wipe
      // it out — in particular, clearing value_proposition here would
      // silently un-complete the Growth Journey's Business Setup stage.
      const res = await api.put<{ profile: Profile }>(`/tenants/${tenantId}/projects/${projectId}/profile`, {
        companyName: profile?.company_name ?? undefined,
        industry: profile?.industry ?? undefined,
        websiteUrl: trimmed,
        valueProposition: profile?.value_proposition ?? undefined,
        targetMarkets: profile?.target_markets ?? undefined,
        goals: profile?.goals ?? undefined,
        metadata: profile?.metadata ?? undefined,
      });
      onProfileSaved(res.profile);
    } catch (err) {
      setSaveError(err instanceof ApiError ? err.message : "Could not save your website address.");
    } finally {
      setSaving(false);
    }
  }

  const connectedHost = hostOf(websiteUrl);
  const allowedHosts = (project?.allowed_origins ?? []).map((o) => hostOf(o)).filter((h): h is string => Boolean(h));
  const base = apiOrigin();
  const vState = verificationState(installationStatus, Boolean(checkError));
  const vCopy = VERIFICATION_COPY[vState];

  return (
    <div className="flex flex-col gap-5">
      <Card>
        <CardHeader>
          <CardTitle>Understand Your Website Visitors</CardTitle>
          <CardDescription>
            See who's visiting your site, which pages they view, where they come from, and which visits turn into
            leads — using the same real, first-party tracking data as the rest of your dashboard.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-5">
          <Stepper steps={SETUP_STEPS.map((s) => ({ label: s.label, description: s.description }))} current={stepIndex} />
          <ProgressBar
            label="Setup progress"
            value={stepIndex + (step === "analytics" ? 1 : 0)}
            max={SETUP_STEPS.length}
            valueLabel={step === "analytics" ? "Complete" : `Step ${stepIndex + 1} of ${SETUP_STEPS.length}`}
            tone={step === "analytics" ? "success" : "brand"}
          />
        </CardContent>
      </Card>

      {/* Step 1: Connect website */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            Connect your website
            {step !== "connect" ? <Badge tone="neutral">Website saved</Badge> : null}
          </CardTitle>
          <CardDescription>
            Confirm the website you want to track. We'll use this to show you a clear tracking code and to help spot
            if data ever arrives from the wrong site. Saving a website address here doesn't yet mean tracking is
            working — use "Test Connection" below to find out.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form className="flex flex-col gap-4" onSubmit={handleConnect}>
            <Field label="Website address" error={urlError} help="Include https:// — e.g. https://www.example.com">
              <Input
                value={urlDraft}
                onChange={(e) => setUrlDraft(e.target.value)}
                placeholder="https://www.example.com"
                aria-invalid={Boolean(urlError)}
              />
            </Field>
            {saveError ? <p className="text-body-sm text-danger-fg">{saveError}</p> : null}
            <div className="flex items-center gap-3">
              <Button type="submit" disabled={saving}>
                {saving ? "Saving..." : connectedHost ? "Update website" : "Connect website"}
              </Button>
              {connectedHost ? <span className="text-body-sm text-muted-foreground">Saved: {connectedHost}</span> : null}
            </div>
          </form>

          {connectedHost ? (
            <ConnectionDiagnosticsPanel
              tenantId={tenantId}
              projectId={projectId}
              onTrackingConfirmed={onCheckInstallation}
              icpProfilesPath={icpProfilesPath}
            />
          ) : null}

          {publicApiKey ? (
            <div className="mt-5 border-t border-border pt-4">
              <CopyField label="Your site's tracking key" value={publicApiKey} />
              <p className="mt-2 text-body-sm text-muted-foreground">
                This key is safe to put in your website's public code — it's not a secret. It only ever lets your
                site send visitor data in; it can't read or change anything in your account.
              </p>
            </div>
          ) : connectedHost ? (
            <div className="mt-5 border-t border-border pt-4">
              <p className="text-body-sm text-danger-fg">
                This project doesn't have a tracking key yet. Every project is supposed to get one automatically when
                it's created, so this means something went wrong on our side, not with anything you did — there is no
                install snippet to show you until this is fixed. Contact support with this project's ID
                {projectId ? ` (${projectId})` : ""} so a tracking key can be issued.
              </p>
            </div>
          ) : null}
        </CardContent>
      </Card>

      {/* Steps 2+3: Install + Verify (one screen — see file doc comment on why these are combined) */}
      <Card className={step === "connect" ? "opacity-60" : undefined}>
        <CardHeader>
          <CardTitle>Install this code on your website</CardTitle>
          <CardDescription>
            Paste this snippet on every page of your site, then use "Check your installation" to confirm it's
            genuinely working — copying the code alone doesn't prove anything until a real visit comes through.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-5">
          {!publicApiKey ? (
            connectedHost ? (
              <p className="text-body-sm text-danger-fg">
                This project doesn't have a tracking key configured, so there's no install snippet to show —
                this is a backend configuration problem, not something missing in your website setup. Contact
                support with this project's ID{projectId ? ` (${projectId})` : ""} to get one issued. Nothing has
                been installed or verified.
              </p>
            ) : (
              <p className="text-body-sm text-muted-foreground">Connect your website above first.</p>
            )
          ) : (
            <>
              <Tabs defaultValue="html">
                <TabsList>
                  <TabsTrigger value="html">HTML</TabsTrigger>
                  <TabsTrigger value="react">React / Next.js</TabsTrigger>
                  <TabsTrigger value="wordpress">WordPress</TabsTrigger>
                  <TabsTrigger value="shopify">Shopify</TabsTrigger>
                  <TabsTrigger value="other">Other / custom</TabsTrigger>
                </TabsList>
                <TabsContent value="html">
                  <CodeBlock code={htmlSnippet(base, publicApiKey)} language="html" title="Paste just before </body>" />
                </TabsContent>
                <TabsContent value="react">
                  <CodeBlock code={reactSnippet(base, publicApiKey)} language="html" title="index.html + optional SPA route tracking" />
                </TabsContent>
                <TabsContent value="wordpress">
                  <CodeBlock code={wordpressSnippet(base, publicApiKey)} language="html" title="header.php / footer.php / a headers-and-footers plugin" />
                </TabsContent>
                <TabsContent value="shopify">
                  <CodeBlock code={shopifySnippet(base, publicApiKey)} language="html" title="theme.liquid, just before </head> or </body>" />
                </TabsContent>
                <TabsContent value="other">
                  <CodeBlock code={customSnippet(base, publicApiKey)} language="html" title="Any framework or static site" />
                </TabsContent>
              </Tabs>

              <div className="flex flex-wrap items-center gap-3 border-t border-border pt-4">
                <Button variant="secondary" onClick={onCheckInstallation} disabled={checkingInstallation}>
                  {checkingInstallation ? "Checking..." : "Check your installation"}
                </Button>
                <Badge
                  tone={
                    vState === "setup_verified"
                      ? "success"
                      : vState === "verification_failed"
                        ? "danger"
                        : "neutral"
                  }
                >
                  {vCopy.title}
                </Badge>
              </div>
              <p className="text-body-sm text-muted-foreground">{vCopy.description}</p>

              {installationStatus?.domainMismatch ? (
                <p className="text-body-sm text-warning-fg">
                  The most recent visit came from <strong>{installationStatus.lastEventDomain}</strong>, which doesn't
                  match this project's connected domain{allowedHosts.length > 0 ? ` (${allowedHosts.join(", ")})` : ""}.
                  If that's really your site, add its exact address to this project's allowed origins in Project
                  Settings.
                </p>
              ) : null}
            </>
          )}
        </CardContent>
        <CardFooter>
          <Collapsible title="Advanced / technical details" className="w-full border-0 shadow-none">
            <dl className="grid grid-cols-1 gap-2 text-body-sm sm:grid-cols-2">
              <div>
                <dt className="text-muted-foreground">Tracking key</dt>
                <dd className="font-mono">{publicApiKey ?? "—"}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Last event received</dt>
                <dd>{installationStatus?.lastEventAt ? new Date(installationStatus.lastEventAt).toLocaleString() : "Never"}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Total sessions ever recorded</dt>
                <dd>{installationStatus?.totalSessionsEver ?? 0}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Verification window</dt>
                <dd>{installationStatus ? `${installationStatus.thresholdHours}h` : "24h"}</dd>
              </div>
            </dl>
          </Collapsible>
        </CardFooter>
      </Card>

      {/* Step 4: analytics preview / link to full page */}
      {step === "analytics" && !hideAnalyticsCta ? (
        <Card>
          <CardHeader>
            <CardTitle>Tracking setup verified</CardTitle>
            <CardDescription>
              {installationStatus?.verified
                ? "Real visitor data is coming in. Open the full analytics dashboard to see it."
                : "Your website is connected and ready to collect visitor data — it'll appear here as soon as your first visitor arrives."}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button asChild>
              <Link to={fullAnalyticsPath}>Open Full Site Analytics</Link>
            </Button>
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}
