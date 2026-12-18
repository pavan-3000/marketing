# Growth Workspace Consolidation

Tracks the phased navigation/IA consolidation (reduce sidebar clutter by
grouping related pages into workspaces with horizontal tabs). See the
original audit and route inventory in the sprint conversation for the full
per-page findings; this doc tracks decisions and phase status so later
phases have context without re-reading the whole audit.

## Approach

Each workspace's "tabs" are **real existing routes**, not client-side tab
state merged into one new component. A shared `WorkspaceTabs` strip
(`apps/dashboard/src/components/page/WorkspaceTabs.tsx`) is passed via
`Layout`'s new `secondaryNav` prop from every page in the workspace, so:

- Every existing page keeps its own business logic, data fetching and
  `<Layout>` wrapper completely unchanged — no risky extraction/rewrite.
- Old URLs, bookmarks, browser back/forward, and refresh-restores-tab all
  work for free, since a "tab" is just its page's real route.
- A workspace's "Overview" tab is the existing `WorkspaceOverviewPage`
  area component (already real, already a landing/launchpad page).

Sidebar simplification: a workspace's individual pages are removed from
`WORKSPACE_SECTIONS` (so they stop rendering as a "My Workspace" sub-section)
but **stay** in `navConfig.ts`'s item list with their original `section` tag,
so Ctrl+K search, recents, favorites, and `WorkspaceOverviewPage`'s module
grid keep resolving them unchanged. One new top-level single-item NavGroup
(e.g. "Acquisition") becomes the workspace's one sidebar entry.

## Phase 1 — Acquisition (done)

Tabs: Overview, Strategy & ICP (ICP Workspace), Lead Discovery, Prospecting
Campaigns, Priority Queue, Qualified Leads, Company Intelligence (Lead
Intelligence, renamed — "Contacts" would have misrepresented its actual
content: ICP-fit % + buying signals, not contact records).

Deliberately NOT collapsed into one "Qualification" tab: Priority Queue
(0-100 fit score), Qualified Leads (pass/fail verification gate) and Lead
Intelligence (ICP-fit % + buying signals) are three genuinely different
concepts (confirmed by reading each page's actual logic) — forcing them into
one tab would misrepresent functionality, so each gets its own clearly
labeled tab instead.

Retired: Lead Generation Workflow page — its own code comments already
documented it as reusing Discovery's exact APIs/data with no unique
functionality. Route kept as a redirect to `/discovery` (query params
preserved) so old deep links/bookmarks keep working; nav entry and
`PAGE_GUIDES`/`MODULE_DESCRIPTIONS` entries removed. Fixed a pre-existing
dead link as a drive-by (Lead Intelligence's empty-state CTA pointed at
`/lead-generation-workflow`, which never existed as a route — now points at
`/discovery`).

Not moved in this phase: "Leads" (`#leads-section`, website-widget/chatbot
form submissions — a different data source from everything above; its home
is still an open question, possibly Engagement) and "Social Content
Calendar" (not in any workspace's proposed tab list yet).

## Phases not yet started

Marketing, Engagement, Sales & CRM, AI Center, Analytics & Insights,
Settings. See the sprint's audit for per-page findings and open product
decisions (e.g. CRM Dashboard vs. Sales & CRM Overview's heavy KPI overlap;
tenant-scoped Settings pages reached from a project-scoped sidebar).
