import { Layout } from "../../components/Layout";

/**
 * Dev-only harness for the Playwright sidebar tests (see
 * e2e/sidebar.spec.ts). Mounts the real <Layout>/<SidebarContent> exactly as
 * every tenant page does, but outside `/tenants/:tenantId` so it renders
 * with no backend and no signed-in session — this sandbox can run the Vite
 * dashboard but not the Express API (see AGENTS.md). With no tenantId,
 * `buildNavGroups` falls back to its workspace-less groups and the sidebar's
 * tenant/project switcher and footer user block simply don't render (both
 * are conditional on `tenantId`/`user` already, so this isn't new sidebar
 * code — see AppSidebar.tsx's `{tenantId ? ... : null}` and `{user ? ... : null}`).
 * Not linked from anywhere in the app chrome; same pattern as
 * `/dev/components` (not wrapped in RequireAuth).
 */
export default function SidebarHarnessPage() {
  return (
    <Layout crumbs={[{ label: "Sidebar harness" }]}>
      <div style={{ display: "flex", flexDirection: "column", gap: 16, padding: 24 }}>
        {Array.from({ length: 12 }).map((_, i) => (
          <div key={i} style={{ height: 80, background: "var(--color-surface-sunken, #f3f4f6)", borderRadius: 8 }}>
            Content block {i + 1}
          </div>
        ))}
      </div>
    </Layout>
  );
}
