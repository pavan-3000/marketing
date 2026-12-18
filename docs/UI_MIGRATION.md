# Dashboard UI migration

Tracks the layer-by-layer move of `apps/dashboard` from `styles.css` to the
design system in `apps/dashboard/src/ui` (Tailwind + Radix, shadcn-style).

Rules: UI only — no backend, API, route, field-name or token-storage changes.
Every page uses exactly one template and has loading / empty / error /
populated states. Remove a `styles.css` rule only when no unmigrated page
uses it. At most 5 pages per step.

## Phases

| Phase | Scope | Status |
|---|---|---|
| P1 | Design tokens, Tailwind bridge, brand-color mapping, component library, `/dev/components` | done |
| P2 | App shell: sidebar (5 main items, My Workspace split into 4 areas, one open at a time, Quick access with favorites/recent/frequent, slim rail menus), top bar, breadcrumbs, Ctrl+K search over pages, settings, leads, companies, campaigns, reports, project switcher, mobile drawer | done |
| P3 | Six page templates + pilots: workspace overview, leads list + lead detail, campaigns + approval decision | todo |
| P4 | Leads and Sales group | todo |
| P5 | Outreach group (send / approve dialogs) | todo |
| P6 | Agents group | todo |
| P7 | Analytics group | todo |
| P8 | Integrations and Workspace groups | todo |
| P9 | Login + onboarding polish, accessibility, mobile, 4-state audit | todo |

Templates: **List** (ListPage), **Detail** (DetailPage), **Settings** (SettingsPage),
**Wizard** (WizardPage), **Dashboard** (DashboardPage), **Report** (ReportPage).

## Routes

`T` = `/tenants/:tenantId`, `P` = `T/projects/:projectId`.

