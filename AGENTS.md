# AGENTS.md

- The Lovable preview runs only `apps/dashboard` (root `dev` / `build:dev` scripts call Vite on it); the Express API, worker, Postgres and Redis can't run in the preview, so verify UI states without assuming a live API.
- The dashboard stays on Vite + React 18 + react-router-dom 6; do not migrate it to TanStack Start/Router, because the user requires every existing route and API call to keep working.
- New UI is built from `apps/dashboard/src/ui` (Tailwind v4 + Radix, shadcn-style) and imported via `src/ui/index.ts`; pages migrate one at a time, so legacy `styles.css` stays loaded as a lower CSS layer.
- `src/index.css` is the CSS entry: Tailwind preflight is intentionally off and `styles.css` is imported into a `legacy` layer below utilities, so unmigrated pages render unchanged.
- Brand-overridable design tokens map to the CSS variables `lib/theme.ts` emits from a tenant's primary color; add new brand-derived tokens there (not as derived vars in :root), because derived custom properties resolve where they are declared.
- Custom Tailwind token names (font sizes, radius, shadows) must be registered in `src/ui/cn.ts` tailwind-merge config, otherwise `cn()` drops conflicting classes like text colors.
- Dashboard tests run with Vitest (`bunx vitest run` in apps/dashboard); API tests live in apps/api/test.
- docs/UI_MIGRATION.md is the source of truth for per-route migration status; update it whenever a page is migrated.

- Root `build` writes the dashboard to /dist (Lovable publishes dist/); API/worker builds live in `build:server`.
- The sidebar menu is defined only in `apps/dashboard/src/components/shell/navConfig.ts`; every clickable item must match an App.tsx route (enforced by navConfig.test.ts), and brief items without a page use `soon: true`.
- My Workspace pages are tagged with a `section` (WORKSPACE_SECTION_OF in navConfig.ts); the sidebar opens one group and one section at a time so the menu never becomes a long list.
- Dashboard `tsconfig.json` excludes `*.test.ts(x)`: the Docker build runs `tsc` without @types/node, and Vitest compiles tests itself.
- Workspace overview pages (`WorkspaceOverviewPage` + `pages/workspace/`) only use cheap existing GETs; never call GETs that write or hit external services (chatbot config, Postiz/Chatwoot live checks), and show "Lead by lead"/"Not checked" instead of a number when no project-wide total exists.
- Module pages use `components/page/PageHeader` with copy from `pageGuides.ts` (keyed by navConfig item id) and `moduleCrumbs` for breadcrumbs; header actions must call the page's existing handlers, never new API calls.
- Sidebar nav (`navConfig.ts`) is 6 groups: Growth Overview, Growth Journey, My Workspace, AI Center, Analytics, Settings (collapsed from the original 8-group enterprise brief — see docs/UI_MIGRATION.md's P2 notes and roadmap.md).
- Every `app.current_tenant_id`/`app.current_user_id` RLS policy must wrap `current_setting(...)` in `NULLIF(..., '')` (e.g. `NULLIF(current_setting('app.current_tenant_id', true), '')::uuid`), never compare the raw `current_setting(...)` result directly — these are custom placeholder GUCs that revert to `''` (not `NULL`) after the transaction that first `SET LOCAL`s them commits/rolls back on a pooled connection, so the naive fail-closed assumption from migration 013's own comment is false in practice. See `packages/db/migrations/651_fix_rls_empty_string_guc.sql` (117 policies rewritten) for the fix and full root cause.
- `docker-compose.yml`'s `api` service `environment:` block is an explicit allowlist, not a blanket `.env` passthrough — a new env var read via `apps/api/src/config/env.ts` (provider keys, search keys, feature flags) silently no-ops as "not_configured" until it is also added there. Check this file first when a credential-backed feature behaves as if a real key isn't set even though `.env` has one.
