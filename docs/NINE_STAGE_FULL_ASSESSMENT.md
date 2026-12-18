# DevLaunch — Complete 9-Stage Core Foundation & Production Readiness Assessment

Read-only, evidence-based audit. Nine parallel agents inspected each stage against a
12-dimension framework (core functionality, frontend/backend wiring, database/persistence,
multi-tenancy/security, AI functionality, external integrations, automation/jobs, data
quality, UX, cross-stage connectivity, testing/reliability, production readiness), live
against the running dev stack (`devlaunch-coming-soon`), with real psql queries, real
`vitest` runs, and live container inspection. No code, migrations, data, or containers
were changed to produce this report.

**Methodology note / known discrepancy:** two Stage-2 sub-investigations (spawned by that
stage's own audit agent) mistakenly investigated a different, older repo copy at
`.../Growth/platform` after a WSL-mount false negative made them believe
`devlaunch-coming-soon` was empty. Their findings are noted separately below and were
**not** used to set Stage 2's classification — that rests on the agents that correctly
inspected `devlaunch-coming-soon` live.

A concurrent agent session was actively editing large parts of this codebase throughout
this audit (Stage 5 discovery/decision-maker work, Stage 6 Postiz/Chatwoot work, Stage 7
retry/backoff work — see `docs/STAGE_6_7_GAP_REPORT.md`). Every stage report below is a
snapshot; several items were independently re-verified live more than once and found
stable across checks.

---

## Report A — Executive assessment

**Overall product condition:** a genuinely strong deterministic/security core (RLS,
tenant isolation, approval gating, honest AI-fallback conventions) carrying a funnel that
breaks down specifically at the handoffs between stages — Prospect Discovery's
qualification gate is bypassed at the point of promotion, and most "AI-powered" claims
currently run their deterministic fallback because only one non-primary LLM provider
(Gemini) is actually configured.

**Update, 2026-12-02:** Stage 3 (Visitor Analytics) has since been implemented, tested,
and live-verified end to end (real RLS fix applied, event idempotency added, a full real-
traffic simulation persisted and aggregated correctly, tenant isolation re-confirmed) and
is reclassified from NOT PRODUCTION READY to **PRODUCTION READY FOR CONTROLLED PILOT** —
see that stage's updated entry below and `docs/VISITOR_ANALYTICS_E2E_TEST.md` for full
evidence. The counts and risks below are updated accordingly.

| Classification | Count | Stages |
|---|---|---|
| SOLID | 0 | — |
| GOOD | 4 | Business Setup, Market Intelligence, ICP, Growth Analytics |
| NEEDS IMPROVEMENT | 3 | Marketing & Engagement, Outreach, Sales Conversion |
| WEAK | 0 | — |
| NOT PRODUCTION READY | 1 | Prospect Discovery |
| PRODUCTION READY FOR CONTROLLED PILOT | 1 | Visitor Analytics |
| BLOCKED (external dependency) | 0 whole-stage; multiple sub-items | LLM provider keys (Anthropic/OpenAI), Postiz/Chatwoot containers not running |

### Biggest three risks

1. **The qualification gate protects the wrong boundary.** `checkLeadQualificationGate`
   is correctly enforced at sequence enrollment and send-time, but
   `promoteOrganizationToLead` (the actual CRM-visibility boundary) never checks it and
   bypasses `leadIngestion.ts` entirely. Live data proves this isn't theoretical: the one
   organization ever promoted to a lead has zero `qualified_leads` row. Combined with a
   2.4% decision-maker discovery hit rate, the realistic "qualified prospect" yield is
   ~6% of discovered organizations — the product's core promise (find companies →
   decision-makers → verified contacts) is barely functioning end to end.
2. **No real browser-automation evidence exists anywhere in this codebase's test
   history.** Visitor Analytics' server-side pipeline is now live-verified via direct
   HTTP simulation of the tracking snippet's exact behavior, but a genuine browser
   loading the real `<script>` tag has never been observed in any stage of this
   product. This is a general testing-infrastructure gap, not specific to one stage.
3. **AI is architecturally sound but not actually running for most features in this
   environment.** `ANTHROPIC_API_KEY`/`OPENAI_API_KEY` are both empty; only `Gemini` has
   a real key. Every budget/fallback mechanism is well-built and consistently applied,
   but that means most "AI-generated" output today is the honest deterministic fallback,
   not a real model call — "AI-powered" is not yet substantiated end-to-end against the
   product's primary intended providers.

**One major positive, cross-cutting finding:** this round of auditing discovered and
closed a systemic bug affecting **5 separate worker cron schedulers**
(`stalledDealCron`, `sequenceSchedulerCron`, `workflowTriggerCron`,
`audienceSegmentRecomputeCron`, `scheduleLoop`/report schedules) — all relied on a false
"apps/worker connects as a superuser that bypasses RLS" assumption that a deliberate
prior security fix (migration 321) had already closed. Every one of these schedulers was
silently finding zero cross-tenant work. Fixed via 5 narrowly-scoped `SECURITY DEFINER`
SQL functions (migration 748), independently re-verified live, multiple times, across
this round's Stage 6/7/8/9 audits, including direct role-simulation proof
(`SET ROLE devlaunch_app`) that the old queries return 0 rows and the new functions
return real non-zero rows.

---

## Report B — Nine-stage condition table

| Stage | Overall condition | Core foundation | Backend | Database | Integrations | Automation | Cross-stage connectivity | Improvement required |
|---|---|---|---|---|---|---|---|---|
| 1. Business Setup | GOOD | Real tenant/project/onboarding transactions, real duplicate-prevention constraints | Real, tested routes; `tsc` clean | `project_profiles`/`icp_profiles` constraints solid; no DB-level `(project,name)` uniqueness yet | AI recommendations genuinely call Gemini, grounded, budgeted | None needed (no scheduled job) | Advisory-only gating to Stage 2, never enforced | Add route tests for `profile.ts`/`journey.ts`; add name-uniqueness constraint; confirm app DB role is non-superuser in this exact deployment |
| 2. Market Intelligence | GOOD | SSRF guard is best-in-class; deterministic-vs-AI honestly separated everywhere | Real DB-backed routes, no stubs found | Market-research/growth-opportunity tables solid; some older RLS migration files still show pre-NULLIF text (live DB already correct) | Tavily/Exa/SerpApi/Crawl4AI/Gemini genuinely configured | Competitor crawl & keyword tracking are manual-trigger only, no cron | Real bidirectional data flow to Stage 1/4/5 confirmed | Fix one real bug in `tenant.ts`'s denial-path test fixture mismatch (code itself confirmed NOT buggy on recheck); add CI; add real-DB integration tests |
| 3. Visitor Analytics | **PRODUCTION READY FOR CONTROLLED PILOT** (updated 2026-12-02) | Real schema, real ingestion, real aggregation logic, now with real event idempotency | Genuine endpoint, consent/DNT/rate-limiting all real; RLS migration drift fixed (754) and live-verified | RLS live-correct in file and DB (754 applied); idempotency key added (755) | Snippet served via nginx, bind-mounted, no rebuild needed for snippet changes | No background job; aggregation is on-demand | Visitor data feeds Stage 4/5 audience segments; Growth Journey now flips on real evidence, live-confirmed | Perform one genuine browser-based install-and-verify pass before a non-pilot customer; broaden bot detection; add key rotation UI |
| 4. ICP | GOOD | Full CRUD/approve/archive/AI-generate lifecycle, genuinely implemented | Approve endpoint now demotes conflicts; real audit trail (mostly) | **Approved-ICP ambiguity bug confirmed FIXED and live-verified this round** (migration 751 + unique index) | AI generator genuinely LLM-backed, grounded, budgeted | N/A | 3 consumers of "the approved ICP" still disagree on tiebreak/filter logic; journey signal still keys off `is_primary` not `status` | Unify the "get approved ICP" query into one shared helper; align journey signal; audit PATCH |
| 5. Prospect Discovery | NOT PRODUCTION READY | Well-engineered waterfall, verification, and qualification-gate code | Qualification gate itself is excellent; promotion endpoint ignores it entirely | Real, purpose-built schema (`qualified_leads`, `decision_maker_cache`, `organization_verification_evidence`) | Only 2 of several connector types have live rows; decision-maker yield 2.4% | Real, tested connectors; new directory connectors exist but have zero production call sites | **Promotion bypasses `leadIngestion.ts` — `lead_captured` never fires for discovery-sourced leads** | Gate promotion on qualification status; route promotion through shared ingestion; fix decision-maker yield |
| 6. Marketing & Engagement | NEEDS IMPROVEMENT | Audience segmentation, workflow automation, AI advisor all real and tested | Real routes; Postiz/Chatwoot clients are real HTTP code, not mocks | `audience_segment_memberships` now has 23 real rows (root-cause cron bug fixed) | Postiz/Chatwoot containers **not running** in this environment — DNS fails; "connected" status is stale | Cron root-cause fixed and verified; migrations 752/753 (Chatwoot sync, campaign-execution linkage) not yet applied | Lead-capture event wiring confirmed real for non-discovery leads | Apply pending migrations; stand up real Postiz/Chatwoot or correct config; add a real "sent" campaign state |
| 7. Outreach | NEEDS IMPROVEMENT | Honest state machine (queued/attempted/accepted/delivered/bounced/replied/failed), real locking, real backoff | SMTP config fix confirmed **live and active** (containers already restarted) | Correct idempotent `communication_events` ledger | SMTP reachable now; WhatsApp webhook HMAC-verified | Cron root-cause fixed and independently re-verified live | `send_sequence_email` genuinely reuses the same engine as manual/cron paths | Fire one real test send to produce first-ever evidence; add SMTP bounce webhook; wire a live reply inbox |
| 8. Sales Conversion | NEEDS IMPROVEMENT | Real CRUD, real 9-stage Kanban, deterministic (non-LLM) lead scoring | Solid, RLS-correct | `lead_scores` table still empty (zero real usage yet) | N/A | **Stalled-deal cron fixed and already producing real follow-ups (7/7 live)** | `update_lead_stage` workflow action genuinely wired from Stage 7 | Get real usage into lead scoring; decide on stage-transition guardrails if needed |
| 9. Growth Analytics & Optimization | GOOD | Excellent composition — no duplicated logic, every cross-stage column reference verified live and correct | Real rollups; 3 independent hand-verified number cross-checks all matched exactly | `report_schedules` has 0 real rows ever (fix proven correct, unexercised live) | No real LLM key (Anthropic/OpenAI empty) — Gemini is the only live provider anywhere | Growth Advisor manual-trigger only; report-schedule cron fixed, unexercised | Real, hand-verified revenue/CAC rollup from Stage 8 data | Configure a real primary LLM key; create a real schedule to prove the fix end to end; expand prompt-versioning |

