# Roadmap

Dashboard UI remap — one phase at a time; wait for the user's "go" between phases. Details: docs/UI_MIGRATION.md.

- [x] P1 Design tokens, Tailwind bridge, brand colors, component library, /dev/components
- [x] Combined home + sign-in page at "/" (from mockup; no fake numbers, no Google button)
- [x] Rename visible brand "DevLaunch" -> "DevLauch" across dashboard UI text
- [x] P2 App shell from the enterprise brief: 8 nav groups (since collapsed to 6 — Growth Overview, Growth Journey, My Workspace, AI Center, Analytics, Settings — once Growth Journey/Growth Overview split into their own top-level entries; see `apps/dashboard/src/components/shell/navConfig.ts`), collapsible + remembered, Ctrl+K page search, quick create, help, Ask DevLauch, profile menu, mobile drawer
  - [x] Brief menu items without a page show a "Coming soon" tag (not clickable)
- [x] Growth Command Center redesign (later split out into a permanent "Growth Overview" page, separate from the Growth Journey setup flow)
- Complete enterprise UI/UX brief (phases 1–8, one at a time):
  - [x] Phases 1–2: shell + sidebar — 5 main items, My Workspace split into Acquisition / Marketing / Engagement / Sales & CRM (one open at a time), Quick access (favorites, recent, frequently used), slim rail with one menu per area, Ctrl+K searching pages, settings, leads, companies, campaigns, reports
  - [x] Phase 3: Growth Journey home (welcome, one recommended next step, AI Growth Guide, 7-stage timeline — since expanded to 9 stages, `visitor_analytics` and `outreach` added, see docs/DECISIONS.md D13/D14 — stage detail with tasks/why/expected result, skip + revisit) and 5-step first-time setup (welcome, business, website, goals, review; saved on device). Growth Journey was later split from the permanent live-metrics page, now "Growth Overview" (`GrowthOverviewPage.tsx`), so Growth Journey itself is setup-focused only
  - [x] Phase 4: workspace overview pages (Acquisition, Marketing, Engagement, Sales & CRM): real counts, step-by-step flow with live status, next steps, every page in the section
  - [ ] Phase 5: consistent page headers/layouts on module pages
    - [x] Shared page header (area, journey stage, title, plain description, why it matters, main action, "How this works" help) + Workspace › Area › Page breadcrumbs on Lead Discovery, Priority Queue, Lead Scoring, Campaigns, Sales Pipeline
    - [x] Same header on Prospecting Campaigns, Landing Pages, Technical SEO, Sending Setup, Companies
    - [x] Same header on Lead Intelligence, Growth Analyzer, Content Strategy, Competitor Intelligence, CRM Dashboard
    - [x] Same header on Competitor Monitoring, Conversion Optimization, Social Content Calendar, Revenue Intelligence, Website Widget
    - [x] Same header on AI Chatbot, Listmonk, Chatwoot, Postiz (all My Workspace pages now done)
  - [ ] Phase 6: AI Center + contextual help
  - [ ] Phase 7: Analytics overview + settings
  - [ ] Phase 8: responsive, accessibility and polish pass
- [ ] P3 Templates + 3 pilot pages
- [ ] P4–P8 Group migrations
- [ ] P9 Login/onboarding polish, a11y, mobile, 4-state audit
