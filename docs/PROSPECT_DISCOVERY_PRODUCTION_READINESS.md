# Stage 5 — Prospect Discovery: Production Readiness

Status as of 2026-12-03. This is an implementation report (not a read-only audit) against
the findings in `docs/NINE_STAGE_FULL_ASSESSMENT.md`'s Stage 5 section, which already
represented a thorough Phase 1 inspection — this round reconciled those findings against
the current code, fixed the P0 and two concrete P1-adjacent bugs, and documents what's
still open.

## Revised classification: **NEEDS IMPROVEMENT** (up from NOT PRODUCTION READY)

Not yet **PRODUCTION READY FOR CONTROLLED PILOT** — see Remaining blockers below. The
finding that originally justified "NOT PRODUCTION READY" (qualification gate bypassed at
the actual CRM-visibility boundary) is fixed; a second, independently-discovered P0
(§8b — a directory/listing domain, e.g. Yelp, being trusted as an organization's own
identity, letting a directory employee pass as a "decision-maker") is now also fixed, with
live evidence. Several real, smaller gaps remain (§7, §8b's own "Remaining limitations").

## 1. Architecture (unchanged, confirmed accurate)

ICP selection → discovery strategy → source selection → company discovery → candidate
classification → company verification → decision-maker discovery → contact verification
→ contact correspondence evidence → qualification evaluation → prospect review/promotion
→ unified lead ingestion → Marketing/Outreach integration.

Manual discovery (`discoveryRun.ts`'s `runDiscoveryWaterfall`/`persistDiscoveryResult`) and
weekly automated discovery (`apps/worker/src/cron/weeklyDiscoveryCron.ts`) already share
this one pipeline — confirmed by reading both call sites; no second pipeline was found or
created.

## 2. Qualification definition (unchanged, confirmed correctly implemented)

A qualified prospect requires ALL THREE, enforced by the single shared evaluator
`apps/api/src/lib/leadQualification.ts`:
1. Verified company (`source_confidence = 'verified'` AND a real domain).
2. Relevant decision-maker (`decision_maker_cache` status `'found'`, at least one
   candidate surviving the relevance filter).
3. Usable verified contact (a `discovered_contacts` row `verification_status='verified'`
   with a real email/phone, OR a decision-maker candidate itself `sourceConfidence='verified'`
   with an email/phone).

## 3. P0 fix — qualification gate enforcement at every entry point

**Before:** `promoteOrganizationToLead` (`apps/api/src/routes/discovery.ts`) performed a raw
`INSERT INTO leads` with zero reference to `qualified_leads` — an organization in status
`'new'` (never evaluated, or evaluated and disqualified) could be promoted to a real,
CRM-visible lead. The insert also bypassed `leadIngestion.ts` entirely, so `lead_captured`
never fired, `usage_events` never counted it, Chatwoot sync never ran, and no
event-driven marketing-automation workflow could ever trigger from a discovery-sourced
lead (the 5→6 cross-stage break in the prior assessment's Report D).

**After:**
- `checkLeadQualificationGate(tenantDb, tenantId, { discoveredOrganizationId })` — the
  exact same evaluator already enforced at sequence enrollment/send-time — is called
  first. A `gated && !qualified` result throws 400 with the specific failed reasons,
  before any lead row exists.
- The actual insert is now `ingestLead({ ..., source: "discovery" })`, the same shared
  path every other lead source uses.
- `discovered_organizations.status = 'researched'`, the `lead.promoted_from_discovery`
  audit event, and the `qualified_leads` promotion UPDATE are all unchanged (still real,
  still correct).
- Applies to both the single-item `POST .../promote-to-lead` route and the
  `POST .../bulk-promote` route, since the bulk route reuses the exact same
  `promoteOrganizationToLead` function in a loop — there is no second, parallel
  promotion path to separately patch.

No client-supplied "qualified" flag is ever trusted — the check re-queries
`qualified_leads` from the database on every call.

Files changed: `apps/api/src/routes/discovery.ts`, `apps/api/test/discovery.test.ts`.

## 4. Decision-maker discovery yield — a confirmed, fixed internal bug

**Finding:** `decisionMakerIdentification.ts`'s own `AUTHORITY_TOKENS` set (used by
`classifyDecisionMakerRole` as a *second* corroborating signal) already treated `dean`,
`principal`, `chairman`, `chairperson`, `registrar`, and `provost` as decision-maker-grade
language. But `DEFAULT_ICP_DECISION_MAKER_TITLES` — the list `filterRelevantCandidates`/
`withRelevanceFilter` actually uses to decide whether a candidate is even relevant enough
to reach classification at all — never included any of them, nor the spec's own named
"Admissions Head"/"Head of Partnerships" roles. A real Hunter/Apollo-returned contact
titled exactly "Principal" or "Registrar" scored 0 against every target role and was
silently dropped by the relevance filter *before* the classifier (which already knew
better) ever saw it. This is a genuine, self-inconsistent code bug — not a provider
credential or data-sparsity limitation — and is exactly the kind of fix the spec asks to
prioritize over adding new providers.

**Fix:** added the missing titles to `DEFAULT_ICP_DECISION_MAKER_TITLES`
(`decisionMakerIdentification.ts`) and to `DEFAULT_DECISION_MAKER_TITLES`
(`apolloDecisionMakerProvider.ts`, so Apollo's own search query asks for these roles too,
not just the post-hoc filter). Regression test added proving a Principal/Registrar/Dean/
Chairman/Admissions-Head/Head-of-Partnerships candidate now survives
`filterRelevantCandidates` while an unrelated title (front-desk receptionist) still
doesn't.

**What this does NOT fix:** provider configuration. In this environment, only
`HUNTER_API_KEY` is set (Apollo/Clearbit/People Data Labs keys are empty) — confirmed by
checking `.env` key lengths, not values. `buildDecisionMakerWaterfallForTenant`
(`decisionMakerProvider.ts`) already correctly composes Hunter → Clearbit → Apollo → PDL →
honest-stub, each independently falling back to its own `NotConfigured*` stub, so this is
not a code gap — it's a real configuration limitation of this specific environment.
Materially moving the yield number requires either a real Apollo/Clearbit credential, or
accepting Hunter-only coverage (which is domain-based email discovery, weaker at
confirming job titles for small/niche organizations than a dedicated people-search API).

Files changed: `apps/api/src/lib/decisionMakerIdentification.ts`,
`apps/api/src/lib/apolloDecisionMakerProvider.ts`,
`apps/api/test/decisionMakerIdentification.test.ts`.

## 5. `organization_verification_evidence` zero-rows discrepancy — root cause found and fixed

**Finding:** every branch of `verifyOrganizationWebsite`
(`apps/worker/src/agents/companyVerification.ts`) calls `recordEvidence` — except one: the
"crawl ran but found zero accessible pages" branch (every candidate URL skipped or
unreachable). This is the single most common real-world outcome when Crawl4AI is
reachable but the target site itself isn't (dead domain, aggressive bot-blocking, a
parked page), or when Crawl4AI's own container isn't actually up despite
`CRAWL4AI_BASE_URL` being configured in `.env` (the same "env var set, container not
running" pattern independently confirmed for Postiz/Chatwoot in
`docs/STAGE_6_7_GAP_REPORT.md`). If most or all of the 75 reported verification attempts
hit exactly this branch, it fully explains 0 evidence rows against real attempts that did
genuinely update `discovered_organizations.verification_state`.

**Fix:** this branch now calls `recordEvidence` with `evidence_type='official_site_crawl'`,
`verification_result='failed_attempt'`, recording the skip reasons — consistent with
every other outcome in the function. Regression test added asserting exactly one evidence
row is written for this case.

Files changed: `apps/worker/src/agents/companyVerification.ts`,
`apps/worker/test/companyVerification.test.ts`.

## 6. Testing performed this round

- `apps/api` full suite: 240 files / 2484 tests passing, 0 regressions, `tsc --noEmit` clean.
- `apps/worker` full suite: 28 files / 214 tests passing, 0 regressions, `tsc --noEmit` clean.
- New/extended tests: `discovery.test.ts` (P0 gate-block + successful-ingestion-routing
  cases, both single and bulk promote paths unaffected elsewhere),
  `decisionMakerIdentification.test.ts` (new title coverage + a negative control),
  `companyVerification.test.ts` (evidence-row assertion on the fixed branch).
- Not run this round (see Remaining blockers): a live controlled discovery run against a
  real provider/ICP, adversarial qualification matrix (spec section 15), dedup/concurrency
  integration tests, cron-downgrade audit trail test.

## 7. Remaining blockers (honest, not closed this round)

- **Cron downgrade auditing (spec section 11):** not investigated this round. The prior
  assessment flagged a cron path that can move an organization to `needs_review` without
  a recorded stage-execution entry — still open.
- **Deduplication hardening (section 9):** existing dedup (`dedup.ts`,
  `findPossibleDuplicateOrganization`) was read but not changed or stress-tested this
  round.
- **Email/phone verification tiering (section 6):** not reviewed this round beyond what
  the qualification gate already consumes.
- **Contact correspondence evidence (section 7):** `contact_correspondence_evidence` was
  located but not inspected in depth this round.
- **Live controlled discovery run (section 16):** not performed — this environment has no
  confirmed-reachable Crawl4AI/Apollo/Clearbit/PDL endpoints to run one meaningfully
  against; Hunter is the one configured real provider.
- **Deployment (section 17):** none of this round's fixes have been deployed, migrations
  applied, or containers rebuilt — this was a code-level fix-and-test round only.
- **AISHE/official-directory connectors:** confirmed still real, tested, and unused in
  production (matches prior assessment) — intentionally not wired this round, per the
  spec's own instruction not to pretend a connector is operational without a real,
  legally-permitted data source.

## 8a. Deployment and live validation (2026-12-02, this round)

Deployed to the local docker-compose stack (`devlaunch-api-1`, `devlaunch-worker-1`,
real Postgres/Redis/Crawl4AI containers, not a mock):

- `docker compose build api worker` — clean build.
- `docker compose up -d migrate` — **migration 753 failed on first attempt**: its
  `CREATE OR REPLACE VIEW campaign_attribution` tried to insert `c.project_id` as the
  view's 2nd column, but the version of `campaign_attribution` actually live in this
  database (applied under 276, before `project_id` existed) does not have that column —
  Postgres refuses `CREATE OR REPLACE VIEW` when it isn't a pure append. This exact drift
  was already independently documented in `campaignAttribution.ts`'s own comment
  (it joins `campaigns.project_id` instead of selecting it from the view for this reason).
  Fixed by editing migration 753 (not yet applied anywhere, safe to edit) to stop
  reintroducing `project_id` into the view and only append the new post/landing-page
  columns — migration then applied cleanly (`Migrations complete!`, exit 0).
- `docker compose up -d --force-recreate api worker` — both containers came up
  `healthy`, clean startup logs, no errors.

**Live validation performed (real DB, real HTTP calls, dev-auth, no fabricated data):**

1. **Rejection path**: called `POST .../discovered-organizations/<id>/promote-to-lead`
   against a real previously-disqualified organization (`decision_maker_cache.status =
   'no_result'`). Got `400 bad_request`: *"This organization has not passed the required
   qualification checks ... A real decision-maker provider looked and found no relevant
   contacts at this organization."* Confirmed afterward: `discovered_organizations.status`
   unchanged (`'new'`), zero `leads` rows created. The gate blocks for real.
2. **Success path**: found one organization genuinely marked `qualified_leads.status =
   'qualified'` and still unpromoted, called the same route. Got `201`, a real `leads` row
   via `ingestLead()`, `audit_events` row (`lead.promoted_from_discovery`), and a real
   `usage_events` row (`event_type='lead_captured', metadata={"source":"discovery"}`)
   timestamped to the same second — confirms the shared ingestion path fires for real, not
   just in mocks. No `workflow_executions` fired, but confirmed this tenant/project has
   zero `workflow_definitions` rows configured — correct behavior, not a bug.
3. **Live controlled discovery run**: triggered a single real discovery source
   (`Tavily Search`, Austin-restaurants ICP) via the manual-trigger route. It made real
   external calls (Tavily search, Hunter.io domain search per candidate) and returned 5
   organizations found / 2 newly created / 3 already-known duplicates. Every
   Clearbit/PeopleDataLabs/Apollo attempt in the response correctly surfaced
   `"<provider> is not configured ... Refusing to fabricate a decision-maker contact"` —
   the honest-stub convention holds under real traffic, not just in unit tests. Hunter
   itself returned real `no_result` for these small/independent restaurant domains (not
   fabricated hits).
4. **Re-triggering a second full weekly run** (to directly observe the
   `organization_verification_evidence` zero-accessible-page fix against Crawl4AI live)
   was blocked by the system's own (correct, pre-existing) dedup/rate-limit guard —
   `alreadyRunning: true`, returned this week's already-completed run instead of starting
   a new one. Did not force past this guard (forcing it would mean bypassing a real
   protection against uncontrolled bulk discovery, which the task explicitly says not to
   do). The evidence-write fix itself remains verified via its unit test and via
   confirming the live `crawl4ai` container is reachable and healthy — not via a second
   live end-to-end run this round.

**New finding surfaced by step 2 (not previously identified, real and concrete):**
the one "qualified" organization available to test promotion against was a Yelp listing
page ("Intero Restaurant - Austin, TX", `source_url` a `yelp.com/biz/...` URL). The
discovery pipeline took the *listing page's* domain (`yelp.com`) as the organization's own
`domain`/`normalized_domain`, marked it `source_confidence='verified'`, and Hunter's
domain-search against `yelp.com` returned a real Yelp employee ("Ryan Nemetz, Partner
Sales Manager," `rnemetz@yelp.com`) — correctly classified by this round's own
relevance/role logic as `influencer` (score 30, not a decision-maker match), but the
qualification gate's "relevant decision-maker found" condition accepts `influencer`-tier
candidates, not only `decision_maker`, so it passed. Net effect: a fully real, passing
`qualified_leads` row and a promoted lead where the "verified company" is actually a
third-party directory and the "decision-maker" is that directory's own sales employee, not
anyone at Intero Restaurant. `organization_verification_evidence` has **zero** rows for
this organization despite `company_verified=true` — i.e. "verified" here never went
through the crawl-evidence pipeline at all; it was satisfied by a weaker signal
upstream of it. This is a genuine company-identity-resolution gap distinct from (and more
fundamental than) anything fixed this round, and it directly undermines the "verified
company" leg of the three-condition gate for any organization whose discovery source was
a directory/review listing rather than the company's own site. Flagging as a new,
not-yet-fixed finding rather than silently leaving it in the live data.

## 8b. Company Identity Resolution & Qualification Integrity P0 (2026-12-02)

### Root cause

§8a's live finding traced to a deeper, specific root cause: `discovered_organizations.source_confidence` is set to `'verified'` **unconditionally** for every connector-sourced row (`discoveryRun.ts`'s `persistDiscoveryResult`, hardcoded) — it only ever meant "a real connector listed this organization", never "this domain was independently confirmed as the organization's own site." The qualification gate (`leadQualification.ts`'s `checkCompanyVerified`) treated it as the latter anyway. Separately, `checkDecisionMakerFound` only checked `contacts.length > 0`, never the `roleClassification.category` already being computed and stored alongside each contact — so an `influencer`-tier (or worse) candidate satisfied "relevant decision-maker found" exactly as well as a real `decision_maker`. Both gaps were made worse by a well-intentioned "never downgrade" cache guard (`lookupAndCacheDecisionMakers`) that, by protecting a previously-`'found'` result from a transient provider hiccup, also permanently protected a genuinely-contaminated historical result (the cached Yelp-employee contact) from ever being corrected by a later, fixed run.

Two upstream protections already existed and are real (not newly added): `sourceClassification.ts` (connector-time URL classification, stops a *new* directory URL from becoming an org's domain) and `MIN_RELEVANCE_SCORE = 60` in `decisionMakerIdentification.ts` (stops a *new* weak-title-match candidate from being cached as "found"). Neither protects a row created before they existed, and neither was ever consulted by the qualification gate itself — the gate trusted upstream state blindly. This P0 adds the missing defense-in-depth layer at the one place that actually decides whether a lead becomes real: the gate.

### Design correction

- **`checkCompanyVerified`** (`apps/api/src/lib/leadQualification.ts`) now requires, in addition to the existing checks: (1) the domain is not a known directory/listing/social-media host (`isKnownListingHost`, new shared export from `packages/agent-sdk/src/lib/sourceClassification.ts` — reuses the exact same `DIRECTORY_HOSTS`/`SOCIAL_HOSTS` lists discovery connectors already use, no duplicated list), and (2) `discovered_organizations.verification_state === 'verified'` (the real, evidence-backed state `companyVerification.ts`/Crawl4AI manages — previously never consulted by the gate at all).
- **`checkDecisionMakerFound`** now excludes any candidate whose email belongs to a listing/social host (`isListingHostContact`), and — when any candidate in the cache carries a `roleClassification` — requires at least one classified `decision_maker`-category candidate; `influencer`/`department_contact`/`unrelated_employee`/`unknown` alone no longer satisfy the requirement. A cache row with no classified contacts at all (pre-746-migration legacy shape) falls back to the original "any relevant candidate" behavior rather than being penalized for a data shape it predates.
- **`checkContactUsable`** applies the same listing-host exclusion to both the `discovered_contacts` and decision-maker-candidate paths.
- **`lookupAndCacheDecisionMakers`** (`discoveryRun.ts`): the never-downgrade guard no longer protects a previously-`'found'` cache row when that row's own cached contact is itself identity-contaminated (listing-host email) — a fresh, correctly-filtered (possibly empty) result now actually overwrites it, instead of the contamination being echoed back on every future lookup forever.
- **Remediation script** (`scripts/audit-discovery-identity-contamination.mjs`, new, reusable): scans every tenant's `discovered_organizations` for a listing-host domain and, for each one not already `needs_review`/`rejected`, moves `verification_state` to `'needs_review'` with a `rejection_reason`, writes one `organization_verification_evidence` row (`evidence_type='name_domain_match'`, `verification_result='contradicts'`, `confidence='high'`), and one `audit_events` row (`organization.identity_flagged_for_review`). It never touches `qualified_leads.status`, never edits/deletes a `leads` row, never rewrites `domain`/`name` — an already-promoted lead's CRM history is left exactly as it was; only the organization's own verification lifecycle is flagged, which is what stops it from being treated as verified *going forward*. Idempotent (a repeat run changes nothing for a row it already flagged).

### Migration details

**None.** No schema changes were needed — `verification_state` (with `'needs_review'` already a valid value) and `organization_verification_evidence` both already existed (741_create_organization_verification_evidence.sql, an earlier sprint). This is purely a code-level + one-time-data-remediation fix, consistent with "smallest safe architectural correction."

### Tests

New/extended, all passing:
- `packages/agent-sdk/test/sourceClassification.test.ts`: 4 new tests for `isKnownListingHost` (directory host, social host, genuine first-party domain, case/whitespace handling). Full package suite: 7 files / 80 tests passing.
- `apps/api/test/leadQualification.test.ts`: 8 new tests — contaminated-domain rejection (Yelp and Justdial/Google-Maps, not Yelp-specific), pending-verification rejection, directory-employee-contact rejection (the literal Ryan Nemetz/yelp.com case), influencer-tier-only rejection, decision_maker-tier acceptance (Principal, from the earlier title-list fix), legacy-no-classification fallback, listing-host discovered_contacts rejection. All 3 existing fixtures needing a `verification_state` field updated; all other existing assertions unchanged. File: 27/27 passing.
- `apps/api/test/discoveryRun.test.ts`: 1 new test proving the never-downgrade guard now overwrites a contaminated cached result instead of protecting it forever. File: 30/30 passing.
- Full regression: `apps/api` 246 files / 2543 tests passing (0 regressions), `apps/worker` 30 files / 225 tests passing (0 regressions), both `tsc --noEmit` clean.

### Live evidence (real DB, real containers, real HTTP — not simulated)

1. Rebuilt and redeployed `devlaunch-api-1`/`devlaunch-worker-1` from this fix; both came up `healthy`.
2. Re-ran the decision-maker lookup for the live "Intero Restaurant" organization (same one from §8a): **before this fix**, the cached result was `status: "found"`, Ryan Nemetz (`rnemetz@yelp.com`). **After this fix, same organization, same live Hunter call**: `"status":"no_result","contacts":[]` — the contaminated cache entry is gone, overwritten by a fresh, correctly-filtered result.
3. Ran `scripts/audit-discovery-identity-contamination.mjs --dry-run` then for real against the live database: scanned 41 real `discovered_organizations` rows with a domain, found 2 with a listing-host domain, flagged the 1 not already flagged (Intero) — confirmed via direct query: `verification_state` is now `'needs_review'`, one real `organization_verification_evidence` row was written (`name_domain_match` / `contradicts` / `high`), one real `audit_events` row was written (`organization.identity_flagged_for_review`). Re-ran the script immediately after: 0 rows flagged, 2 already flagged — confirmed idempotent.
4. Called `POST .../qualified-leads/evaluate` for Intero directly: the **persisted** result still reports `qualified: true` (unchanged) because this organization was already `'promoted'` before this fix and the pre-existing "never downgrade a promoted row" SQL guard correctly protects it from being silently reverted (exactly as the task's own rule requires — "do not automatically disqualify legitimate organizations without evidence" / preserve existing promoted CRM records). But the response's `evidence.lastReevaluationAttempt` shows this run's real, raw checks: `decisionMakerProvider: null, decisionMakerCandidateCount: 0` — proof the fresh check genuinely fails now, even though the persisted historical record is (correctly, deliberately) left alone.
5. No outreach of any kind was sent at any point in this validation — only read/evaluate/lookup calls were made (`decision-makers`, `discovery-automation/trigger`, `qualified-leads/evaluate`, the remediation script's own read+flag queries).

### Remaining limitations (honest)

- The already-`'promoted'` Intero lead remains in the CRM as a real `leads` row — this fix does not and should not silently delete or un-promote it; a human now has to decide what to do with it, which is exactly what the flagged `verification_state='needs_review'` + evidence + audit event make possible, not automatic.
- `isKnownListingHost`'s host list is a maintained denylist (same one `sourceClassification.ts` already used), not an exhaustive/dynamic one — a directory host not yet on the list would still slip through; this is a known, bounded limitation of a denylist approach, not unique to this fix.
- The decision-maker "organization association" check is email-domain-based only (is the contact's email a listing/social host) — it does not (and, without further evidence, safely cannot) verify that a non-listing-host email actually belongs to the *same* organization as a correctly-resolved domain; this is a real, narrower gap than the one this P0 closes, left open for a future round.
- A live test using a real, misconfigured provider credential that itself impersonates another organization (rather than a directory) was not attempted — out of scope for a "smallest safe correction" and not something this environment's configured providers (Hunter only) could exercise live anyway.

## 8. Final acceptance criteria — status against this round's work

| Criterion | Status |
|---|---|
| One pipeline serves manual + scheduled | Already true, confirmed |
| Approved ICP selection consistent | Not re-verified this round (prior assessment: fixed in migration 751) |
| Company identity evidence-backed | Unchanged; one evidence-recording gap fixed (§5) |
| Decision-maker role relevance evidence-backed | Fixed an internal inconsistency (§4) |
| Business contact verification meaningful | Not reviewed this round |
| Contact correspondence persisted | Not reviewed this round |
| All three qualification conditions enforced server-side | True (unchanged) |
| Every promotion path uses the strict gate | **Fixed this round** (§3) |
| Successful promotion uses unified lead ingestion | **Fixed this round** (§3) |
| `lead_captured` correctly emitted | **Fixed this round** (§3) |
| Duplicate/cross-tenant promotions prevented | Unchanged (tenant-scoped queries throughout) |
| Qualified prospects protected from weaker-evidence downgrades | Unchanged (prior sprint's never-downgrade guard, not touched this round) |
| Progress Center reconciles with persisted evidence | Not reviewed this round |
| Real provider execution demonstrated | Not performed this round |
| Security/integration/regression tests pass | Regression passes (§6); security not separately reviewed this round |

## 9. Remaining-blockers round (2026-12-03) — addresses §7's open items

This round specifically targeted the "Remaining blockers" list from §7 (cron downgrade
auditing, dedup hardening, email/phone verification tiering, contact correspondence
evidence, AISHE connectors) plus two newly-identified gaps in decision-maker provider
failure handling and crawled-but-discarded contact data. A dedicated read-only audit was
run first (see the 9-item gap table below) before any code was written, confirming exactly
what was already built vs. actually wired into production — several items turned out to be
"fully built, zero production call sites" rather than missing code.

### 9.1 Cron downgrade auditing — fixed

`weeklyDiscoveryCron.ts` had two `UPDATE discovered_organizations SET status =
'needs_review'` downgrades with no corresponding `pipeline_stage_executions` row
explaining the decision (one for directory-extracted candidates, one for
confirmed-but-non-engineering organizations) — the `company_verification` stage was only
ever recorded with the PRE-downgrade status. Both now re-record the `company_verification`
stage with the real post-downgrade status/reason immediately after the UPDATE, closing the
Progress Center's `companiesNeedingReview` under-counting risk this caused.

Files: `apps/worker/src/cron/weeklyDiscoveryCron.ts`.

### 9.2 Dedup hardening — stress-tested, no code change

`dedup.ts`'s fuzzy-matching tier (Levenshtein + token-Jaccard, threshold 0.82,
`FUZZY_CANDIDATE_SCAN_LIMIT = 500`) was read in full and confirmed already sound
(flag-only, never auto-merges) but had never been exercised at the 500-candidate scale or
against realistic near-duplicate name pairs. Added: a 500-candidate stress test proving
correct best-match selection at the real scan-limit scale (with the true duplicate seeded
in the middle of the batch, not first), plus two real-world-shaped pairs (a legal-suffix
variant, a US/UK spelling variant). No code change was warranted — this item was already
correctly implemented for its stated scope.

Files: `apps/api/test/dedup.test.ts`.

### 9.3 Email/phone verification tiering — wired into production

`buildEmailVerificationWaterfallForTenant`/`buildPhoneVerificationWaterfallForTenant`
(Abstract API-backed, stronger than the free DNS/E.164-format-only tiers) were fully built
and tested but had **zero production call sites** — `hunterContactDiscovery.ts`'s
`verifyContactEmail` called the credential-less `verifyEmailCombined` directly, and no
phone verification ever ran anywhere (`weeklyDiscoveryCron.ts` passed
`phoneVerification: null` unconditionally). Both are now wired in:
- `verifyContactEmail` now builds the tenant-aware waterfall first (Abstract API prepended
  when a tenant has a configured credential, falling back to Hunter/DNS exactly as before
  when it doesn't — never a regression for a tenant with no Abstract API credential).
- The cron's per-contact loop now reads `discovered_contacts.phone`, runs it through the
  tenant-aware phone waterfall when present, and passes the real result into
  `verifyContactCorrespondence` instead of the hardcoded `null` — wrapped in its own
  try/catch so a phone-verification failure never blocks the contact/correspondence flow.

Files: `apps/api/src/lib/hunterContactDiscovery.ts`,
`apps/worker/src/cron/weeklyDiscoveryCron.ts`,
`apps/api/test/hunterContactDiscovery.test.ts`,
`apps/worker/test/cron/weeklyDiscoveryCron.test.ts`.

### 9.4 Contact correspondence evidence — now consulted by the qualification gate

`contactCorrespondenceVerification.ts` was already computing and persisting
`domain_correspondence` (does a contact's verified email's domain actually match the
organization's own domain) on every real pipeline run, but **nothing ever read it back** —
`leadQualification.ts`'s `checkContactUsable` gated purely on `verification_status`,
blind to a syntactically-valid, SMTP-verified email at the WRONG domain. `checkContactUsable`
now reads the latest `contact_correspondence_evidence` row per contact and excludes any
contact whose latest check found a confirmed `mismatch` — "unknown" (no evidence yet) is
never treated as a disqualifier, only a confirmed mismatch is.

Files: `apps/api/src/lib/leadQualification.ts`, `apps/api/test/leadQualification.test.ts`
(29 tests, +2 new).

### 9.5 AISHE official-directory connector — moved to a shared package and wired in

The AISHE connector (`aisheDirectoryConnector.ts`/`officialDirectorySource.ts`/
`educationDirectoryEvidence.ts`) was real, tested, and honest (never fabricates a match
when unconfigured) but lived in `apps/api/src/lib` — unreachable from `apps/worker`, where
organization verification actually runs, since `apps/worker` has no build-time dependency
on `apps/api` (confirmed via its `package.json`/`tsconfig.json` — this is a real
architectural constraint, not an oversight). Fixed by **moving** (not duplicating) all
three files into `packages/agent-sdk` (the one package both apps already depend on — same
precedent as this package's existing lead-discovery connectors), leaving thin re-export
shims in `apps/api/src/lib` for backwards compatibility with existing imports/tests. The
worker's `weeklyDiscoveryCron.ts` now calls `recordDirectoryEvidenceIfApplicable` with a
real `AisheDirectoryConnector` right after a successful identity-verification crawl —
additively, only when real engineering/technical-education evidence already exists on the
crawled pages, never replacing the crawl-based check. `AISHE_DIRECTORY_SNAPSHOT_PATH` was
also added to `docker-compose.yml`'s `api`/`worker` environment blocks (previously missing
from both — the exact AGENTS.md-documented footgun: an operator setting a real `.env` value
would have seen it silently no-op in Docker). This environment still has no real AISHE/AIKosh
CSV snapshot configured, so the connector honestly reports `not_configured` and writes no
evidence here — the wiring is real and tested, but not live-exercised with real data in
this environment.

Files: `packages/agent-sdk/src/connectors/{officialDirectorySource,aisheDirectoryConnector}.ts`,
`packages/agent-sdk/src/lib/educationDirectoryEvidence.ts`, `packages/agent-sdk/src/index.ts`,
`apps/api/src/lib/{officialDirectorySource,aisheDirectoryConnector,educationDirectoryEvidence}.ts`
(now shims), `apps/worker/src/cron/weeklyDiscoveryCron.ts`, `docker-compose.yml`,
`packages/agent-sdk/test/{aisheDirectoryConnector,educationDirectoryEvidence}.test.ts` (new).

### 9.6 Decision-maker provider failure categorization — improved

Apollo's provider already threw 4 distinct, named error classes
(`NotConfiguredError`/`AuthenticationError`/`RateLimitedError`/`MalformedResponseError`),
but none of it survived past `providerWaterfall.ts`'s generic `attempts[].error: string` —
nothing downstream could tell "rate limited" apart from "no result" for a decision-maker
lookup specifically. Added: `WaterfallAttempt.errorKind` (the thrown error's own class
name), two new Apollo error classes (`TimeoutError`, `ProviderUnavailableError`, covering
the two categories Apollo previously collapsed into a generic `Error`), and a
`categorizeAttemptErrorKind` mapping in `decisionMakerProvider.ts` that buckets every
attempt into 7 named categories (`missing_credentials`/`unauthorized`/`rate_limited`/
`timeout`/`invalid_response`/`provider_unavailable`/`unknown`), matched by class-name
substring so it works across every provider's own naming convention (Hunter/Clearbit/PDL
each prefix their own classes differently) without renaming any of them. This is persisted
automatically into `decision_maker_cache.attempts` jsonb (no further plumbing needed — that
column already stores the raw `attempts` array verbatim).

Files: `apps/api/src/lib/providerWaterfall.ts`, `apps/api/src/lib/apolloDecisionMakerProvider.ts`,
`apps/api/src/lib/decisionMakerProvider.ts`, plus their three test files (+10 new tests total).

### 9.7 Contact/placement-page email extraction — now offered as a contact source

`companyVerification.ts`'s identity-verification crawl already visits contact/about/
departments/placement pages (`websiteCrawler.ts`'s `DEFAULT_CANDIDATE_PATHS`) and extracts
real emails from them via `extractedEmails` — previously computed and discarded.
`CompanyVerificationOutcome.pagesCrawled` now carries `extractedEmails` through, and a new
`insertScrapedContactCandidates` (`hunterContactDiscovery.ts`) offers them as an additional,
free discovered-contacts source via the exact same dedup path
(`dedup.ts#findDuplicateContact`) and insert shape the Hunter-sourced path already uses —
deliberately conservative: every row gets `contact_channel = 'role_based'` or
`'contact_form'` (never `'named_person'`, which would overclaim an identity this source
doesn't have) and the table's default `verification_status = 'unverified'` — this is raw
sighting evidence, not a verified contact, until it separately passes real email
verification like any other discovered contact.

Files: `apps/worker/src/agents/companyVerification.ts`, `apps/api/src/lib/hunterContactDiscovery.ts`,
`apps/worker/src/cron/weeklyDiscoveryCron.ts`, plus their test files (+3 new tests).

### 9.8 Testing performed this round

- `apps/api` full suite: **252 files passed, 4 skipped (real-API-key-gated
  `*.skip.test.ts` files) — 2636 tests passed, 19 skipped, 0 failures**, `tsc --noEmit`
  clean.
- `apps/worker` full suite: **30 files / 236 tests passing, 0 failures**, `tsc --noEmit`
  clean.
- `packages/agent-sdk` full suite: **9 files / 91 tests passing** (80 pre-existing + 11 new
  AISHE tests), `tsc -p tsconfig.json` clean build.
- New/extended this round: `leadQualification.test.ts` (+2), `providerWaterfall.test.ts`
  (+2), `apolloDecisionMakerProvider.test.ts` (+2), `decisionMakerProvider.test.ts` (+1),
  `hunterContactDiscovery.test.ts` (+4), `weeklyDiscoveryCron.test.ts` (+2),
  `dedup.test.ts` (+2), plus the 2 new agent-sdk AISHE test files (11 tests, moved/adapted
  from their prior `apps/api/test` location, which remains as shim-path regression
  coverage).

### 9.9 Migrations

**None.** Every fix this round was code-level only — no new tables, columns, or enum
values were needed. (`contact_correspondence_evidence`, `decision_maker_cache.attempts`,
`organization_verification_evidence`'s `official_directory_match` evidence type all
already existed from prior sprints.)

### 9.10 Real provider calls / live discovery run — NOT performed this round

No live controlled discovery run (the spec's ~50-company measurement) was performed this
round. This environment has `HUNTER_API_KEY` configured as the one real decision-maker/
email-verification credential; Apollo/Clearbit/PeopleDataLabs/Abstract-API keys are all
empty, and no `AISHE_DIRECTORY_SNAPSHOT_PATH` is set. Running the measurement round with
only Hunter configured would not meaningfully test this round's own additions (the Abstract
API waterfall wiring, the AISHE connector) since neither has a real credential/dataset to
exercise here, and would reuse the exact same single-provider conditions already measured
in §8a's prior live run (5 organizations via Tavily+Hunter). A new live run was deliberately
not forced just to produce a number — doing so would risk either rate-limiting Hunter
against this environment's real quota, or producing a result that looks like "provider
coverage improved" when nothing about provider coverage actually changed this round (only
code-level wiring/categorization/auditing did). This is an honest gap, not an oversight:
**the ~50-company controlled discovery run from the spec's Phase 7 remains outstanding**
and should be run once a second real decision-maker provider credential (Apollo, Clearbit,
or PDL) is available, so the "20-30% decision-maker yield" goal can be measured against
more than one provider.

### 9.11 Deployment

Rebuilt and redeployed `devlaunch-api-1`/`devlaunch-worker-1` from this round's code (see
deploy verification in the final report delivered alongside this doc update).

### 9.12 Final acceptance criteria — status after this round

| Criterion | Status |
|---|---|
| Cron downgrade auditing | **Fixed this round** (§9.1) |
| Dedup hardening | Stress-tested, already sound (§9.2) |
| Email/phone verification tiering wired into production | **Fixed this round** (§9.3) |
| Contact correspondence evidence consulted by the qualification gate | **Fixed this round** (§9.4) |
| AISHE connector reachable from the worker + configurable via docker-compose | **Fixed this round** (§9.5) |
| Decision-maker provider failures categorized | **Fixed this round** (§9.6) |
| Crawled contact-page emails offered as a contact source | **Fixed this round** (§9.7) |
| Live controlled discovery run (spec Phase 7, ~50 companies) | **Not performed this round** (§9.10) |
| A second real decision-maker provider credential configured | Still not available in this environment |

**Revised classification: still NEEDS IMPROVEMENT, closer to PRODUCTION READY FOR
CONTROLLED PILOT than before, but not yet there.** This round closed every concrete,
previously-identified code-level gap in §7's "Remaining blockers" list, with zero
regressions and no schema changes. What stands between this and a genuine
production-pilot recommendation is no longer a code gap: it is the missing live
measurement (§9.10) and this environment's single-provider (Hunter-only) decision-maker
coverage, neither of which this round's work could manufacture without a real second
credential or a dataset to exercise it against.
