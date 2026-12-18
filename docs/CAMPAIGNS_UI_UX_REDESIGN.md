# Campaigns Module — UI/UX Redesign

**Date:** 2026-12-03
**Phase 1 scope (agreed before implementation):** the Campaigns main/overview page — real KPI cards, a real performance chart, and a polished, searchable/filterable/sortable campaigns table.
**Phase 2 scope (this update):** the campaign creation experience, redesigned as a guided 5-step wizard. The 7-tab campaign detail page remains a separate, not-yet-started phase.

## 1. Investigation summary (what already existed and was reused, not duplicated)

Before writing any code, the existing implementation was read in full:
- `apps/api/src/routes/campaigns.ts` — full CRUD, AI generation (`POST /generate`), submit-for-approval/approve/reject, pause/resume, members. All reused unchanged.
- `apps/api/src/lib/campaignAttribution.ts` + `campaign_attribution` view — real per-campaign reply/conversion/post counts. Reused for context; it has no date dimension and no visitor/revenue columns, which is why a new module was needed (see §3).
- `apps/api/src/routes/landingPages.ts` — `campaignId` linkage on create already existed and worked end to end. Reused unchanged except for one real gap closed (see §3.4).
- `apps/api/src/lib/audienceSegments.ts` — the 7 real, code-defined segments. Reused by reference (`SEGMENT_KEYS`), not re-implemented.
- The existing approval workflow (`approvals` table, `routes/approvals.ts`, `CampaignDecisionDialogs.tsx`) — reused verbatim, zero changes.
- `apps/dashboard/src/ui/DataTable.tsx` (search/filter/sort/pagination already built), `StatCard`/`StatGrid`, and the existing recharts-based chart components (`LeadsTimeSeries.tsx`, `StatusBarChart.tsx`) as the pattern to follow for the new chart.

No campaign table, API, or attribution system was duplicated. The AI-generation panel and manual-creation panel on the existing page were left functionally untouched (they are in-scope for the creation-wizard phase, not this one).

## 2. Real gaps found (and why each was a genuine addition, not a duplication)

Investigation surfaced four things the spec needed that did not exist anywhere in the codebase:

1. **No performance time-series.** `campaign_attribution`'s own doc comment states it has no date dimension. Needed for the "Visitors / Leads / Conversions" chart.
2. **No unified channel-status endpoint.** Postiz has its own (`GET .../integrations/postiz/`); WhatsApp and Email had no status route at all — Email is only ever checked inline, at send time, from `process.env`.
3. **No audience-segment-to-campaign link.** Campaigns only ever linked to a single ICP profile (`target_icp_profile_id`); there was no column or table tying a campaign to one of the 7 real audience segments.
4. **Landing pages could not be disconnected from a campaign.** `PATCH /landing-pages/:id` had no `campaignId` field at all — connect-only, no way to undo it via the API.

All four were built this pass, each as a small, additive change over existing tables/providers — never a second source of truth.

## 3. Backend changes

