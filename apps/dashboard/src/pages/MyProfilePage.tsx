import type { ReactNode } from "react";
import { useParams } from "react-router-dom";
import { Bell, Clock, Globe, KeyRound, Mail, MonitorCog, ShieldCheck, User as UserIcon } from "lucide-react";
import { Layout } from "../components/Layout";
import { useAuth } from "../auth/AuthContext";
import { initialsFor } from "../components/shell/AppSidebar";
import { Badge } from "../ui/Badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui/Card";

/**
 * The signed-in user's own profile. Deliberately read-only: there is no
 * PATCH/PUT endpoint anywhere for a user's own name/email (only GET
 * /auth/me — see apps/api/src/routes/auth.ts), no avatar-upload endpoint,
 * and no stored theme/language/timezone/password/session-management data
 * anywhere in this schema. Rather than build editable-looking controls that
 * silently do nothing, every section below either shows the one real field
 * it has, or marks the capability "Coming soon" / "Not available yet" —
 * never a fake Save button or a control that forgets its value on refresh.
 */
export function MyProfilePage() {
  const { tenantId } = useParams<{ tenantId: string }>();
  const { user, memberships } = useAuth();

  if (!user) return null;

  const role = memberships.find((m) => m.tenantId === tenantId)?.role;

  return (
    <Layout
      crumbs={[
        { label: "Organizations", to: "/" },
        ...(tenantId ? [{ label: "Workspace", to: `/tenants/${tenantId}` }] : []),
        { label: "My Profile" },
      ]}
    >
      <div data-ui className="flex flex-col gap-6 font-sans">
        <header className="flex flex-col gap-1">
          <h1 className="m-0 font-heading text-title font-semibold text-foreground">My Profile</h1>
          <p className="m-0 text-body-sm text-muted-foreground">
            Manage your personal information, account preferences and security.
          </p>
        </header>

        {/* Profile summary */}
        <Card>
          <CardContent className="flex flex-col items-start gap-4 pt-6 sm:flex-row sm:items-center">
            <span
              aria-hidden="true"
              className="grid size-14 shrink-0 place-items-center rounded-full bg-sidebar text-title-sm font-semibold text-sidebar-text"
            >
              {initialsFor(user.fullName, user.email)}
            </span>
            <div className="min-w-0 flex-1">
              <p className="m-0 truncate text-body font-semibold text-foreground">{user.fullName ?? "No name on file"}</p>
              <p className="m-0 truncate text-body-sm text-muted-foreground">{user.email}</p>
            </div>
            <div className="flex shrink-0 flex-wrap gap-2">
              {user.status ? <Badge tone={user.status === "active" ? "success" : "neutral"}>{user.status}</Badge> : null}
              {role ? <Badge tone="brand">{role}</Badge> : null}
            </div>
          </CardContent>
        </Card>

        {/* Personal information */}
        <Card>
          <CardHeader>
            <CardTitle>Personal Information</CardTitle>
            <CardDescription>Your account details and identity.</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-1">
            <InfoRow icon={UserIcon} label="Full name" value={user.fullName ?? "No name on file"} />
            <InfoRow icon={Mail} label="Email address" value={user.email} />
            <p className="m-0 mt-2 text-caption text-muted-foreground">
              Read-only for now — account details can't yet be edited from DevLauch.
            </p>
          </CardContent>
        </Card>

        {/* Preferences */}
        <Card>
          <CardHeader>
            <CardTitle>Preferences</CardTitle>
            <CardDescription>Personalize how DevLauch looks and notifies you.</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-1">
            <PreferenceRow icon={MonitorCog} label="Appearance" description="Choose a light or dark look for your workspace." />
            <PreferenceRow icon={Globe} label="Language" description="Set the language DevLauch is displayed in." />
            <PreferenceRow icon={Clock} label="Timezone" description="Show dates and times in your local timezone." />
            <PreferenceRow icon={Bell} label="Notifications" description="Choose which updates DevLauch emails you about." />
          </CardContent>
        </Card>

        {/* Security */}
        <Card>
          <CardHeader>
            <CardTitle>Security</CardTitle>
            <CardDescription>Manage how you sign in and keep your account secure.</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-1">
            <PreferenceRow
              icon={KeyRound}
              label="Password"
              description="Change the password you use to sign in."
              badgeLabel="Not available yet"
            />
            <PreferenceRow
              icon={ShieldCheck}
              label="Active sessions"
              description="Review and sign out devices signed into your account."
              badgeLabel="Not available yet"
            />
          </CardContent>
        </Card>
      </div>
    </Layout>
  );
}

function InfoRow({ icon: Icon, label, value }: { icon: typeof UserIcon; label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-4 border-b border-border py-3 last:border-0">
      <span className="flex min-w-0 items-center gap-2.5 text-body-sm text-muted-foreground">
        <Icon aria-hidden="true" className="size-4 shrink-0" />
        {label}
      </span>
      <span className="truncate text-body-sm font-medium text-foreground">{value}</span>
    </div>
  );
}

function PreferenceRow({
  icon: Icon,
  label,
  description,
  badgeLabel = "Coming soon",
}: {
  icon: typeof UserIcon;
  label: string;
  description: ReactNode;
  badgeLabel?: string;
}) {
  return (
    <div className="flex items-center justify-between gap-4 border-b border-border py-3 last:border-0">
      <span className="flex min-w-0 items-start gap-2.5">
        <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0">
          <span className="block text-body-sm font-medium text-foreground">{label}</span>
          <span className="block text-caption text-muted-foreground">{description}</span>
        </span>
      </span>
      <Badge tone="outline" className="shrink-0">
        {badgeLabel}
      </Badge>
    </div>
  );
}
