import { useCallback, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { Link, useParams } from "react-router-dom";
import { Circle, CircleCheck, TriangleAlert } from "lucide-react";
import { Layout } from "../components/Layout";
import { api, ApiError } from "../api/client";
import type { OnboardingCompleteness, Project, Tenant } from "../api/types";
import { brandCssVars } from "../lib/theme";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui/Card";
import { ErrorState } from "../ui/ErrorState";
import { Field, Label } from "../ui/Field";
import { Input, Textarea } from "../ui/Input";
import { ProgressBar } from "../ui/ProgressBar";
import { Skeleton, SkeletonText } from "../ui/Skeleton";
import { cn } from "../ui/cn";

// Client-side previews of the same rules the API enforces (apps/api/src/
// routes/tenants.ts's hexColorSchema/subdomainSchema + packages/db/
// migrations/210_add_branding_to_tenants.sql's CHECK constraint) — these let
// the form show a validation message before the round-trip, without
// duplicating the real source of truth. The server is still the final
// authority: a save that somehow slips past these still surfaces the real
// API error via saveError below.
const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;
const SUBDOMAIN_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const DEFAULT_SWATCH = "#0b3c5d";

// Same per-workspace "last visited project" key TenantPage.tsx and
// Layout.tsx already use — reused here (not reinvented) to resolve which
// project's real Website Widget settings page to send an owner/admin to
// from the onboarding checklist's "Lead-capture widget enabled" step.
const lastProjectKey = (tenantId: string) => `devlauch.lastProject.${tenantId}`;

function isValidHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

function orgInitials(name: string | null | undefined): string {
  const trimmed = (name ?? "").trim();
  if (!trimmed) return "?";
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
}

/** Real logo image when it loads, otherwise an initials chip — never a broken-image icon. */
function OrgAvatar({
  logoUrl,
  name,
  size = 40,
  className,
}: {
  logoUrl?: string | null;
  name?: string | null;
  size?: number;
  className?: string;
}) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [logoUrl]);
  const dimension = { width: size, height: size };
  if (logoUrl && !broken) {
    return (
      <img
        src={logoUrl}
        alt={name ? `${name} logo` : "Organization logo"}
        onError={() => setBroken(true)}
        style={dimension}
        className={cn("shrink-0 rounded-control border border-border bg-surface object-contain p-1", className)}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      style={dimension}
      className={cn(
        "flex shrink-0 items-center justify-center rounded-control bg-primary font-heading text-body-sm font-semibold text-primary-foreground",
        className,
      )}
    >
      {orgInitials(name)}
    </span>
  );
}

/** One compact onboarding row. Only incomplete steps with a real destination (`to`) are clickable. */
function ChecklistItemRow({ label, done, to, actionLabel }: { label: string; done: boolean; to?: string; actionLabel?: string }) {
  const icon = done ? (
    <CircleCheck className="size-4 shrink-0 text-success-fg" aria-hidden="true" />
  ) : (
    <Circle className="size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
  );
  const inner = (
    <span className="flex items-center justify-between gap-3 px-3 py-2.5">
      <span className="flex min-w-0 items-center gap-2.5">
        {icon}
        <span className="truncate text-body-sm font-medium text-foreground">{label}</span>
      </span>
      {done ? (
        <Badge tone="success">Done</Badge>
      ) : to ? (
        <span className="shrink-0 text-caption font-medium text-primary-text">{actionLabel ?? "Set up"} &rarr;</span>
      ) : (
        <Badge tone="neutral">Not yet</Badge>
      )}
    </span>
  );
  const rowClass = cn(
    "block rounded-control border",
    done ? "border-transparent bg-success-bg/40" : to ? "focus-ring border-border-strong bg-surface hover:bg-surface-sunken" : "border-transparent bg-surface-sunken",
  );
  if (!done && to) {
    return (
      <Link to={to} className={rowClass}>
        {inner}
      </Link>
    );
  }
  return <div className={rowClass}>{inner}</div>;
}