### 3.1 `packages/db/migrations/765_add_target_audience_segment_to_campaigns.sql`
Adds a nullable `target_audience_segment` column to `campaigns`, `CHECK`-constrained to the 7 real `SEGMENT_KEYS` (the check list is a deliberate, documented duplication — SQL can't import a TS constant). Applied to the local Postgres; `pgmigrations` confirms it.

### 3.2 `apps/api/src/lib/campaignPerformance.ts` (new)
Three real, honest functions, each reusing existing tables rather than inventing new ones:
- `computeCampaignPerformanceSummary` — project-wide KPIs. "Visitors" = real `landing_page_events(event_type='page_view')` rows for landing pages with a `campaign_id` set. "Campaign-linked lead" = a real `leads` row with either a `campaign_members` row OR `custom_fields.landingPageId` pointing at a campaign-linked landing page (the exact field `routes/publicLandingPages.ts` already writes on every real form submission). "Revenue attributed" = sum of `value_amount` from the real `customers` (won-deal) view, filtered to campaign-linked leads only — mirrors `outreachRevenueAttribution.ts`'s "never attribute merely because of enrollment/targeting" rule. Every rate is `not_available` with a stated reason when its denominator is 0 — never a fabricated percentage.
- `computeCampaignPerformanceTimeseries` — the same definitions, date-bucketed (default last 30 days, or an explicit `from`/`to`), zero-filled via `generate_series` so a quiet day shows as 0, not a gap.
- `computeCampaignPerformanceByCampaign` — the same definitions, broken out per campaign (two `GROUP BY` queries, never N queries for N campaigns) — feeds the table's Visitors/Leads/Conversion columns.

New route: `GET /campaigns/performance?from=&to=` → `{ summary, timeseries, byCampaign }`. Registered before `/:campaignId` (same reason `/intelligence-readiness` is).

### 3.3 `apps/api/src/routes/channelStatus.ts` (new) → `GET /channels/status`
Aggregates, in one call, each channel's own existing real resolution:
- **Email**: `getEmailProvider() instanceof NotConfiguredEmailProvider` — the exact check `advanceSequences.ts` uses before a real send.
- **WhatsApp**: `getWhatsAppProviderForTenant()` — the exact per-tenant credential resolution `advanceSequences.ts`/`sequenceAutoConfig.ts` already use.
- **Social (Postiz)**: reads the same `integrations` table row `routes/postizIntegration.ts`'s own status route reads.

Never a cached/stale flag for email/WhatsApp — both are resolved fresh on every call, same as their real send-time checks.

### 3.4 `apps/api/src/routes/landingPages.ts`
`updateLandingPageSchema` now accepts an optional, nullable `campaignId`: omitted keeps the existing link, a real id reconnects/changes it (validated against this project's real campaigns, 404 if not found), and an explicit `null` disconnects it — previously impossible via this API.

### 3.5 `apps/api/src/routes/campaigns.ts`
`target_audience_segment` added to `CAMPAIGN_COLUMNS` and both the create/update schemas (validated against the real `SEGMENT_KEYS`, not a hardcoded local list).

## 4. Frontend changes

### `apps/dashboard/src/pages/CampaignsPage.tsx`
- Header: title/subtitle now exactly match the spec's copy (`pageGuides.ts`'s `campaigns` entry updated), with two real header actions — "Create campaign" (opens the existing AI-generation panel) and "View performance" (scrolls to the new performance section) — no new API calls, both call existing handlers.
- **KPI cards** (6, per the spec's "show only the most useful 4–6" guidance — Visitors is shown via the chart's own total instead of a 7th card): Total campaigns, Active campaigns, Leads generated, Qualified leads, Conversion rate, Revenue attributed. Each has a real `help` tooltip sourced from the backend's own `definitions` object — no invented copy.
- **Performance chart** (`CampaignPerformanceChart.tsx`, new): a 3-series line chart (Visitors/Leads/Conversions) over a real date range (7/30/90-day toggle), built with recharts (same library already used elsewhere in this app), a fixed colorblind-safe categorical palette (Okabe-Ito blue/orange/green — validated against the standard CVD-safe reference, never cycled/reused for a 4th series), one shared count axis (never dual-axis), and the real `EmptyState` when the whole range is zero.
- **Campaign list**: replaced the plain card list with the existing `DataTable` component — real search, status filter (12 real lifecycle values, not an invented 5), campaign-type filter, sorting, pagination. Columns: Campaign (name + AI/Manual badge + objective), Type, Status, **Landing page** (real connected slug with a link, or an honest "Not connected"), Channel, **Visitors**, **Leads**, **Conversion**, Last updated, and an actions column (Approve/Reject, reusing the existing dialogs/handlers verbatim).
- `CampaignStatus` (in `api/types.ts`) was stale — it only listed the 5 approval states even though migration 762 (a prior session) added 7 real execution states. Corrected to the full 12-value real union, each with a corresponding badge tone (not a generic fallback for 7 of 12 states, which is what the page was doing before this pass).

## 5. Tests and results

- **New**: `apps/api/test/campaignPerformance.test.ts` (9 tests — summary, zero-denominator honesty, the active-campaigns status set, per-campaign breakdown, time-series defaults/explicit range), `apps/api/test/channelStatus.test.ts` (4 tests), `apps/dashboard/src/pages/CampaignsPage.test.tsx` (4 tests — real KPI rendering, landing-page connection state, real status labels, honest empty state).
- **Extended**: `apps/api/test/campaigns.test.ts` (+6: segment validation, the new `/performance` route, route-ordering), `apps/api/test/landingPages.test.ts` (+3: disconnect/reconnect/404).
- **Full regression, this pass**: `apps/api` 2686/2686 passed (0 failed), `apps/dashboard` 376/376 passed (0 failed). `tsc --noEmit` clean on both (one pre-existing, unrelated error in `Layout.tsx` excluded — see §7).
- **Live verification** (real HTTP calls against the running containers, real tenant/project, read-only): `GET .../campaigns/performance` and `GET .../channels/status` both confirmed to return real, non-mocked data — see §6.

## 6. Live verification evidence

Against the real local deployment (`devlaunch-api-1`, a real tenant/project already in the database, read-only — no data created or changed):
- `GET .../campaigns/performance` → real zeros with an honest `conversionRate: "not_available"` reason for a project with no campaigns yet, and a real 30-day zero-filled time series — not an error, not a fabricated number.
- `GET .../channels/status` → `email: configured` (this environment's real SMTP vars are set), `whatsapp: not_configured`, `social: not_connected` — each independently verified as a genuine read, not a guess.

## 8. Phase 2 — Creation wizard (2026-12-03)

### 8.1 Design decision: one real campaign row, edited incrementally

The old "Manual Campaign Creation" flow was a single flat form submitted once. The new 5-step wizard (`components/campaigns/CreateCampaignWizard.tsx`, using the existing, previously-unused `Stepper` component) instead creates the real campaign as a `draft` the moment step 1's "Next" is clicked (`POST /campaigns`, unchanged), then every later step `PATCH`es that same row — never a second, locally-staged draft synced at the end, and never a new creation endpoint. Steps:

1. **Basics** — name, objective (mapped to a `campaignType` suggestion), campaign type, target audience (free text) → creates the draft.
2. **Audience & targeting** — real approved-ICP picker (unchanged) + a new real audience-segment picker (`GET /audience-segments`), showing the segment's actual current member count and an honest warning when it's 0 ("no reachable audience yet from this segment alone") rather than ever implying a campaign is ready to reach people it can't.
3. **Landing page** — three real options: create a new page (`POST /landing-pages` with this campaign's real id), connect an existing one (`PATCH /landing-pages/:id` with `campaignId` — the Phase-1 gap-fix), or an external destination URL (`PATCH /campaigns/:id` with the new `externalLandingUrl`). An explicit caption states connecting a page never generates traffic by itself.
4. **Channels** — a single-channel picker (this schema's `channel` column remains single-value; multi-channel would be a materially larger change to execution-status tracking, out of scope this pass) showing each channel's real live status from the new `GET /channels/status` endpoint.
5. **Review & launch** — a real summary of what was actually entered, then **Save draft** (just closes — already persisted) or **Submit for approval** (the existing, unchanged `submit-for-approval` endpoint).

**Discard**: on step 1, before anything is created, "Cancel" just closes the dialog. Once a draft exists, the same button becomes "Discard" and reuses the existing `POST /campaigns/:id/reject` endpoint (the established "kill a draft outright" path) — no new delete endpoint was added.

### 8.2 Backend additions (both small, additive)

- `packages/db/migrations/766_add_external_landing_url_to_campaigns.sql` — nullable `external_landing_url` column on `campaigns`, for the wizard's "external website" option.
- `apps/api/src/routes/campaigns.ts` — `externalLandingUrl` accepted (as a validated URL) in both create and update schemas, included in `CAMPAIGN_COLUMNS`.

### 8.3 Frontend

- New `components/campaigns/CreateCampaignWizard.tsx` (self-contained — owns its own step state and API calls).
- `CampaignsPage.tsx`: the old flat manual-creation form, its dedicated state (`name`, `channel`, `campaignType`, `objective`, `audienceDescription`, `targetIcpProfileId`, `startDate`, `endDate`, `budget`, `creating`) and its `handleCreate` handler were removed entirely — replaced by a single `wizardOpen` boolean. Both the header's "Create campaign" action and the "Create Campaign Manually" card button now open the wizard; "Generate Campaigns with AI" is unchanged.

### 8.4 Tests and results

- New: `apps/dashboard/src/components/campaigns/CreateCampaignWizard.test.tsx` (3 tests — real draft creation on step 1, the landing-page "create" option posting with the real campaign id, and Discard calling the real reject endpoint). `apps/api/test/campaigns.test.ts` (+2: `externalLandingUrl` accepted/validated).
- Full regression after this phase: `apps/api` 2690/2690 passed, `apps/dashboard` 379/379 passed. Both `tsc --noEmit` clean (Layout.tsx exclusion as before).
- **Live verification** (real HTTP calls, a disposable test campaign, cleaned up afterward): `POST /campaigns` → real draft created; `PATCH` with `targetAudienceSegment` + `externalLandingUrl` → both real values persisted and returned; cleaned up via the real reject endpoint, then deleted from the database.
- Migrations 765 and 766 applied to the real local Postgres; `api`/`dashboard` rebuilt and redeployed, both confirmed `healthy` and running the newly built images (verified by image-build timestamp, not just container uptime).

## 9. Known limitations / deliberately out of scope so far

- **The 7-tab campaign detail page (spec §4) has not been touched yet** — remains a separate, not-yet-started phase. The creation wizard (spec §3) is done as of Phase 2 above.
- **Channels remain single-select**, matching the existing `campaigns.channel` single-value column — the wizard's Channels step picks one channel, not several, since multi-channel would require a larger change to execution-status tracking (migration 762) not in scope this pass.
- **No historical-period comparison exists**, so no KPI card shows a trend arrow — the spec explicitly says "never generate fake trends," and building a prior-period comparison endpoint was not among the four approved backend additions.
- **One pre-existing, unrelated TypeScript error remains in `apps/dashboard/src/components/Layout.tsx`** at the time of this pass — a different Claude session is actively mid-task on a sidebar redesign touching that file and `AppSidebar.tsx`; this pass does not touch either file and excludes that error from its own typecheck verification.
- **Incidental finding, not fixed this pass**: live-checking the channel-status endpoint surfaced that `WHATSAPP_BUSINESS_*` env vars, despite being present in `.env` and in `docker-compose.yml`'s `api` service allowlist, are not actually reaching the running `api` container's process environment (confirmed absent via a presence-only check, no value ever printed). This is a deployment/environment wiring issue, unrelated to the Campaigns redesign — flagged here for separate follow-up, not investigated further in this pass.