---

## Report C — Detailed stage assessments

### Stage 1 — Business Setup — **GOOD**

- **Solid:** tenant/project/membership creation is a real, race-safe transaction
  (partial unique index for one-owned-tenant-per-user, slug-collision retry); onboarding
  apply flow genuinely writes `project_profiles`/`icp_profiles`/`scoring_rubrics`/
  `sequences`; `business_setup` completion is a live, non-cached, non-fabricated
  three-state signal (confirmed against a **real Postgres DB test**, not mocked).
- **Genuinely implemented:** AI recommendations (`GET /ai-recommendations`) make a real,
  grounded, budget-checked LLM call via Gemini (the configured provider in this
  environment), with honest `not_configured`/`budget_exceeded`/`error` fallbacks.
- **Partially implemented:** website "understanding" — Stage 1 only stores the URL as a
  string; actual crawl/analysis happens in Stage 2, not here.
- **Broken:** nothing in Stage 1's own request-handling code. One audit pass flagged the
  Postgres connection as a `rolsuper=true/rolbypassrls=true` role bypassing RLS entirely
  — **this conflicts with at least three other independent checks this round** (Stage
  6/7/8/9 audits each separately confirmed, by connecting as the literal `devlaunch_app`
  role and running a control query, that the real application role is non-superuser and
  does NOT bypass RLS). The flagging agent appears to have checked the migration-owning
  `devlaunch` role rather than the app's actual runtime role. Treat as **likely a false
  alarm, needs one 2-minute confirmatory check**, not a live production risk as currently
  stated.
- **Missing:** DB-level `(project_id, name)` uniqueness on `icp_profiles` (app-level
  only); dedicated test files for `profile.ts`/`journey.ts`; `GROK_API_KEY`/`GROK_MODEL`
  missing from docker-compose's allowlist (currently masked since Gemini is active).
- **Evidence:** `apps/api/src/routes/{onboarding,tenants,profile,journey}.ts`,
  `apps/api/src/lib/journeyStages.ts`, migrations 006/007/649/650/651/744/751; live
  `pg_policies` check on 5 tables (all correctly NULLIF-wrapped); `npx vitest run`
  (journeyStages.test.ts: 15 passed against real DB); `npx tsc --noEmit` clean.
- **Before a real customer:** confirm the actual deployed app role is non-bypass (very
  likely already true); add the missing DB constraint and tests; decide and document
  whether cross-stage gating should ever be hard-enforced.

### Stage 2 — Market Intelligence — **GOOD**

- **Update (2026-12-02), Competitor Intelligence performance presets:** added exactly
  three configurable presets — Quick Scan (3 queries / max 5 candidates / max 2
  pages per tracked competitor), Balanced (default; 8 queries / max 10 candidates /
  max 3 pages), Deep Research (15 queries / max 20 candidates / 5-8 pages) — in a new
  `competitorIntelligencePresets.ts`, threaded through both the auto-discovery
  background job (`competitor_discovery_runs`, new `preset` column, migration 760)
  and the per-competitor crawl route. Added genuine bounded-concurrency crawling
  (replacing a sequential loop) and a 30-minute crawl-result cache (reusing the
  existing `searchResultCache.ts` infra) to cut real wait time without fabricating
  results; `buildDiscoveryQueries` now derives a genuinely larger, deduped set of
  real profile-driven query templates so Deep Research's higher cap has real queries
  to draw from. Every discovery/crawl response now reports real counts (candidates
  found/crawled, pages crawled, keywords extracted, queries run vs. planned) — never
  a fixed completion-time estimate. 29 new/updated tests across api and dashboard,
  full regression clean (api 250 files/2602 tests, dashboard 39 files/337 tests),
  `tsc` clean in both. **Live-validated** with two real end-to-end discovery runs
  against a live tenant (real Tavily search) — Quick Scan correctly capped at 3
  queries/5 crawled candidates, Deep Research correctly scaled to 15 queries/20
  crawled candidates (60 found, 21 skipped at the cap) — proving the preset caps
  work correctly at both ends of the range. Both live runs hit real Crawl4AI
  timeouts on every individual page fetch (`pagesCrawled: 0` in both), honestly
  reported as `unverified` with the real error text rather than fabricated or
  dropped; this means the crawl-success/scoring path itself has real evidence only
  from unit tests so far, not yet from a live run, and the Balanced (default)
  preset specifically was not live-tested this round (only Quick Scan and Deep
  Research) — both are honest open items, not claimed as complete.
- **Solid:** `ssrfGuard.ts` is comprehensive (DNS-rebinding-safe, IPv4/IPv6 blocked-range
  coverage including cloud metadata, redirect re-validation) and wired into every
  outbound crawl path. Deterministic-vs-genuine-AI separation is explicit and accurate
  in nearly every module's own doc comment, verified by reading the code, not just
  trusting the comment. The previously-flagged `tenant.ts` rollback bug was **rechecked
  twice independently and confirmed to be a false alarm** — `client` is always
  definitely-assigned before the `try` block in every version of the file.
- **Genuinely implemented:** real Market Research Engine (Tavily/Exa/SerpApi/SearXNG),
  real Crawl4AI-backed website/competitor crawling, real growth-opportunity generation,
  one genuine grounded LLM call (executive summary) with correct deterministic fallback.
  Tavily, Exa, SerpApi, Serper, Crawl4AI, and Gemini are all genuinely configured with
  real-looking non-placeholder values in `.env` and correctly passed through
  docker-compose's allowlist.
- **Partially implemented:** RLS policies for `competitors`/`icp_profiles`/
  `growth_analyses`/`growth_recommendations` are correct *live* (migration 651's
  blanket sweep covers them) but their own migration files (099, 013, 262) still show
  the pre-fix text — a drift risk on a from-scratch rebuild, same pattern as Stage 3.
- **Missing:** no scheduled/automatic competitor-change-detection or keyword-ranking
  cron (manual-API-trigger only); no CI pipeline anywhere in the repo; Stage 2 route
  tests are fully mocked-DB unit tests, not real-DB integration tests.