| Route | Page component | Sidebar group | Template | Status | Notes |
|---|---|---|---|---|---|
| `/` | RootRoute → HomePage | — (public) | — | done | Home page from the user's reference picture; dashboard picture shows sample numbers with a "Sample data" badge, no "Trusted by". Sign In → /login, Get Started → /signup. Smart redirect when signed in |
| `/login` | LoginPage | — (public) | — | done | Half graphic (photo + sample-data dashboard), half sign-in form; links to /signup. No Google sign-in |
| `/signup` | SignupPage | — (public) | — | done | New: separate create-account page, same half-graphic layout (same register call/fields); links to /login |
| `/onboarding` | — (removed) | — (public) | — | done | Replaced by silent auto-create: RootRoute now calls POST /tenants itself with a default name when memberships is empty, then redirects straight into the new tenant's dashboard. No wizard, no form; business details are filled in later from Branding & Profile |
| `/dev/components` | ComponentsShowcasePage | — (dev) | — | done | P1 reference page, example content only, noindex |
| `T` | TenantPage | Overview | Dashboard | done | Growth Command Center: KPIs, funnel, AI advisor, channels, sales, operations, activity, projects. Read-only GETs only; each report loads/fails on its own; no auto-run of the advisor. Checked at 1440/1024/815/768/390/360 px (filled + no-project states) |
| `P` | ProjectPage | Overview | Dashboard | done | Redesigned as the Project Command Center: compact header, 4 honest KPI cards, 6-step setup checklist (skippable, collapses once resolved), leads list — then in-page tabs (`?tab=`, same pattern as MarketIntelligencePage) for Website & Widget ("Connect your website" guided flow), AI Automation, Integrations (links out to existing pages, no duplication), Project Settings, Activity. No "Verify Installation" ping exists server-side, so installation status is honestly derived from whether a lead with `source: "public_widget"` exists yet. Old `#agents-section`/`#leads-section`/`#settings-section` hash deep links from navConfig.ts now map to the matching tab |
| `P/growth-journey` | GrowthJourneyPage | Growth Journey | Dashboard | done | Welcome + one recommended next step, AI Growth Guide (advisor suggestions, never auto-run), 9-stage timeline (expanded from the original 7 — `visitor_analytics` and `outreach` added, see docs/DECISIONS.md D13/D14), stage detail (tasks, why, done rule, expected result, skip/revisit). Completion only from GET .../journey |
| `P/growth-overview` | GrowthOverviewPage | Growth Overview | Dashboard | done (new) | The former "Growth Command Center", split back out into its own permanent, always-available nav entry separate from Growth Journey (which is setup-only, always revisitable). Shows a small "Growth Journey status" strip (same GET .../journey data) plus `CommandCenterPanel` mounted verbatim — no new API calls |
| `P/acquisition` | WorkspaceOverviewPage (area="acquisition") | My Workspace › Acquisition | Dashboard | done (new) | Lead totals from GET priority-queue `total`; sources, prospecting, ICP `is_primary`, active rubric. Enrich/verify shown as "Lead by lead" (no project-wide count exists) |
| `P/lead-generation` | LeadGenerationWorkflowPage | My Workspace › Acquisition | Wizard | done (new) | Guided 3-step Lead Generation & Prospect Discovery workflow (discover → configure scoring → review ranked leads) that the Growth Journey's `lead_generation` stage now links to instead of a bare ScoringPage link; deep-links into Discovery/Scoring/Priority Queue's own existing APIs, invents no new scoring engine or ranking tiers. Backed by a business-aware competitor/prospect relevance rewrite (`apps/api/src/lib/competitorDiscoveryProvider.ts` + `competitorRelevanceScoring.ts`, deterministic weighted scoring, no LLM) |
| `P/marketing` | WorkspaceOverviewPage (area="marketing") | My Workspace › Marketing | Dashboard | done (new) | Competitors, content calendars, SEO audits, landing pages (published), social calendar, conversion audits — all existing GETs |
| `P/engagement` | WorkspaceOverviewPage (area="engagement") | My Workspace › Engagement | Dashboard | done (new) | Campaign status counts, Listmonk/Chatwoot/Postiz status from GET integrations, sending domains SPF+DKIM, widget on/off. Never calls chatbot config (its GET creates a row) or Postiz/Chatwoot live checks |
| `P/sales-crm` | WorkspaceOverviewPage (area="sales") | My Workspace › Sales & CRM | Dashboard | done (new) | crm-dashboard, revenue-intelligence totals, deals (stalled), companies (shows 200+ at the list cap) |
| `T/executions/:executionId` | ExecutionPage | Agents | Detail | todo | Mock research → "Sample data" badge |
| `P/companies` | CompaniesPage | Leads and Sales | List | header done (P5) | Companies + contacts |
| `P/leads/:leadId` | LeadDetailPage | Leads and Sales | Detail | todo | P3 pilot. Null score → "Not scored" + "Run scoring" |
| `P/discovery` | DiscoveryPage | Leads and Sales | Dashboard | done | OpenStreetMap source can be unreliable — show honestly · Phase 5: shared PageHeader + "How this works" help + Workspace › Area › Page crumbs. "Prospect Discovery" redesign: KPI StatGrid + compact pipeline visualization (real `discovery-automation/overview` counts only, no fabricated conversion rate), collapsible weekly-automation card, Discovery Sources as cards (adds real `health_status`/`last_health_checked_at` to the `DiscoverySource` type — already returned by the API's `SELECT *`, just not declared), header "Run Discovery" now calls the real `POST discovery-automation/trigger` pipeline (previously unused by this page), organizations table adds Website identity/Discovery Source/Provider columns and an expandable per-row detail panel (website_status/source classification, full ICP score breakdown, contacts), honest first-run onboarding panel with real provider-readiness badges. New colocated presentational components under `pages/discovery/`. |
| `P/priority-queue` | PriorityQueuePage | Leads and Sales | List | header done | Null scores shown as "Not scored" · Phase 5: shared PageHeader + "How this works" help + Workspace › Area › Page crumbs; body unchanged |
| `P/scoring` | ScoringPage | Leads and Sales | Settings | header done | Rubrics; recompute works · Phase 5: shared PageHeader + "How this works" help + Workspace › Area › Page crumbs; body unchanged |
| `P/sales-pipeline` | SalesPipelinePage | Leads and Sales | List | header done | Deals, meetings · Phase 5: shared PageHeader + "How this works" help + Workspace › Area › Page crumbs; body unchanged |
| `P/crm-dashboard` | CrmDashboardPage | Leads and Sales | Dashboard | header done (P5) | |
| `P/lead-intelligence` | LeadIntelligencePage | Leads and Sales | Report | header done (P5) | |
| `P/campaigns` | CampaignsPage | Outreach | List | done (new) | Full redesign: AI Campaign Generator (business-intelligence readiness panel, generate/regenerate/reject proposal review cards, strategy detail dialog) + improved manual creation form, built on `src/ui` (Card/Tabs/Dialog/Select) |
| `P/campaigns/:campaignId` | CampaignDetailPage | Outreach | Detail | todo | P3 pilot, still legacy body; now also shows AI strategy detail + regenerate/reject when applicable. Submit / approve via ConfirmDialog (high risk) still outstanding |
| `P/prospecting-campaigns` | ProspectingCampaignsPage | Outreach | List | header done (P5) | "Start run" = high-risk confirm |
| (new sidebar entry) Approvals | — | Outreach | List | todo | Sidebar entry only; points at an existing page/API — no new route |
| `P/sending-setup` | SendingSetupPage | Outreach | Settings | header done (P5) | Show "Sending is off / not configured" |
| `P/workflows` | WorkflowPage | Outreach | List | todo | |
| `P/workflow-automation` | WorkflowAutomationPage | Outreach | List | todo | "Run" = high-risk confirm |
| `P/landing-pages` | LandingPageBuilderPage | Outreach + Content and SEO | List | header done (P5) | Publish = high-risk confirm |
| `P/seo` | SeoAuditPage | Content and SEO | Report | header done (P5) | |
| `P/content-strategy` | ContentStrategyPage | Content and SEO | List | header done (P5) | |
| `P/social-content-calendar` | SocialContentCalendarPage | Content and SEO | List | header done (P5) | Approve-and-publish = high-risk confirm |
| `P/competitor-intelligence` | CompetitorIntelligencePage | Content and SEO | Report | header done (P5) | |
| `P/competitor-monitoring` | CompetitorMonitoringPage | Content and SEO | List | header done (P5) | |
| `P/agents` | AiAgentCenterPage | Agents | List | todo | Templates, instances, runs, executions |
| `P/growth-advisor` | GrowthAdvisorPage | Agents | List | todo | |
| `P/marketing-intelligence` | MarketingIntelligencePage | Agents | Report | todo | |
| `P/growth-analyzer` | GrowthAnalyzerPage | Agents | Report | header done (P5) | Superseded by `P/market-intelligence` (redirects into its Website Analysis tab) |
| `P/market-intelligence` | MarketIntelligencePage | Marketing | Dashboard | done | Absorbs GrowthAnalyzerPage, CompetitorIntelligencePage and GrowthIntelligenceReportPage into one page's tabs (unchanged: Overview/Website Analysis/Competitors/Keyword Opportunities/Comparison/Growth Intelligence Report). Overview redesigned as a compact KPI dashboard (6 real StatCards) + a responsive 2-col grid of `src/ui/Collapsible` cards (Business Understanding, ICP Recommendations, Competitor Intelligence, Keyword Opportunities, Conversion & SEO, Recommended Growth Actions) instead of long vertical sections — no new API calls, every number from an existing GET. Fixed a real bug where a `conversion_opportunity` growth_recommendations row's `detail` (a raw JSON array of SiteAuditIssue objects per apps/api/src/routes/growthAnalyzer.ts) rendered as a literal `[{"url":...}]` string instead of issue cards; `broken_link` issues now honestly distinguish a confirmed broken link (real HTTP status) from an inconclusive network/timeout check that never reached the URL (see `isSiteAuditIssueArray`/`honestIssueTitle` in `pages/market-intelligence/websiteAnalysisLogic.ts`). Added `src/ui/Collapsible` (no Radix collapsible/accordion was installed) |
| `P/chatbot` | ChatbotConfigPage | Agents | Settings | header done (P5) | |
| `P/analytics` | AnalyticsPage | Analytics | Dashboard | done | Analytics Center redesign: MetricCard/MetricGrid KPI strip (visitors/sessions/leads/qualified/meetings/customers/revenue), real sessions+pageviews trend chart, real 5-stage funnel (leads/qualified/contacted/replied/demo -- "won" excluded, hardcoded 0 at the API), top-referrers channel breakdown, revenue performance, up to 3 real Growth Advisor recommendations. Date-range selector (7/30/90d) wired to the 2 endpoints that support it |
| `P/growth-analytics` | GrowthAnalyticsPage | Analytics | Dashboard | done | Restyled onto the Analytics Center component library (MetricCard/AnalyticsPageHeader), same `/growth-analytics` endpoint, added a real 7/30/90d date-range selector (`?sinceDays=`) |
| `P/growth-optimization` | GrowthOptimizationOverviewPage | Analytics | Dashboard | todo | New Stage 9 Growth Journey entry point -- real analytics rollup + links to Growth Analytics/Growth Experiments/Growth Advisor |
| `P/site-analytics` | SiteAnalyticsPage | Analytics | Dashboard | done | Redesigned compact: website + tracking-status header with date range, one KPI row, visitor trend chart, referrers/landing pages, conversion performance, "Advanced" collapsible (device/browser/OS, bot exclusion, tracking settings). Shows the new guided setup flow (`site-analytics/GuidedSiteSetup.tsx`) instead of a zeroed dashboard until a real tracking event is verified (same flow Growth Journey Stage 3 links to) |
| `P/revenue-intelligence` | RevenueIntelligencePage | Analytics | Dashboard | header done (P5) | |
| `P/visitor-attribution` | VisitorRevenueAttributionPage | Analytics | Report | done | Replaced the plain `<table>` with `ui/DataTable` (sortable, searchable, aligned numeric/monetary columns) + MetricCard KPI strip. Same `/visitor-attribution` endpoint (all-time, no date-range control since the endpoint has none) |
| `P/advanced-analytics` | AdvancedAnalyticsPage | Analytics | Report | done | Funnel bars -> shared `FunnelVisualization`; new `CohortRetentionTable` heatmap component; segment stats -> MetricGrid/MetricCard. Same 3 endpoints (funnel/cohort-retention/segment), each keeps its own real fixed period -- no single page-wide date range (the three scopes genuinely differ) |
| `P/growth-experiments` | GrowthExperimentsPage | Analytics | List | done | Real Create Experiment workflow (type/entity/variants/metric/sample-size/duration), Start/Stop actions, draft/active/completed sections. Restyled onto `ui/Card`/`Badge`/`Button`/`EmptyState`/`ErrorState` this round (native `<select>` entity pickers kept as-is); "Apply winner" = confirm |
| `P/conversion-optimization` | ConversionOptimizationPage | Analytics | Report | header done (P5) | |
| `P/feedback-surveys` | FeedbackSurveysPage | Analytics | List | todo | |
| `P/reports` | ReportsPage | Analytics | List | todo | Download/export = confirm |
| `P/internal-growth` | AcquisitionWorkspacePage | Analytics | Dashboard | todo | |
| `P/integrations` | IntegrationsPage | Settings | List | done (new) | Redesigned as a premium integrations marketplace (search/category/status filters, KPI summary, provider cards, `IntegrationConnectionDialog` with real per-provider fields replacing the old raw-JSON form) on `src/ui` (Card/Badge/Dialog/Select/StateView). Renders all 16 providers from GET .../integrations, never hardcoded. Status badges derived only from real `status`/`real` fields — "Connected & Healthy" only when the backend's own health-check actually passed. Postiz's dedicated `/integrations/postiz/connect`+`/disconnect` endpoints (shadow the generic route per app.ts's mount-order comment) are used directly, flat `{baseUrl, apiKey}` body. Builds its own header instead of PageHeader/moduleCrumbs since navConfig.ts places this item under Settings, not a tagged My Workspace section. |
| `P/integrations/chatwoot` | ChatwootIntegrationPage | Integrations | Settings | header done (P5) | Connect = high-risk confirm |
| `P/integrations/listmonk` | ListmonkIntegrationPage | Integrations | Settings | header done (P5) | Sync subscribers = high-risk confirm |
| `P/integrations/postiz` | PostizIntegrationPage | Integrations | Settings | header done (P5) | Publish = high-risk confirm |
| (new sidebar entry) Team | — | Workspace | List | todo | Uses existing `T/memberships` API — route TBD with user |
| `T/billing` | BillingPage | Workspace | Settings | todo | Checkout/cancel = confirm |
| `T/usage` | UsagePage | Workspace | Dashboard | todo | |
| `T/plan-usage` | PlanUsagePage | Workspace | Dashboard | todo | |
| `T/audit-log` | AuditLogPage | Workspace | List | todo | |
| `T/branding` | BrandingPage | Workspace | Settings | todo | Brand color feeds `lib/theme.ts` |
| `P/widget-settings` | WidgetSettingsPage | Workspace | Settings | header done (P5) | pk_ key, allowed origins, enabled flag |
| `P/onboarding` | OnboardingWizardPage | Workspace | Wizard | todo | Project setup templates |

## Open questions

- Approvals and Team are new sidebar entries, but no dedicated route exists. P2 must decide with the user whether they link to existing pages or need a new page (adding a route needs approval).

## P2 notes

- `components/Layout.tsx` keeps its props, so every signed-in page got the new shell without being migrated. Page content inside it is still legacy until each page is migrated.
- Menu lives in `components/shell/navConfig.ts`: originally the 8 groups from the enterprise brief, later collapsed to the current 6 (Growth Overview, Growth Journey, My Workspace, AI Center, Analytics, Settings) once Growth Journey/Growth Overview split out as their own top-level entries and Agents/Outreach/Content-and-SEO/Integrations/Workspace were consolidated into AI Center/My Workspace/Settings. Items from the brief with no page yet are `soon` ("Coming soon" tag, not clickable): ICP Builder, Lead Magnets, Contacts, Meetings & Tasks, Deal Health, Funnel Analytics, Campaign Analytics, Organization, Team & Permissions (Email Outreach and Follow-up Sequences have since shipped real pages, see D13 in docs/DECISIONS.md).
- **Sidebar consolidation (2026-12):** inside AI Center, Workflow Automation + Autonomous Agents (renamed from "Autonomous Pipeline" in the nav label only — id `workflows` and its route `P/workflows` are unchanged) are grouped under a collapsible "Automation" sub-header, and Growth Experiments + Feedback & Surveys under "Optimization & Insights". Both sub-groups are collapsed by default, expand independently (not an accordion), remember their state (`devlauch.navOpenSubgroups` in localStorage), and auto-expand when navigating to one of their pages. Growth Advisor, AI Growth Assistant and Agent Execution History stay as direct AI Center items, outside either sub-group. `NavGroup.subgroups` / `NavItem.subgroup` in `navConfig.ts` is the general mechanism (distinct from My Workspace's `sections`, which is a single-open accordion); `activeSubgroupId()` resolves the sub-group containing the current route. Workflow Builder and Approval Center were removed entirely (not just hidden behind "Soon") — neither has a route or page component, so there's nothing a "Soon" tag was ever linking to; re-add them with a real `to` once they ship.
- Workspace-level pages show the full project menu using the last-opened project (else the first project).
- Top bar: breadcrumbs, Ctrl+K page search (page names only, no API), Ask DevLauch (opens the existing question page), Create menu (opens the page where each thing is created), notifications, help, profile menu.

## P1 notes

- `src/index.css` is the new entry. It layers `styles.css` as `legacy` beneath Tailwind utilities, and Tailwind preflight is off so unmigrated pages look unchanged.
- Brand tokens reuse the variable names `lib/theme.ts` already sets (`--primary`, `--primary-hover`, `--primary-soft`, `--sidebar-active-bg`) plus two new ones (`--primary-foreground`, `--primary-text`) that keep text AA-readable for any brand color.
- `applyBrandToDocument()` exists for P2: the shell must call it so dialogs, drawers and toasts (rendered outside the shell) also get the workspace brand.