/**
 * Client onboarding (industry/goals) + white-label branding settings for a
 * tenant. Owner/admin only (enforced server-side by
 * apps/api/src/routes/tenants.ts's PATCH /:tenantId; this page mirrors that
 * via the real `role` the GET /:tenantId response returns, as a courtesy —
 * the server enforces the real gate regardless).
 *
 * IMPORTANT — the "requested subdomain" field here is exactly that: a
 * stored reference string a tenant can ask for. Nothing in this app
 * provisions DNS, TLS, or any actual custom-domain routing for it — that
 * requires real infrastructure this environment doesn't have. The copy
 * below says so plainly instead of implying a working custom-domain flow.
 *
 * The branding-studio live preview (section 4) is rendered from the
 * UNSAVED draft fields using the exact same brandCssVars()/CSS-variable
 * mechanism Layout.tsx uses for the real app theme (lib/theme.ts) — but
 * scoped as an inline style on the preview's own wrapper only, so it never
 * touches <html> (applyBrandToDocument is never called from here). The
 * real app theme only ever changes after a successful save, through
 * Layout's own existing tenant fetch — no second branding system.
 */
export function BrandingPage() {
  const { tenantId } = useParams<{ tenantId: string }>();

  const [tenant, setTenant] = useState<Tenant | null>(null);
  const [role, setRole] = useState<string | null>(null);
  const [completeness, setCompleteness] = useState<OnboardingCompleteness | null>(null);
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [name, setName] = useState("");
  const [industry, setIndustry] = useState("");
  const [goals, setGoals] = useState("");
  const [logoUrl, setLogoUrl] = useState("");
  const [primaryColor, setPrimaryColor] = useState("");
  const [subdomain, setSubdomain] = useState("");
  const [logoBroken, setLogoBroken] = useState(false);

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);

  const applyTenant = useCallback((t: Tenant) => {
    setTenant(t);
    setName(t.name ?? "");
    setIndustry(t.industry ?? "");
    setGoals(t.goals ?? "");
    setLogoUrl(t.logo_url ?? "");
    setPrimaryColor(t.primary_color ?? "");
    setSubdomain(t.subdomain ?? "");
    setLogoBroken(false);
  }, []);

  const load = useCallback(async () => {
    if (!tenantId) return;
    try {
      const [tenantRes, completenessRes, projectsRes] = await Promise.all([
        api.get<{ tenant: Tenant; role?: string }>(`/tenants/${tenantId}`),
        api.get<OnboardingCompleteness>(`/tenants/${tenantId}/onboarding-completeness`),
        api.get<{ projects: Project[] }>(`/tenants/${tenantId}/projects`),
      ]);
      applyTenant(tenantRes.tenant);
      setRole(tenantRes.role ?? tenantRes.tenant.role ?? null);
      setCompleteness(completenessRes);
      setProjects(projectsRes.projects);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load branding settings for this organization.");
    }
  }, [tenantId, applyTenant]);

  useEffect(() => {
    load();
  }, [load]);

  // Who can actually save: mirrors requireOwnerOrAdmin() in
  // apps/api/src/routes/tenants.ts (owner, admin, or a platform admin with
  // no real membership row, whose role comes back as "platform_admin").
  const canManage = role === "owner" || role === "admin" || role === "platform_admin";

  const nameError = !name.trim()
    ? "Workspace name is required."
    : name.trim().length > 100
      ? "Keep it to 100 characters or fewer."
      : null;
  const primaryColorError =
    primaryColor.trim() && !HEX_COLOR_PATTERN.test(primaryColor.trim()) ? "Enter a 6-digit hex color like #10b981." : null;
  const logoUrlError =
    logoUrl.trim() && !isValidHttpUrl(logoUrl.trim()) ? "Enter a full URL, like https://cdn.example.com/logo.png." : null;
  const subdomainError =
    subdomain.trim() && !SUBDOMAIN_PATTERN.test(subdomain.trim()) ? "Lowercase letters, numbers and single hyphens only." : null;

  const isDirty = useMemo(() => {
    if (!tenant) return false;
    const norm = (v: string) => (v.trim() ? v.trim() : null);
    return (
      name.trim() !== (tenant.name ?? "").trim() ||
      norm(industry) !== (tenant.industry ?? null) ||
      norm(goals) !== (tenant.goals ?? null) ||
      norm(logoUrl) !== (tenant.logo_url ?? null) ||
      norm(primaryColor) !== (tenant.primary_color ?? null) ||
      norm(subdomain) !== (tenant.subdomain ?? null)
    );
  }, [tenant, name, industry, goals, logoUrl, primaryColor, subdomain]);

  const canSave =
    canManage && isDirty && !nameError && !primaryColorError && !logoUrlError && !subdomainError && !saving;

  async function handleSave() {
    if (!tenantId || !canSave) return;
    setSaveError(null);
    setSavedAt(null);
    setSaving(true);
    try {
      const res = await api.patch<{ tenant: Tenant }>(`/tenants/${tenantId}`, {
        name: name.trim(),
        industry: industry.trim() ? industry.trim() : null,
        goals: goals.trim() ? goals.trim() : null,
        logoUrl: logoUrl.trim() ? logoUrl.trim() : null,
        primaryColor: primaryColor.trim() ? primaryColor.trim() : null,
        subdomain: subdomain.trim() ? subdomain.trim() : null,
      });
      applyTenant(res.tenant);
      setSavedAt(Date.now());
      // Re-fetch completeness: branding fields just changed, and this is
      // real row-existence data, never a fabricated percentage.
      const completenessRes = await api.get<OnboardingCompleteness>(`/tenants/${tenantId}/onboarding-completeness`);
      setCompleteness(completenessRes);
    } catch (err) {
      // Deliberately does NOT reset industry/goals/logoUrl/primaryColor/
      // subdomain — a failed save must never lose what the user typed.
      setSaveError(err instanceof ApiError ? err.message : "Could not save branding settings.");
    } finally {
      setSaving(false);
    }
  }

  const resolvedProjectId = useMemo(() => {
    if (!tenantId || !projects || projects.length === 0) return null;
    let stored: string | null = null;
    try {
      stored = localStorage.getItem(lastProjectKey(tenantId));
    } catch {
      stored = null;
    }
    return projects.find((p) => p.id === stored)?.id ?? projects[0]!.id;
  }, [tenantId, projects]);

  // Where each actionable (not-yet-done) checklist step really sends an
  // owner/admin — only when a real destination exists. "Organization
  // created" is always true so it never needs one; "Lead-capture widget
  // enabled" only gets one once this tenant actually has a project to
  // enable it on.
  const checklistDestination: Record<string, { to: string; actionLabel: string } | undefined> = {
    brandingSet: { to: "#branding-studio", actionLabel: "Set up" },
    firstProjectCreated: { to: `/tenants/${tenantId}`, actionLabel: "Create project" },
    widgetEnabled: resolvedProjectId
      ? { to: `/tenants/${tenantId}/projects/${resolvedProjectId}/widget-settings`, actionLabel: "Enable widget" }
      : undefined,
  };

  // Preview-only CSS variables computed from the UNSAVED draft color, using
  // the exact same brandCssVars() lib/theme.ts exports — scoped to the
  // preview box below via inline style, never applied to <html>.
  const previewVars = useMemo(
    () => brandCssVars(primaryColorError ? null : primaryColor.trim() || null),
    [primaryColor, primaryColorError],
  );
  const colorPickerValue = !primaryColor.trim() || primaryColorError ? DEFAULT_SWATCH : primaryColor.trim();

  const crumbs = [
    { label: "Organizations", to: "/" },
    { label: tenant?.name ?? "Organization", to: `/tenants/${tenantId}` },
    { label: "Branding & Profile" },
  ];

  if (loadError && !tenant) {
    return (
      <Layout crumbs={crumbs}>
        <ErrorState message={loadError} onRetry={load} />
      </Layout>
    );
  }

  return (
    <Layout crumbs={crumbs} tenantName={tenant?.name}>
      <div data-ui className="flex flex-col gap-6 font-sans">
        {/* 1. Page header */}
        <header className="flex flex-col gap-4 rounded-card border border-border bg-surface p-5 shadow-card sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-center gap-3">
            {tenant ? <OrgAvatar logoUrl={tenant.logo_url} name={tenant.name} size={44} /> : <Skeleton className="size-11 rounded-control" />}
            <div className="min-w-0">
              <h1 className="m-0 font-heading text-title font-semibold text-foreground">Branding & Profile</h1>
              <p className="mt-1 mb-0 max-w-xl text-body-sm text-muted-foreground">
                Customize your organization's identity and make your Growth workspace feel like your own.
              </p>
            </div>
          </div>
          {tenant ? (
            <div className="shrink-0 sm:text-right">
              <p className="m-0 text-body-sm font-medium text-foreground">{tenant.name}</p>
              <p className="m-0 text-caption text-muted-foreground">/{tenant.slug}</p>
            </div>
          ) : (
            <Skeleton className="h-9 w-32" />
          )}
        </header>

        {loadError ? <ErrorState compact message={loadError} onRetry={load} /> : null}
        {tenant && !canManage ? (
          <p className="m-0 text-caption text-muted-foreground">
            You're viewing this in read-only mode — only organization owners and administrators can make changes here.
          </p>
        ) : null}

        {/* 2. Onboarding progress */}
        <Card>
          <CardHeader>
            <CardTitle>Organization Setup</CardTitle>
            <CardDescription>Your organization's onboarding progress, calculated from its actual configuration.</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            {completeness ? (
              <>
                <ProgressBar
                  label="Setup progress"
                  value={completeness.completedCount}
                  max={completeness.totalCount}
                  valueLabel={`${completeness.completedCount} of ${completeness.totalCount} steps complete`}
                  tone={completeness.completedCount === completeness.totalCount ? "success" : "brand"}
                />
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {completeness.checklist.map((item) => (
                    <ChecklistItemRow
                      key={item.key}
                      label={item.label}
                      done={item.done}
                      to={checklistDestination[item.key]?.to}
                      actionLabel={checklistDestination[item.key]?.actionLabel}
                    />
                  ))}
                </div>
              </>
            ) : (
              <SkeletonText lines={4} />
            )}
          </CardContent>
        </Card>

        {/* 3. Workspace identity */}
        <Card id="workspace-identity">
          <CardHeader>
            <CardTitle>Workspace Identity</CardTitle>
            <CardDescription>The name shown across your sidebar, header, and everywhere else in this workspace.</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            {canManage ? (
              <Field label="Workspace name" help="Shown in the sidebar, header and breadcrumbs for everyone in this workspace." error={nameError} className="max-w-md" required>
                <Input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={tenant?.name ?? "Your workspace name"}
                  maxLength={100}
                  aria-invalid={nameError ? true : undefined}
                />
              </Field>
            ) : (
              <div className="flex flex-col gap-1.5">
                <Label>Workspace name</Label>
                <p className="m-0 text-body font-medium text-foreground">{tenant?.name ?? "—"}</p>
                <p className="m-0 text-caption text-muted-foreground">
                  Only organization owners and administrators can rename this workspace.
                </p>
              </div>
            )}
          </CardContent>
        </Card>

        {/* 4. Organization profile */}
        <Card id="organization-profile">
          <CardHeader>
            <CardTitle>Organization Profile</CardTitle>
            <CardDescription>Industry and goals used to tailor guidance across your workspace.</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <Field label="Industry" help="e.g. B2B SaaS, Healthcare, Fintech" className="max-w-md">
              <Input
                value={industry}
                onChange={(e) => setIndustry(e.target.value)}
                placeholder="e.g. B2B SaaS"
                maxLength={200}
                disabled={!canManage}
              />
            </Field>
            <Field label="Business goals" help="What is this workspace trying to achieve?">
              <Textarea
                value={goals}
                onChange={(e) => setGoals(e.target.value)}
                placeholder="e.g. Grow qualified pipeline 20% this quarter"
                maxLength={5000}
                rows={3}
                disabled={!canManage}
              />
            </Field>
            <p className="m-0 text-caption text-muted-foreground">Editable by organization owners and administrators.</p>
          </CardContent>
        </Card>

        {/* 5. White-label branding studio */}
        <Card id="branding-studio">
          <CardHeader>
            <CardTitle>White-Label Branding</CardTitle>
            <CardDescription>Make the workspace look and feel like your own brand — preview below updates instantly, nothing here goes live until you save.</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
              {/* Left: logo + color config */}
              <div className="flex flex-col gap-6">
                <div className="flex flex-col gap-2">
                  <Field
                    label="Logo URL"
                    help="Your logo appears in place of the default DevLauch wordmark in the workspace sidebar."
                    error={logoUrlError}
                  >
                    <Input
                      value={logoUrl}
                      onChange={(e) => setLogoUrl(e.target.value)}
                      placeholder="https://cdn.example.com/your-logo.png"
                      maxLength={2000}
                      disabled={!canManage}
                    />
                  </Field>
                  <div className="flex items-center gap-3 rounded-control border border-dashed border-border-strong bg-surface-sunken p-3">
                    {logoUrl.trim() && !logoUrlError ? (
                      logoBroken ? (
                        <p role="alert" className="m-0 text-caption text-danger-fg">
                          This URL did not load as an image.
                        </p>
                      ) : (
                        <img
                          src={logoUrl.trim()}
                          alt="Logo preview"
                          onError={() => setLogoBroken(true)}
                          onLoad={() => setLogoBroken(false)}
                          className="h-10 max-w-[180px] object-contain"
                        />
                      )
                    ) : (
                      <>
                        <OrgAvatar logoUrl={null} name={tenant?.name} size={36} />
                        <span className="text-body-sm text-muted-foreground">No organization logo configured.</span>
                      </>
                    )}
                  </div>
                </div>

                <div className="flex flex-col gap-1.5">
                  <Label>Primary brand color</Label>
                  <div className="flex items-center gap-2">
                    <input
                      type="color"
                      aria-label="Pick primary color"
                      value={colorPickerValue}
                      onChange={(e) => setPrimaryColor(e.target.value)}
                      disabled={!canManage}
                      className="size-9 shrink-0 cursor-pointer rounded-control border border-border-strong bg-surface p-1 disabled:cursor-not-allowed disabled:opacity-60"
                    />
                    <Input
                      value={primaryColor}
                      onChange={(e) => setPrimaryColor(e.target.value)}
                      placeholder="#10b981"
                      maxLength={7}
                      aria-label="Primary color hex value"
                      aria-invalid={primaryColorError ? true : undefined}
                      disabled={!canManage}
                      className="min-w-0 flex-1"
                    />
                    {canManage && primaryColor.trim() ? (
                      <Button type="button" variant="ghost" size="sm" onClick={() => setPrimaryColor("")}>
                        Reset to default
                      </Button>
                    ) : null}
                  </div>
                  <p className="m-0 text-caption text-muted-foreground">A 6-digit hex color, applied across the dashboard once saved.</p>
                  {primaryColorError ? (
                    <p role="alert" className="m-0 text-caption font-medium text-danger-fg">
                      {primaryColorError}
                    </p>
                  ) : null}
                </div>
              </div>

              {/* Right: live preview */}
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <span className="text-caption font-medium text-muted-foreground">Live preview</span>
                  <Badge tone={isDirty ? "warning" : "success"}>{isDirty ? "Unsaved changes" : "Matches saved branding"}</Badge>
                </div>
                <div style={(previewVars ?? undefined) as CSSProperties | undefined} className="overflow-hidden rounded-control border border-border shadow-xs">
                  <div className="flex">
                    <div className="flex w-32 shrink-0 flex-col gap-3 bg-sidebar p-3">
                      <div className="flex items-center gap-2">
                        {logoUrl.trim() && !logoUrlError && !logoBroken ? (
                          <img src={logoUrl.trim()} alt="" aria-hidden="true" className="h-6 max-w-[88px] object-contain" />
                        ) : (
                          <span className="grid size-6 shrink-0 place-items-center rounded-[6px] bg-primary text-[10px] font-heading font-semibold text-primary-foreground">
                            {orgInitials(tenant?.name)}
                          </span>
                        )}
                        <span className="truncate text-caption font-medium text-sidebar-text">{tenant?.name ?? "Your workspace"}</span>
                      </div>
                      <div className="flex flex-col gap-1">
                        <span className="rounded-control bg-sidebar-active px-2 py-1 text-caption font-medium text-sidebar-text">Growth Overview</span>
                        <span className="rounded-control px-2 py-1 text-caption text-sidebar-muted">Campaigns</span>
                        <span className="rounded-control px-2 py-1 text-caption text-sidebar-muted">Settings</span>
                      </div>
                    </div>
                    <div className="flex flex-1 flex-col items-start gap-2 bg-surface p-3">
                      <span className="rounded-control bg-primary px-3 py-1.5 text-caption font-medium text-primary-foreground">Primary action</span>
                      <span className="rounded-full bg-primary-soft px-2 py-0.5 text-caption font-medium text-primary-text">Active</span>
                      <div className="mt-1 w-full rounded-card border border-border bg-surface p-2">
                        <p className="m-0 text-caption font-medium text-foreground">Sample dashboard card</p>
                        <p className="m-0 text-caption text-muted-foreground">Preview only &mdash; not yet saved</p>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </CardContent>
        </Card>

        {/* 6. Custom subdomain */}
        <Card id="custom-domain">
          <CardHeader>
            <CardTitle>Custom Workspace Domain</CardTitle>
            <CardDescription>Request a branded subdomain for your organization.</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <Field label="Requested subdomain" help="Lowercase letters, numbers and single hyphens." error={subdomainError} className="max-w-sm">
              <Input
                value={subdomain}
                onChange={(e) => setSubdomain(e.target.value.toLowerCase())}
                placeholder="acme"
                maxLength={63}
                disabled={!canManage}
              />
            </Field>
            <div className="flex items-start gap-2.5 rounded-control border border-warning/30 bg-warning-bg px-3 py-2.5">
              <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning-fg" aria-hidden="true" />
              <div className="flex flex-col gap-1">
                <Badge tone="warning" className="w-fit">
                  Requested — Not Provisioned
                </Badge>
                <p className="m-0 text-caption text-muted-foreground">
                  This is a requested reference only. No DNS record or TLS certificate has been provisioned. Contact support to
                  activate a custom subdomain.
                </p>
              </div>
            </div>
          </CardContent>
        </Card>

        {/* 7. Save */}
        {canManage ? (
          <div className="flex flex-col gap-3 rounded-card border border-border bg-surface px-5 py-4 shadow-card sm:flex-row sm:items-center sm:justify-between">
            <SaveStatus saveError={saveError} savedAt={savedAt} isDirty={isDirty} />
            <Button onClick={handleSave} disabled={!canSave} loading={saving} className="w-full sm:w-auto">
              Save Branding
            </Button>
          </div>
        ) : null}
      </div>
    </Layout>
  );
}

function SaveStatus({ saveError, savedAt, isDirty }: { saveError: string | null; savedAt: number | null; isDirty: boolean }): ReactNode {
  if (saveError) {
    return (
      <p role="alert" className="m-0 text-body-sm font-medium text-danger-fg">
        {saveError}
      </p>
    );
  }
  if (savedAt && !isDirty) {
    return <p className="m-0 text-body-sm font-medium text-success-fg">Branding saved.</p>;
  }
  return <p className="m-0 text-body-sm text-muted-foreground">{isDirty ? "You have unsaved changes." : "No changes to save."}</p>;
}