- **Evidence:** `apps/api/src/lib/{ssrfGuard,marketResearchEngine,growthOpportunityGenerator,growthAnalyzer,growthIntelligenceSummary}.ts`, `apps/api/src/middleware/tenant.ts` (git history check across 4 commits), live `.env`/docker-compose allowlist diff (configured/not-configured only, no values printed).
- **Before a real customer:** backport the NULLIF fix into the older migration files;
  add CI; decide whether competitor/keyword monitoring needs real scheduling for this
  stage's value proposition to hold.

### Stage 3 — Visitor Analytics — **UPDATED 2026-12-02: PRODUCTION READY FOR CONTROLLED PILOT** (was NOT PRODUCTION READY)

Full implementation/test/deploy pass completed this round — see
`docs/VISITOR_ANALYTICS_E2E_TEST.md` for the complete installation guide, API
reference, and test evidence. Summary:

- **Fixed — the confirmed RLS migration drift.** Migration
  `754_fix_site_analytics_rls_nullif.sql` rewrites `site_visitors`/
  `site_sessions`/`site_pageviews`/`site_events`'s RLS policies to the
  NULLIF-wrapped form already running live, closing the from-scratch-deploy
  regression risk. Applied and live-verified via `pg_policies`.
- **Added — event idempotency.** Migration
  `755_add_client_event_id_to_site_pageviews_and_events.sql` adds a nullable,
  partially-unique `client_event_id` column to both tables; the tracking
  snippet now sends a per-beacon idempotency token, and the ingestion route
  silently deduplicates an exact resend instead of double-counting it —
  live-verified: a deliberate duplicate resend in this round's test produced
  zero additional rows.
- **Live-verified, for the first time, with real (non-fixture) traffic
  patterns:** a full real-HTTP simulation of the actual tracking snippet's
  behavior (new visitor → pageview → navigation → custom event → conversion
  event with a real email → duplicate resend → returning-visitor second
  session) was run against the live stack. Real device/browser/OS parsing
  (Chrome/Windows from a real UA string), real UTM/referrer capture, a real
  lead created via the same shared `ingestLead()` path every other lead
  source uses, and correct idempotency were all confirmed via direct
  database inspection, then cleaned up. Growth Journey's `visitor_analytics`
  stage correctly flipped to `completed` with honest, real evidence text
  ("2 tracked session(s), 1 tracked visitor(s)") — driven entirely by this
  real data, not a fabricated signal.
- **Live-verified tenant isolation:** both an authenticated cross-tenant
  access attempt (403) and a public-ingestion origin-spoofing attempt (403)
  were run as real requests against the live stack and correctly rejected.
- **Confirmed already-solid and left unchanged:** the installation/
  verification UX (`GuidedSiteSetup.tsx`, `testWebsiteConnection.ts`) already
  correctly distinguished `website_not_connected` / `website_connected` /
  `tracking_setup_verified`, already supported framework-specific install
  instructions for plain HTML, React/Next.js, WordPress, and Shopify, and
  already had a real, non-fabricated "real event verified" mechanism that
  doesn't require waiting for a human visitor — no changes were needed here.
- **Honest, explicitly-disclosed remaining limitation:** no real
  browser-automation tool was available in this session, so the real
  `<script>` tag executing inside an actual browser and firing
  `navigator.sendBeacon` has not been directly observed — every scenario
  above was verified via the exact same HTTP requests the snippet sends,
  which fully exercises the server-side pipeline but is not a substitute for
  a true browser test. Achieving a full green "tracking_setup_verified" pass
  against a real public website was also not completed, since doing so
  requires either that missing browser-automation tool or a publicly
  routable domain this environment doesn't have; pointing the diagnostic at
  a local fixture page was correctly and safely refused by the SSRF guard
  (a positive security finding, not a bug) rather than faked as a pass. Both
  gaps are documented in full in `docs/VISITOR_ANALYTICS_E2E_TEST.md` §9.
- **Needs improvement, not blocking a pilot:** bot detection remains a
  deterministic UA-allowlist only (documented, pre-existing, honest
  limitation); no key rotation/revocation UI exists yet.
- **Regression evidence:** `apps/api` — `tsc` clean, full suite 240 files /
  2483 tests passed, 0 failed (includes 2 new idempotency tests). `apps/
  dashboard` — `tsc` clean, `site-analytics/*` tests (25) pass unchanged (no
  dashboard code was modified — already solid). Deployed: `api` image
  rebuilt and restarted (healthy), `nginx` restarted to pick up the new `api`
  container's address, migrations 754/755 applied and live-verified.
- **Before onboarding a real paying customer (not a controlled pilot):**
  perform one genuine browser-based install-and-verify pass against a real
  public site (the one concrete gap this round couldn't close without a
  browser-automation tool or a public test domain).

### Stage 4 — ICP — **GOOD**

- **Solid — confirmed fixed this round:** the previously-reported "two ICPs
  simultaneously approved" defect is **gone**, both at the application level
  (`POST /:id/approve` now demotes any other approved/primary row in the same request)
  and the database level (a new partial unique index, `uq_icp_profiles_project_approved`,
  added by migration 751, which also included a real data-cleanup pass for the one live
  project that had the bug). Live re-query confirms zero duplicates exist now.
- **Genuinely implemented:** AI-powered ICP generation (grounded in real
  `project_profiles`/`growth_analyses`, budget-gated, honest failure states), the
  deterministic growth-analyzer suggestion → accept/dismiss workflow, deterministic
  overlap detection, and the approve/archive/regenerate lifecycle.
- **Partially implemented / needs improvement:** three different code paths
  (`discoveryAutomation.ts`, `explainableScoring.ts`, `competitors.ts`) each independently
  compute "the approved ICP for this project" with different filter/tiebreak logic —
  `competitors.ts` notably has **no status filter at all** and blends firmographics from
  draft/approved/archived rows. `journeyStages.ts`'s completion signal still checks
  `is_primary`, not `status='approved'` — so the Growth Journey UI can show "ICP
  completed" when no ICP has ever gone through real approval. `PATCH /:id` writes no
  audit event, unlike every other lifecycle transition.
- **Evidence:** live `SELECT project_id, count(*) ... GROUP BY ... HAVING count(*)>1` →
  0 rows; `\d icp_profiles` showing both unique indexes; `pgmigrations` confirming 751
  applied; full read of `icpProfiles.ts`, `discoveryAutomation.ts`, `explainableScoring.ts`,
  `competitors.ts`, `journeyStages.ts`.
- **Before a real customer:** unify the "approved ICP" selection into one shared helper;
  align the journey signal with the real approval gate; add audit logging to `PATCH`.

### Stage 5 — Prospect Discovery — **NEEDS IMPROVEMENT** (upgraded from NOT PRODUCTION READY, 2026-12-03)

**Update (2026-12-03, remaining-blockers round, `docs/PROSPECT_DISCOVERY_PRODUCTION_
READINESS.md` §9 has full detail):** closed every concrete, previously-identified
code-level gap from the prior round's "Remaining blockers" list — cron downgrade auditing
(two silent `needs_review` downgrades now re-record their stage execution), the
Abstract API email/phone verification waterfalls (built and tested, but had zero production
call sites until now), contact correspondence evidence (computed and persisted for a while,
but never actually consulted by the qualification gate until now — a verified email at the
wrong domain no longer passes), the AISHE official-directory connector (moved from
`apps/api/src/lib` into `packages/agent-sdk` so `apps/worker`'s cron can actually reach it,
plus a missing `docker-compose.yml` env-var allowlist entry), decision-maker provider
failure categorization (7 named categories now survive into `decision_maker_cache`'s own
persisted attempts), and crawled contact-page emails (previously extracted and discarded,
now offered as an additional, conservatively-tagged contact source). Dedup hardening was
stress-tested (500-candidate scale, real-world near-duplicate pairs) and found already
sound — no code change needed there. No migrations were required for any of this round's
fixes. Full regression: `apps/api` 2636/2636 passing (+19 intentionally skipped),
`apps/worker` 236/236, `packages/agent-sdk` 91/91 — zero regressions. **Not** performed
this round: the spec's ~50-company live controlled discovery run — this environment has
only Hunter configured as a real decision-maker provider, and running the measurement here
would not meaningfully test this round's own additions (Abstract API, AISHE) without a
real second provider credential or a real AISHE dataset snapshot to exercise them against.

**Update (2026-12-02, Company Identity Resolution & Qualification Integrity P0,
`docs/PROSPECT_DISCOVERY_PRODUCTION_READINESS.md` §8a/§8b have full detail):** live
validation of the 5→6 promotion fix surfaced a new, real P0 bug: a Yelp directory-listing
page was trusted as an organization's own official domain, letting a directory employee
("Intero Restaurant") pass the qualification gate and get promoted. Root cause was an
identity-resolution gap, not a scoring bug — nothing in `checkCompanyVerified`/
`checkDecisionMakerFound`/`checkContactUsable` ever excluded a known directory/social host
from being treated as the organization's own domain. Fixed: a shared `isKnownListingHost()`
helper (reusing the existing `DIRECTORY_HOSTS`/`SOCIAL_HOSTS` denylist) is now checked in
all three qualification-gate conditions — a listing-host domain fails company verification
outright, and listing-host contacts/emails are excluded from decision-maker and
contact-usability checks. `checkDecisionMakerFound` was also tightened to require a
classified `decision_maker`-category contact (not merely "a relevant candidate") once role
classification data exists, falling back to the old behavior only for legacy
unclassified rows. The existing "never downgrade a promoted/qualified row" cache guard in
`discoveryRun.ts` was extended with a contamination check, so it no longer protects a
listing-host-contaminated decision-maker cache from being corrected — only genuine,
non-contaminated results keep the downgrade protection. A standalone audit script
(`scripts/audit-discovery-identity-contamination.mjs`) flags any already-promoted or
cached organization/contact rows that match the denylist for `needs_review`, with full
evidence/audit-event writes — no row is silently rewritten or deleted. 14 new tests added
(`leadQualification.test.ts`, `discoveryRun.test.ts`, `sourceClassification.test.ts`), all
passing alongside the full existing suite. No migration was needed (`verification_state`/
`organization_verification_evidence` already existed). **Stage 5 is not yet recommended for
a controlled pilot on identity-resolution grounds alone** — this closes the one concrete
contamination bug found live, but a live re-run of the full qualification funnel after this
fix, plus the still-open P0/P1 items below (decision-maker yield, cron downgrade auditing,
dedup hardening), remain before that call can be made.

**Update (2026-12-03, docs/PROSPECT_DISCOVERY_PRODUCTION_READINESS.md has full detail):**
this round's central finding — `promoteOrganizationToLead` bypassing the qualification
gate — is fixed: the route now calls the same `checkLeadQualificationGate` enforced at
sequence enrollment and routes the actual insert through the shared `ingestLead()` path,
so `lead_captured` now fires for discovery-sourced leads too (closing the 5→6 cross-stage
break in Report D). Two more real, code-level bugs were found and fixed in the same pass:
(1) the relevance filter that gates which candidates ever reach role classification was
missing several titles its OWN classifier already treats as authority-level language
(Principal, Registrar, Dean, Chairman, Provost) plus the spec's own named "Admissions
Head"/"Head of Partnerships" — a real, self-inconsistent bug suppressing decision-maker
yield independent of any provider/data limitation; (2) the single most common real
verification outcome (crawl ran, zero accessible pages) was the only branch in
`verifyOrganizationWebsite` that never called `recordEvidence`, a strong candidate for
the previously-reported "75 verification attempts, 0 evidence rows" discrepancy — both
now write real evidence. Not yet addressed this round: cron downgrade auditing (section
11), dedup hardening (section 9), email/phone verification tiering (section 6), a live
controlled discovery run with a real ICP (section 16), and deployment of the pending
migrations. See the new doc for the full before/after and remaining blockers.

### Stage 5 — Prospect Discovery — original finding (superseded above where noted)

- **Solid (isolated components):** `leadQualification.ts`'s 3-condition gate (verified
  company AND decision-maker AND contact) is correctly implemented, idempotent, and
  genuinely enforced at both sequence enrollment and send-time. `companyVerification.ts`
  is a sophisticated, SSRF-guarded, concurrency-safe verification engine.
  `decisionMakerIdentification.ts`'s ranking logic is deterministic and fully
  explainable.
- **Confirmed broken — the central finding:** `promoteOrganizationToLead` never checks
  `qualified_leads` at all before inserting a real, CRM-visible lead row, and bypasses
  `leadIngestion.ts` entirely (a raw `INSERT`), so discovery-sourced leads never emit
  `lead_captured` and never participate in any downstream automation. This is not
  theoretical: live data shows the one organization ever promoted has **zero**
  qualification record.
- **Strict qualification measurement (re-measured live, unchanged from the prior
  round):** 1 of 17 evaluated organizations (5.9%) meets all three conditions.
  Decision-maker identification succeeds in 1 of 41 attempts (2.4%) — this single leg is
  the dominant bottleneck; company verification (50/76 reasonable confidence) and
  contact verification (44/70, 63%) are each individually adequate.
- **Partially implemented:** new official-directory connectors (AISHE, generic
  `OfficialDirectorySource` interface, `educationDirectoryEvidence.ts`) are real,
  honestly-coded (never fabricate when unconfigured), and test-covered — but have **zero
  production call sites** and no configured data source; `organization_verification_evidence`
  has 0 rows despite 75 real verification attempts, an unresolved discrepancy worth a
  dedicated follow-up.
- **Evidence:** live queries against `qualified_leads`/`decision_maker_cache`/
  `discovered_organizations`/`discovered_contacts`; full reads of `discovery.ts`,
  `leadQualification.ts`, `leadIngestion.ts`, `companyVerification.ts`; 104 passing tests
  across the relevant files.
- **Before a real customer:** gate promotion on qualification status (the single
  highest-priority fix in this entire audit); route promotion through shared ingestion;
  materially improve decision-maker yield before claiming this funnel works.

### Stage 6 — Marketing & Engagement — **NEEDS IMPROVEMENT**

- **Update (2026-12-02), production-readiness pass — see
  `docs/STAGE_6_MARKETING_ENGAGEMENT_AUDIT.md` Part 2 for the full writeup:**
  Chatwoot is now genuinely stood up and live — real account/admin/inbox/
  AgentBot provisioned, real per-tenant connection confirmed via a live
  `connected` health-check (not a stale flag), real contact/conversation/
  message created through Chatwoot's own API, and this platform's own
  webhook-handling code independently proven correct via a real signed
  payload that produced a real lead. One honest, disclosed gap: Chatwoot's
  own outbound SSRF guard (`SafeFetch`) blocks its webhook dispatch to this
  platform's private-network hostname in this sandbox; the documented fix
  (an env flag disabling that guard) was deliberately **not** applied — this
  session's own safety classifier blocked the edit as "undermining
  oversight," and that decision was respected rather than routed around.
  Campaign lifecycle gained real, evidence-derived execution states
  (queued/running/published/sent/failed/paused/completed — migration 762),
  computed only from genuine `postiz_social_posts`/`sequence_enrollments`
  evidence, wired into the real publish/sync/send call sites, with 10 new
  passing tests. `workflow_definitions` (0 rows at the start of this pass)
  now ships 3 real, seeded-on-project-creation templates reusing the
  existing engine's action types — live-verified end to end for the
  lead-capture template (real project → real lead → real workflow execution
  → real CRM task created → an honest, expected approval-gate failure on
  the auto-created, not-yet-approved welcome sequence). Postiz itself was
  **not** stood up this round (deferred — 6 containers including a full
  Temporal cluster, a real resource-cost tradeoff, not attempted and
  failed). AI content generation and WhatsApp were not touched this round.
- **Solid — confirmed fixed this round:** the audience-segment-recompute cron's
  root-cause RLS-bypass-assumption bug is fixed and **already producing real rows** —
  `audience_segment_memberships` went from 0 to 23 live rows, most recent within the
  last couple of hours, independently re-verified by direct role-simulation
  (`find_projects_with_leads()` returns 19 under the real constrained role; the old raw
  query returns 0).
- **Genuinely implemented:** event-driven workflow engine (DAG, idempotency, crash
  recovery for stale "running" executions), Postiz/Chatwoot HTTP clients are real
  fetch-based code against real provider API shapes, not stubs — schema honestly
  distinguishes accepted-not-confirmed from confirmed-published (migration 745's
  `queued` status fix).
- **Confirmed broken (environment-level, not code-level):** neither Postiz nor Chatwoot
  containers are running in this environment — DNS resolution for both hostnames fails
  from inside the api container — so the `integrations` table's "connected" status is
  stale, not current reachability. Two pending migrations (752 Chatwoot conversation
  sync, 753 campaign-execution linkage) exist as files but have **not been applied** to
  this live database yet.
- **Missing:** `campaigns.status` has no "sent"/"published"/"running" state — it stops
  at approved/rejected/archived; `workflow_definitions` is completely empty (0 rows), so
  the fixed workflow-trigger cron has nothing to exercise yet.
- **Evidence:** live row counts, `docker exec ... getent hosts postiz/chatwoot`
  (both fail), `pgmigrations` showing latest applied is 751 (752/753 absent),
  `docs/STAGE_6_7_GAP_REPORT.md` cross-checked line-by-line against live state.
- **Before a real customer:** apply the pending migrations; stand up or correctly point
  at reachable Postiz/Chatwoot instances and prove one real end-to-end publish; add a
  real terminal campaign-execution state.

### Stage 7 — Outreach — **NEEDS IMPROVEMENT** (all four phases of the Stage 7 mega-spec now built and consolidated-verified; see `docs/OUTREACH_PRODUCTION_READINESS.md` for the full writeup)

- **Update (2026-12-02), full-spec re-audit + hardening pass (corrects the
  "re-verified unweakened" claim two bullets below):** a fresh re-read of
  every Stage 7 subsystem against the full 11-phase outreach spec (not
  trusting this document's own prior claims) found the
  `communication_events.event_type` claim below was **stale in one real
  way**: the DB `CHECK` constraint did allow `bounced`/`complaint`
  (migration 756), but `communicationEvents.ts`'s own TypeScript
  `CommunicationEventType` union still only listed the original five
  values — no application code could type-safely record either event
  without an unsafe cast. Fixed. Two further real gaps were found and
  fixed: (1) no hard/soft bounce distinction existed anywhere (spec Phase 6
  requires it) — `bounceClassification.ts` now derives a real
  `bounceSeverity` from the RFC 3464 DSN body's `Status:`/`Action:` codes,
  falling back to phrasing heuristics, defaulting to `"hard"` (the safe
  direction) only when neither signal is present; `inboxPollingCron.ts`
  now only permanently suppresses on a **hard** bounce, not a soft one. (2)
  A hard bounce, complaint, or unsubscribe never actually stopped a
  sequence enrollment (spec Phase 8 requires it) — `sequence_enrollments`
  already had unused `stopped_bounced`/`stopped_unsubscribed` values in its
  schema and in `campaign_attribution`'s own reporting query, but no code
  path ever set them; a suppressed send just silently re-skipped the same
  step every 15-minute tick forever. `advanceSequences.ts` now maps a
  permanent suppression reason to the matching terminal status
  (`stopped_bounced`/`stopped_unsubscribed`/new `stopped_complaint`
  [migration 761]/`stopped_manual`), leaving non-permanent reasons
  (`consent_required`, `country_not_allowed`) correctly un-stopped and
  retryable. Separately, **Phase 9** (`outreachRevenueAttribution.ts`,
  CRM/revenue attribution) was read in full this round and found already
  real and correct — no change needed. **Phase 11** (deployment) was
  completed: `api`/`worker` were rebuilt and redeployed with these fixes
  and confirmed `healthy`; migration 761 applied cleanly against this
  machine's real local Postgres. Verification: `apps/api` full suite 2609
  passed/0 failed (254 files), `apps/worker` full suite 233 passed/0
  failed (30 files), including new tests for DSN-code and phrase-based
  severity detection and for each stop-status mapping. Full writeup in
  `docs/OUTREACH_PRODUCTION_READINESS.md`'s "Session update, 2026-12-02"
  section. The two environment blockers in the bullet below (SMTP IP
  allowlist, no IMAP credentials) are unchanged by this pass — this was a
  code-only hardening round, not a new live-send attempt.
- **Update (2026-12-02), "Generate from my Growth Journey" sequence redesign:** the
  manual 7-field sequence-creation form (Objective/Target ICP/Tone/Steps/Duration/
  Channels/Offer-CTA) is no longer the default path. A new
  `sequenceAutoConfig.ts` module gathers real, already-persisted Stage 1-6 + CRM/
  outreach-history data and deterministically derives all 7 settings (tone via the
  existing `buildBrandVoiceProfile`, channel availability via real `instanceof`
  provider checks against `NotConfiguredEmailProvider`/`NotConfiguredWhatsAppCloudApiProvider`
  so only genuinely configured/reachable channels are ever selected), then calls the
  existing `generateSequenceProposal` LLM structure-generator unchanged — no
  duplicated generation logic. A new `POST /sequences/generate-from-growth-journey`
  route creates a **draft-only** sequence (no auto-send, no auto-enrollment), writes a
  `sequence.generated_from_growth_journey` audit event, and returns which context
  sources were actually used plus honest missing-context warnings. The dashboard's
  `FollowUpSequencesPage.tsx` now defaults to a single "Generate from my Growth
  Journey" button (manual form demoted to a secondary tab; advanced per-field
  overrides are available but collapsed, never shown as a prerequisite), followed by
  a preview with context-source badges, warnings, and explicit Review/Regenerate/
  Approve steps before enrollment. 11 new tests (`sequenceAutoConfig.test.ts`,
  `sequencesGenerateFromGrowthJourneyRoute.test.ts`), full apps/api/apps/dashboard
  regression clean, `tsc` clean. **Live-validated** against two real tenants — one
  with an approved ICP and real prospect data (real Gemini call, non-fallback
  generation) and one with nothing configured (honest missing-context warnings
  surfaced, no fabrication); a cross-tenant ICP-override attempt was correctly
  rejected (400); zero outreach was sent as a side effect of generation in either
  case. This does not change any of the send/ledger/approval-gate findings below,
  which remain unaffected — it only changes how a draft sequence's settings are
  initially populated.
- **Solid — confirmed fixed and live (prior rounds, re-confirmed this round):** the 5
  `SMTP_*` environment variables are present and non-empty in both running api/worker
  containers. The cross-tenant scheduler-discovery RLS bug remains fixed and live.
  `communication_events.event_type`'s real CHECK constraint
  (`message_attempted`/`provider_accepted`/`delivered`/`opened`/`failed`/`bounced`/
  `complaint`), real row-locking, the exponential-backoff circuit breaker, and
  qualification/suppression gating all re-verified unweakened by any of the three
  phases built since the last assessment.
- **Phase 1 ("Outreach foundation"):** real IMAP mailbox provider
  (`imapMailboxProvider.ts`), bounce/reply heuristic classifier
  (`bounceClassification.ts`), and a real 5-minute recurring poller
  (`inboxPollingCron.ts`, migration 756) — unchanged from the prior round's writeup,
  re-confirmed still live and correct this round.
- **Phase 2a ("AI Outreach Strategist & Personalization"), NEW:**
  `outreachStrategist.ts` (channel/cadence/timing strategy from real signals, never
  calls a send function — confirmed by import-level read) and
  `aiMessagePersonalization.ts` (a real LLM call tried first by
  `sequenceDrafts.ts`, falling back to the existing deterministic template on any
  non-`"ok"` status) — **live-verified this round**, not just unit-tested: this
  round's consolidated end-to-end fixture got back `"generationMethod":
  "ai_personalized"` from a real `prepare-draft` call, meaning a real configured LLM
  provider actually ran and its output passed grounding/validation. Both modules
  confirmed, by full code read, to have no import of any send function — they feed
  the same pre-existing `message_drafts` approval pipeline, never a shortcut.
- **Phase 3 ("Reply intent depth, meetings, revenue attribution"), NEW:**
  `classifyReply.ts`'s `classifyReplyIntent` adds a new, independent 10-category
  `intent` field (migration 757) alongside the **untouched** legacy 5-value
  `classification` column — live-verified this round: one real test reply classified
  as legacy `"interested"` **and** new `"meeting_request"` simultaneously, in the same
  row. A `meeting_request` intent creates a real `meetings` row
  (`status='requested'`), a real `crm_tasks` row, and a real `follow_up_tasks` row —
  all three confirmed live this round. `outreachRevenueAttribution.ts` composes
  `communication_events → lead_replies → meetings → deals → customers` into an honest
  funnel with a documented "meetings booked excludes `status='requested'`" rule — this
  round's live fixture produced exactly `positiveReplies: 1, meetingsBooked: 0` from
  the real endpoint, proving the distinction is real behavior, not just a comment.
- **Phase 4 ("A/B testing + AI Outreach Advisor"), NEW:** 5 new `growthAdvisor.ts`
  rules (outreach-specific: campaign meeting conversion, negative-intent reply share,
  overdue follow-up tasks, cooling positive-intent replies, unscheduled meeting
  requests) and real A/B subject-line testing wired into `advanceSequences.ts`'s
  actual send path (migration 758, `sequence_steps.subject_override`, a new worker
  job `outreachExperimentConversionSync.ts` correlating replies back to experiment
  variants). **Live-verified this round, with a caveat the next bullet explains in
  full:** this round's fixture created a real running `email_subject` experiment, and
  the real `advanceDueEnrollments()` send attempt wrote a real `experiment_exposures`
  row with a stably-hashed variant assignment **before** attempting the (credential-
  blocked, see below) send — proving the A/B assignment genuinely runs on the real
  send path. After the fixture's meeting was aged past its 24-hour threshold, a real
  `growth-advisor/run` correctly fired the new `unscheduled_meeting_requests_need_
  attention` rule, referencing the exact real meeting id.
- **A genuine cross-phase integration gap, found and (independently) resolved during
  this verification window:** at the start of this consolidated pass, Phase 4's five
  new rules were fully implemented but their *registration* into the engine's active
  `GROWTH_ADVISOR_RULES`/`RULE_METADATA` arrays existed only as an **uncommitted**
  working-tree edit — `git show HEAD:...growthAdvisor.ts` at that moment showed the
  rule functions defined but absent from both arrays, meaning a fresh clone of that
  commit would have silently never evaluated any of them, despite Phase 4's own
  "done" self-report and despite `growthAdvisor.test.ts` passing (its own integration
  assertion, `rulesEvaluated === 23`, was only true because the same uncommitted edit
  patched the test file too — the git-committed test still expected `18`). The
  currently-running api container already reflected the fix (its image was built from
  the live working tree, after the uncommitted edit, per this repo's `COPY . .`
  Dockerfile), so the live system was never actually broken — but the **git
  repository** was, for part of this session, inconsistent with Phase 4's claim. This
  was independently committed by a concurrent, unrelated process partway through this
  verification session (commit `2a2c6ec`); as of current `HEAD` it is fixed and
  confirmed consistent. Reported in full in `docs/OUTREACH_PRODUCTION_READINESS.md`
  §9.1 — exactly the class of bug a single phase's own unit tests cannot catch, and
  the reason a consolidated, skeptical pass across all four phases together was
  worth doing.
- **Still missing / credential-blocked (unchanged from the prior round — re-confirmed,
  not newly discovered):** no real IMAP test mailbox credentials exist in this
  environment (`IMAP_HOST`/`PORT`/`USER`/`PASS` all confirmed absent in both
  containers this round too). No real send has ever fully succeeded
  (`provider_accepted`) — this round's fresh, independent test send against the same
  Brevo relay reproduced the identical `525 5.7.1 Unauthorized IP address` rejection
  the prior round found, confirming it is a stable environment constraint, not a
  one-off.
- **Found but not fixed (pre-existing, unrelated to any of the four Stage 7 phases,
  surfaced as a side effect of building this round's test fixture):**
  `POST .../widget/test-submit` genuinely 500s with a real RLS violation
  (`apps/api/src/routes/projects.ts` ~line 304–320: `set_config(...,true)`/`SET LOCAL`
  is not wrapped in an explicit transaction together with `ingestLead()`'s own
  separate `INSERT`, so the tenant GUC reverts to `''` before the insert runs — the
  same empty-string-GUC class of bug migration 651 fixed project-wide for RLS
  *policies*, recurring here on the *caller* side). Not fixed per this round's
  explicit off-limits rule (no application code modified); the test fixture below was
  built around it instead.
- **Evidence:** a full, disposable, end-to-end fixture (`zzz-test-stage7-verify`) was
  driven entirely through real API endpoints chaining all four phases together on one
  real lead — enrollment → AI-personalized draft → human approval → real A/B-assigned
  send attempt → real reply classification → real meeting/task creation → correct
  revenue-attribution funnel inclusion → correct growth-advisor rule firing — then
  fully cleaned up (final count query: 0 rows remaining). Fresh regression this round:
  apps/api 246 files/2543 tests, apps/worker 30 files/225 tests, apps/dashboard 39
  files/336 tests, **0 failures across all three**, `tsc --noEmit` clean in all three.
  RLS re-confirmed live via an actual cross-tenant query attempt (blocked) against the
  real non-superuser `devlaunch_app` role. Full command-by-command trace in
  `docs/OUTREACH_PRODUCTION_READINESS.md`.
- **Before a real customer:** obtain real IMAP credentials for the sending mailbox and
  prove the poller against a real bounce and a real reply; resolve the SMTP provider's
  IP allowlist (or move to an allowlisted/production egress) to get a full
  `provider_accepted` send; decide whether a bounce should also stop active sequence
  enrollments (a deliberate, documented, narrow scope choice, not an oversight).
  Neither blocker is code-level — both are the same two environment-level gaps Phase 1
  alone already identified; this round's four-phase consolidation did not find any
  new blocker of that kind, only the one git-history gap above (now resolved).

### Stage 8 — Sales Conversion — **NEEDS IMPROVEMENT**

- **Solid — confirmed fixed and already working this round:** the stalled-deal cron's
  cross-tenant discovery bug is fixed and **independently re-verified to already be
  producing real output in the live worker process** — 7 real stalled deals now have
  exactly 7 corresponding `follow_up_tasks`, and the worker's own log shows the actual
  tick (`totalFollowUpsCreated:7`), not just a code-reachability check.
- **Genuinely implemented:** deal/pipeline CRUD, the full 9-stage Kanban (matches the
  documented spec exactly), lead scoring confirmed genuinely deterministic rubric
  arithmetic (zero LLM references found in the scoring path), meetings, CRM tasks.
- **Partially implemented:** lead scoring is wired into many real call sites but
  `lead_scores` has **zero rows** — implemented and reachable, but unexercised with real
  usage. "Unrestricted stage transitions" remains a deliberate, documented product
  choice (only terminal-stage reopening is blocked) — a real gap if sales-process
  enforcement matters to a given customer, not a bug.
- **Evidence:** live role-simulation proof of the cron fix, `follow_up_tasks` grouped by
  `trigger_reason` matching stalled-deal count 7-for-7, full read of
  `leadScoring.ts`/`salesPipeline.ts`.
- **Before a real customer:** get real usage into lead scoring to validate it under real
  data; decide whether stage-transition guardrails are needed for this customer's
  process.

### Stage 9 — Growth Analytics & Optimization — **GOOD**

- **Solid:** clean composition with zero duplicated extraction logic; every column
  referenced by the growth-intelligence-report, growth-advisor, and revenue-intelligence
  code paths was checked against the live schema — **zero broken/stale references
  found**. Three independent hand-verification passes (growth-analysis facts, ICP/
  competitor counts, and a specific campaign's $24,000 revenue rollup) all matched the
  underlying DB exactly, including the exact dollar figure.
- **Genuinely implemented:** 18+ deterministic Growth Advisor rules, each with a
  documented minimum sample size; executive-summary LLM/fallback correctly gated
  (never spends a call on an empty project); `llmBudget.ts` wiring confirmed correct in
  both `growthIntelligenceSummary.ts` and `growthAssistant.ts` (via the shared agent
  runner, not bypassed).
- **Confirmed fixed this round (scheduler):** `find_enabled_report_schedules()` exists
  live and is proven correct via the same sibling-function role-simulation technique
  used elsewhere — but `report_schedules` has 0 rows in this environment, so the fix is
  proven correct but has never fired against real schedule data.
- **Missing:** no real primary LLM key configured anywhere in this deployment
  (`ANTHROPIC_API_KEY`/`OPENAI_API_KEY` both empty) — every AI path in this stage is
  currently running its deterministic fallback only; prompt-versioning still covers only
  1 of ~15 LLM call sites; the LLM-eval harness has never been run against a real
  provider; Growth Advisor refresh is manual-trigger only (no cron).
- **Needs improvement:** one campaign can show "0 qualified leads" next to "1 customer
  won, $24,000 revenue" because a lead can go straight from `new` to a won deal without
  ever being scored — each number is individually honest, but the combination reads as
  inconsistent; worth a UI note.
- **Evidence:** live `information_schema.columns` check across every referenced table,
  3 hand-verified numeric cross-checks, live container env length-check for both API
  keys (0 characters each, no values printed).
- **Before a real customer:** configure a real primary LLM provider key and actually run
  the eval harness against it; create one real schedule to prove the fix end to end;
  decide whether the advisor needs real scheduling.
- **Update (2026-12-03, Stage 9 navigation + Growth Experiments completion round):**
  this write-up previously assessed only `GrowthAnalyticsPage.tsx`/
  `growthRevenueAnalytics.ts` (revenue/CAC/ROI rollups, Growth Advisor, scheduled
  reports) and never covered the Growth Experiments A/B-testing engine at all, despite
  `journeyLogic.ts`'s stage 9 key being `growth_optimization` and its CTA routing
  straight to Growth Experiments (bypassing Growth Analytics entirely). Both gaps are
  fixed this round:
  - **Navigation:** stage 9's CTA now routes to a new `GrowthOptimizationOverviewPage`
    (`/growth-optimization`) showing the same real revenue/funnel rollup numbers, with
    Growth Analytics, Growth Experiments, and Growth Advisor linked from it as features
    — a customer no longer lands on an A/B-testing tool before seeing whether they have
    anything worth testing.
  - **Growth Experiments backend engine (pre-existing, audited not rebuilt):** the
    deterministic per-visitor hash assignment (`experimentEngine.ts`'s
    `hashToUnitInterval`/`assignVariant`), the real two-proportion z-test, the
    never-significant-below-minimum-sample-size guarantee, and the approval-gated
    winner application (drafts a `growth_experiment_actions` + `approvals` row, applied
    only by `apps/worker`'s `experimentActionExecutor.ts` after a human decision) were
    all confirmed correct and left unchanged. Two small, additive gaps were closed: a
    `planned_duration_days` column (migration 764, display-only — nothing auto-stops an
    experiment) and a `form` target-entity live-apply branch (updates the project's own
    `widget_qualifying_question`/`widget_thank_you_message`, since a project has exactly
    one website lead-capture form, not a separate forms table) — both now covered by new
    tests in `experimentEngine.test.ts`.
  - **Growth Experiments dashboard UI:** `GrowthExperimentsPage.tsx` previously had no
    create/start/stop UI at all — its empty state read "Create one from the API
    (POST .../growth-experiments)". It now has a real 5-step Create Experiment workflow
    (type → entity → variants → metric/sample-size/duration → review), Start/Stop
    actions (PATCH status), a draft/active/completed split, and per-variant absolute and
    relative conversion-rate differences plus sample-size progress alongside the
    existing evaluate/apply-winner actions. New route tests
    (`growthExperiments.routes.test.ts`, `publicExperiments.test.ts`) and a worker job
    test (`experimentActionExecutor.test.ts`) were added — none of these three had any
    test coverage before this round despite being in production. Full suites: apps/api
    2670/2670 (+19 skipped), apps/worker 240/240, dashboard 353/353, all `tsc` clean.
  - **Known limitation, stated plainly:** nothing in this round auto-instruments a
    rendered landing page or the embed widget to call the public
    `assign`/`convert` beacons — a customer running a `landing_page`/`cta`/`form`
    experiment still needs to wire that call into their own page/site themselves (the
    public endpoints are tenant-isolated and tested, but nothing calls them
    automatically). `email_subject` experiments are the one type with fully automatic
    real-world data flow today (via `advanceSequences.ts` at send time and
    `outreachExperimentConversionSync.ts` for conversions). This was judged out of scope
    for this round (a live-page-instrumentation feature, not a dashboard/navigation
    fix) but should be flagged to a customer before they rely on landing-page/CTA/form
    experiment results reflecting real traffic.

---

## Report D — Cross-stage connectivity

| Connection | Condition | Actual issue | Required improvement |
|---|---|---|---|
| 1 → 2 | Working | Business profile data genuinely grounds Stage 2's AI/ICP generation context | None critical |
| 2 → 3 | Working | Stage 2's own `website_url` authorizes Stage 3's ingestion origin (migration 733 closed a real gap here) | None critical |
| 3 → 4 | Partial | Visitor data feeds `audienceSegments.ts`'s visitor-stage computations, but there is no real traffic yet to prove this live, and ICP generation itself doesn't consume visitor data | Validate once Stage 3 has real traffic |
| 4 → 5 | Working (now, post-fix) | `discoveryStrategyGenerator.ts` correctly reads the single approved ICP — reliable now that the approved-ICP ambiguity is fixed | None critical |
| 5 → 6 | **Fixed (2026-12-03)** | `promoteOrganizationToLead` now calls `checkLeadQualificationGate` and routes the insert through `ingestLead()` — `lead_captured` fires for discovery-sourced leads like every other source. See `docs/PROSPECT_DISCOVERY_PRODUCTION_READINESS.md` | None critical; re-verify live once migrations are applied |
| 6 → 7 | Working | `send_sequence_email`'s workflow action genuinely reuses the same sequence-advancement engine Stage 7 itself uses — confirmed not a duplicate implementation | None critical |
| 7 → 8 | Partial | `update_lead_stage` workflow action is real and wired (Stage 7 → Stage 8 lead-stage updates work); but a reply only creates a human-review task — nothing auto-advances a deal/lead stage from a reply | Decide if auto-advancement is wanted; document if not |
| 8 → 9 | Working | Revenue/CAC/conversion rollups in Stage 9 are real, hand-verified against Stage 8's own `deals`/`customers` tables to the exact dollar | None critical |

**Does the system behave as ONE integrated Growth OS, or nine independent modules?**
Mostly the former — cross-stage data flow is real and mostly non-duplicated (shared
engines for sequence-sending, shared qualification gate, shared revenue computation).
The one genuine architectural break is the 5→6 handoff, where a parallel, un-gated
insert path exists alongside the "real" shared lead-ingestion pipeline every other
source correctly uses.

---

## Report E — Core foundation gaps

**Database and data-model problems**
- A recurring pattern of **migration-file-vs-live-database drift**: the live Postgres
  instance has correct, NULLIF-wrapped RLS policies for several tables
  (`site_visitors`/`site_sessions`/`site_pageviews`/`site_events`, and — per migration
  651's blanket sweep — `competitors`/`icp_profiles`/`growth_analyses`/
  `growth_recommendations`), but the committed migration files for those tables still
  show the older, pre-fix text. This is not a live vulnerability today, but it is a real
  regression risk on any fresh environment built strictly from migrations.
- `icp_profiles` still lacks a DB-level `(project_id, name)` uniqueness constraint
  (app-level check only).

**Tenant isolation and security**
- The core pattern is sound: the real application role (`devlaunch_app`) is confirmed,
  independently, multiple times this round, to be non-superuser and non-RLS-bypassing.
  One audit pass raised a contested claim to the contrary (likely from checking the
  wrong role); this should get a quick, final confirmatory check but is not treated as a
  live risk given the weight of independent evidence.
- SSRF protection (`ssrfGuard.ts`) is comprehensive and consistently wired into every
  outbound-crawl code path — a genuine strength, not a gap.

**Event and background-job architecture**
- The single most significant structural finding of this audit: **5 of 5 worker-side
  cron schedulers** silently found zero cross-tenant work due to a false RLS-bypass
  assumption, now fixed via migration 748's `SECURITY DEFINER` functions and
  independently re-verified live multiple times. This was the platform's biggest hidden
  reliability gap, and it is now closed.
- `workflow_definitions` is entirely empty (0 rows) — the fixed workflow-trigger cron
  has nothing to exercise yet in this environment.

**Integration architecture**
- Postiz and Chatwoot have genuine, real HTTP client code against real provider API
  shapes, but neither container is actually running/reachable in this environment —
  "connected" status in the `integrations` table does not reflect current reachability.
- SMTP is now genuinely configured and live (confirmed via container inspection), but
  has zero live-fire evidence (`communication_events` has 0 rows ever) and no bounce
  webhook.

**AI reliability and cost control**
- The budget/fallback mechanism (`llmBudget.ts`) is consistently and correctly applied
  everywhere an LLM is called — a genuine strength.
- Only Gemini has a real key in this environment; Anthropic and OpenAI are both empty.
  Prompt-versioning covers 1 of ~15 call sites. The LLM-eval harness has never been run
  against a real provider.

**Observability and error handling**
- Generally strong: `audit_events` rows on most meaningful actions, consistent
  `logger.error`/`warn` calls at failure boundaries, a well-used graceful-degradation
  pattern (`runOptional`/SAVEPOINT) that prevents a missing table from ever 500ing an
  entire report.
- Specific gaps: no audit event on `icp_profiles` `PATCH`; no audit on sequence pause/
  resume/archive/duplicate.

**Testing and deployment reliability**
- No CI pipeline exists anywhere in this repo (no `.github/workflows`, nothing else
  found) — tests only run if a developer invokes them locally.
- The overwhelming majority of tests are mocked-DB unit tests; genuine real-Postgres
  integration tests are rare but do exist and are valuable where present
  (`journeyStages.test.ts`). `integrationTenantIsolation.test.ts` partially skips because
  its own default test-harness connection uses a superuser role — a test-harness
  problem, separate from the production role's correctness.

---

## Report F — Prioritized improvement roadmap

### P0 — Critical foundation and production blockers

1. **Gate lead promotion on qualification status (Stage 5).**
   Problem: `promoteOrganizationToLead` never checks `qualified_leads` and bypasses
   `leadIngestion.ts`. Root cause: promotion was built before the qualification gate
   existed and was never retrofitted. Change: require `qualified_leads.status IN
   ('qualified','promoted')` before promotion (or require an explicit override reason),
   and route the resulting insert through `leadIngestion.ts` (or explicitly call
   `emitWorkflowEvent(..., "lead_captured", ...)`). Files: `apps/api/src/routes/
   discovery.ts` (`promoteOrganizationToLead`), `apps/api/src/lib/leadIngestion.ts`.
   Dependencies: none. Acceptance: a fresh `new`-status org cannot be promoted without a
   qualifying `qualified_leads` row; a promoted lead fires `lead_captured`. Test: extend
   `discovery.test.ts`/`leadIngestion.test.ts` with a case asserting the block and the
   event emission.

2. **Commit the missing RLS migrations for the drifted tables (Stages 2, 3).**
   Problem: live DB has correct NULLIF-wrapped policies for `site_visitors`/
   `site_sessions`/`site_pageviews`/`site_events` and (via migration 651) `competitors`/
   `icp_profiles`/`growth_analyses`/`growth_recommendations`, but the committed migration
   files for these tables still show the old text. Root cause: migration 651's live
   sweep never rewrote the historical files it patched. Change: a new migration that
   rewrites these policies to the NULLIF-wrapped form directly, matching what's live.
   Files: new migration in `packages/db/migrations/`. Dependencies: none. Acceptance: a
   from-scratch `docker compose up` + migrate produces identical live policy text to
   today's. Test: run migrations against a clean DB and query `pg_policies`.

3. **Stand up or correctly reconfigure Postiz/Chatwoot before Stage 6 is relied on.**
   Problem: both containers are unreachable from the api container in this environment;
   `integrations` rows claim "connected" falsely. Change: start the respective
   compose profiles or correct `config.baseUrl`, then run one real publish/send to
   confirm. Files: `docker-compose.postiz.yml`, `docker-compose.chatwoot.yml`.
   Dependencies: the already-written migrations 752/753 must be applied first.
   Acceptance: a real `queued → published` transition is observed. Test: manual
   end-to-end run, plus `postizIntegration.test.ts`/`chatwootIntegration.test.ts`.

4. **Materially improve Stage 5's decision-maker discovery yield.**
   Problem: 2.4% hit rate constrains the entire strict-qualification funnel regardless
   of how good the gate logic is. Root cause: provider waterfall/search terms are too
   narrow or a credential/config gap exists upstream. Change: investigate
   `decisionMakerIdentification.ts`'s upstream provider calls; consider widening title
   search terms, confirming Apollo/Hunter credentials resolve per-tenant correctly.
   Files: `apps/api/src/lib/decisionMakerIdentification.ts`, provider clients.
   Dependencies: none. Acceptance: hit rate materially above today's 2.4% against the
   same live dataset. Test: re-run the same qualification-rate measurement.

5. **Produce first-ever live-fire evidence for the Stage 7 email pipeline.**
   Problem: `communication_events` has zero rows system-wide despite the SMTP fix now
   being live. Change: trigger one real sequence send against a real test address and
   confirm `message_attempted`/`provider_accepted` rows appear. Files: none (config/
   data verification only). Dependencies: SMTP already fixed. Acceptance: at least one
   real row in `communication_events` of each expected type. Test: manual, plus
   `communicationEvents.test.ts` already covers the logic.

### P1 — Important core improvements

1. Add an SMTP bounce/complaint webhook so a real hard bounce is ever recorded
   (Stage 7). Files: new route alongside `whatsappWebhooks.ts`'s pattern.
2. Wire a live reply-ingestion channel (IMAP poll or ESP inbound webhook) to replace
   manual paste-in (Stage 7). Files: `apps/api/src/routes/replies.ts`.
3. Unify the three divergent "which ICP is approved" queries into one shared helper
   (Stage 4). Files: `discoveryAutomation.ts`, `explainableScoring.ts`, `competitors.ts`.
4. Align `journeyStages.ts`'s ICP completion signal with `status='approved'` instead of
   `is_primary` (Stage 4). Files: `apps/api/src/lib/journeyStages.ts`.
5. Add a real terminal "sent"/"published" state to `campaigns.status` and wire
   execution evidence once migration 753 is applied (Stage 6).
6. Get real usage into Stage 8's lead-scoring pipeline to validate it isn't just
   theoretically wired.
7. Configure a real primary LLM provider (Anthropic or OpenAI) and actually run the
   eval harness and the currently-`.skip`'d real-API tests against it (Stages 2, 4, 9).
8. Create at least one real `report_schedules` row to prove the Stage 9 scheduler fix
   end to end, not just via mocked tests.
9. Resolve the `organization_verification_evidence` zero-rows discrepancy against 75
   real verification attempts (Stage 5) — confirm whether the write path is broken or
   simply unexercised since the table shipped.
10. Add a CI pipeline so the existing test suites run automatically on every change.

### P2 — Enhancements

1. Expand prompt-versioning beyond its current single call site.
2. Add audit logging to `icp_profiles` `PATCH` and to sequence pause/resume/archive/
   duplicate transitions.
3. Broaden Stage 3's bot detection beyond named-crawler UA substrings.
4. Add `GROK_API_KEY`/`GROK_MODEL` to the docker-compose allowlist for completeness
   (currently masked by Gemini being the active provider).
5. Add a DB-level `(project_id, name)` uniqueness constraint on `icp_profiles`.
6. Add a UI note for the "0 qualified leads next to real revenue" display case in
   Stage 9's revenue-intelligence view.
7. Wire or formally retire the new official-directory connectors (AISHE etc.) in
   Stage 5 — currently real, tested, and completely unused in production.

---

## Report G — What should NOT be built now

- **No new discovery connector types** until the existing decision-maker yield (2.4%)
  is fixed — more sources won't help a funnel that's bottlenecked downstream of
  discovery itself.
- **No new campaign/channel integrations** until Postiz/Chatwoot (already built) are
  actually reachable and proven with one real end-to-end publish.
- **No additional LLM-powered narration features** until a real primary provider key,
  prompt-versioning, and the eval harness are in place — adding more AI surface area
  on top of an unvalidated AI foundation compounds the same risk.
- **No new dashboard pages or widgets** until the two NOT PRODUCTION READY stages
  (Visitor Analytics, Prospect Discovery) and the migration-drift issues are resolved —
  more surface area on an unvalidated core doesn't help a pilot customer.
- **No stricter stage-transition state machine for Sales Conversion.** The current
  "only terminal stage is protected, everything else is intentionally open" design is a
  deliberate, reasonable choice documented in the code itself, not a bug calling for a
  rebuild — revisit only if a specific customer's sales process genuinely requires
  enforced ordering.

---

## Answers to the five closing questions

1. **Which stages have a SOLID core foundation?** None reach the strictest "no major
   gaps at all" bar today, but Business Setup, Market Intelligence, ICP, and Growth
   Analytics are all GOOD — close, with well-understood, scoped remaining work.
2. **Which stages only need polishing?** Business Setup, Market Intelligence, ICP,
   Growth Analytics.
3. **Which stages need meaningful core improvements?** Marketing & Engagement,
   Outreach, Sales Conversion — each has its biggest structural bug already fixed this
   round, but each still needs real-world exercise (real sends, real published content,
   real scored leads) before the fixes can be called proven.
4. **Which stages have fundamental problems?** Visitor Analytics (no real-world
   evidence at all) and Prospect Discovery (qualification gate bypassed at the one
   boundary that matters).
5. **What is the minimum work required to make the entire nine-stage system reliable
   for one real customer?** The five P0 items above: gate lead promotion on
   qualification, commit the drifted RLS migrations, make Postiz/Chatwoot genuinely
   reachable, meaningfully improve decision-maker discovery yield, and produce real
   live-fire evidence that a Stage 7 email actually sends. Everything else in P1/P2 is
   real but not launch-blocking for a single pilot customer.
