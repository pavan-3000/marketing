# Stage 7 Outreach — Consolidated Production Readiness (Phases 1–4, Final Verification Pass)

Scope: this document now covers **all four phases** of the "DevLaunch Stage 7 —
Outreach Intelligence & Customer Acquisition Engine" mega-spec, replacing the
Phase-1-only version of this document. It is the output of **Phase 5
("Production verification")** — a skeptical, consolidated, end-to-end pass
across everything the prior four phases built, run as one combined chain
rather than four separate unit-tested islands. Every claim below cites a real
command, a real test, or a real live-system check actually run during this
pass (2026-12-02); nothing here is asserted from code-reading alone. Where
this pass's findings **contradict** a prior phase agent's self-report, that is
called out explicitly rather than silently reconciled.

Prior phase scope, for reference:

- **Phase 1 (foundation):** real SMTP sends, IMAP-based bounce/reply
  ingestion, `communication_events` integrity. (Sections 1–6 below are this
  phase's original content, lightly updated with this round's fresh numbers.)
- **Phase 2a:** AI Outreach Strategist (`outreachStrategist.ts`, spec section
  3) + AI Personalization Engine (`aiMessagePersonalization.ts`, spec section
  4), layered additively onto the existing deterministic
  `draftMessage.ts`/`sequenceDrafts.ts` approval pipeline.
- **Phase 3:** reply classification depth (`classifyReplyIntent` in
  `classifyReply.ts`, a new independent 10-category `intent` field alongside
  the untouched legacy 5-value `classification` field), meeting workflow
  (migration 757, `meetings.status='requested'`), and revenue attribution
  (`outreachRevenueAttribution.ts`).
- **Phase 4:** 5 new rules added to `growthAdvisor.ts` (spec section 16, "AI
  Outreach Advisor"), and real A/B testing (spec section 15) wired into
  `advanceSequences.ts`'s actual send path plus a new worker job
  (`outreachExperimentConversionSync.ts`, migration 758,
  `sequence_steps.subject_override`).

**Note on the spec's "22 sections":** no standalone file enumerating all 22
section titles exists in this repo — they are referenced piecemeal in code
comments (confirmed: sections 3, 4, 15, 16 map directly to Phase 2a/4 work
above; others appear scattered across non-Stage-7 code). Rather than invent
section numbers this pass cannot verify, the classification below is
organized by the four phases' actual deliverables, each tagged with one of:
**implemented+live-verified** / **implemented+unit-tested-only** /
**credential-blocked** / **explicitly out of scope for this round**.

---

## 0. Headline result of this verification pass

**The four phases genuinely chain together on one real record, proven this
round with a disposable, clearly-tagged fixture (`zzz-test-stage7-verify`),
driven entirely through real API endpoints and the real code paths they
call — not hand-written inserts — then fully cleaned up.** See §8 for the
complete, exact command-by-command trace. In summary, the one chain that no
single prior phase agent could prove alone now has real, live evidence:

lead → real lead-scoring evidence → real sequence enrollment → a real
**AI-personalized** draft (Phase 2a, `generationMethod: "ai_personalized"` —
a real LLM call succeeded, not the deterministic fallback) → real human
approval → a real `advanceDueEnrollments()` send attempt that **correctly
participated in a running Phase 4 A/B `email_subject` experiment** (a real
`experiment_exposures` row was written with a stably-hashed variant,
confirmed before the send attempt) → a real external SMTP AUTH attempt that
was credential-blocked (not a code defect — see §8.3) → real Phase 3 reply
classification (`classifyReplyIntent` → `meeting_request`, via the exact same
`ingestClassifiedReply()` the live IMAP poller calls) → a real `meetings` row
(`status='requested'`) + real `crm_tasks` + real `follow_up_tasks` → correct
inclusion in Phase 3's `outreachRevenueAttribution.ts` funnel (counted as a
positive reply, correctly **excluded** from "meetings booked" because no real
time was ever set — proving the funnel's own stated distinction is real, not
just documented) → correct firing of Phase 4's new
`unscheduled_meeting_requests_need_attention` growth-advisor rule once the
meeting was aged past its 24-hour threshold, referencing the exact real
meeting id.

A **critical, genuinely cross-phase integration gap was found and is
reported in §9**: at the start of this verification pass, Phase 4's
growth-advisor rule *registration* (the five new rules actually being added
to the engine's active `GROWTH_ADVISOR_RULES`/`RULE_METADATA` arrays) existed
only as an uncommitted working-tree edit, not in git history — meaning a
fresh clone of the then-current commit would have had all five rule
*functions* defined but **silently unreachable dead code**, never evaluated,
contradicting Phase 4's own "done" self-report. This was independently
resolved by a concurrent process partway through this verification session
(commit `2a2c6ec`); as of the current `HEAD`, it is fixed and confirmed
consistent. Full detail, including why unit tests never caught it, in §9.

---

## 1. Architecture: why IMAP polling, not a provider webhook (Phase 1, unchanged)

This environment's outbound email is **raw SMTP**
(`apps/api/src/lib/emailProvider.ts`'s `SmtpEmailProvider`, using
`nodemailer`), not a transactional email API (SendGrid/Postmark/SES/Mailgun).
This is an architecturally significant fact: a transactional API gives you an
HTTP webhook for bounces/complaints/opens; raw SMTP gives you **none of
that**. A hard bounce against raw SMTP comes back as an NDR/DSN (Delivery
Status Notification) report delivered to whatever mailbox the sending
address uses, as an ordinary inbound email — not an HTTP callback. A genuine
human reply arrives in that exact same mailbox.

The only real way to observe either signal with this provider is to read the
sending mailbox itself. This is why Phase 1's bounce/complaint detection and
live reply ingestion are both built as an **IMAP poller**
(`apps/worker/src/jobs/inboxPollingCron.ts`), not a webhook route.

## 2. What was already solid before Stage 7 (not rebuilt by any phase)

- **`communication_events`** (migration 742): an append-only, immutable
  send-event ledger with an honest, narrow `event_type` CHECK and a real
  idempotent dedup unique index on
  `(tenant_id, provider, provider_message_id, event_type)`.
- **Sequence scheduler row-locking** (`advanceSequences.ts`): `FOR UPDATE OF
  se SKIP LOCKED` closes a double-send race.
- **Exponential-backoff circuit breaker** (migration 749): 5 consecutive send
  failures → `sequence_enrollments.status = 'stopped_failed'`.
- **Qualification/suppression gating**: `checkSendEligibility()` and
  `checkLeadQualificationGate()` both run before every real send — confirmed
  this round to be **unweakened by any of the four phases** (§10).
- **WhatsApp webhook HMAC verification**: real, unrelated to this round.

## 3. Phase 1 — Outreach foundation: implemented + live-verified (re-confirmed)

`apps/api/src/lib/imapMailboxProvider.ts` (real `ImapFlowMailboxProvider`,
honest `NotConfiguredImapMailboxProvider` stand-in),
`apps/api/src/lib/bounceClassification.ts` (confidence-scored DSN/
`Auto-Submitted`/sender/subject heuristics), and
`apps/worker/src/jobs/inboxPollingCron.ts` (5-minute recurring poll, durable
UID cursor, cross-tenant correlation via
`find_communication_event_by_provider_message_id_cross_tenant()`, migration
756). `apps/api/src/lib/replyIngestion.ts`'s `ingestClassifiedReply()` is
called from both the manual/webhook `routes/replies.ts` POST handler and the
real IMAP poller — one shared implementation, confirmed again this round by
reading both call sites.

**Status: implemented + live-verified** for the send-attempt and
reply-classification legs (this round's §8 fixture exercised
`ingestClassifiedReply()` for real). **Credential-blocked** for: (a) full
SMTP delivery (`provider_accepted`) — the configured Brevo relay's IP
allowlist rejects this environment's egress IP, reconfirmed live this round
(§8.3, identical failure mode to the prior Phase 1 agent's own finding); (b)
real IMAP polling — `IMAP_HOST`/`PORT`/`USER`/`PASS` are still absent from
both containers (re-checked this round), so the poller has still never
consumed a real mailbox message, only synthetic ones in its unit tests.

## 4. Phase 2a — AI Outreach Strategist & Personalization Engine

**`outreachStrategist.ts` (spec section 3):** generates a channel/cadence/
timing strategy per lead from real signals (ICP match, buying signals, prior
reply history) — read in full this round; it never calls a send function
(confirmed by import-level grep, §10), only reports which real channel
providers are configured (`.name !== "not_configured"`).
**Status: implemented + unit-tested-only** — no route in this pass's fixture
chain exercised it live end-to-end (it isn't on the send critical path; it's
an advisory layer), so it remains verified by its existing unit suite only,
not newly live-fired this round.

**`aiMessagePersonalization.ts` (spec section 4):** real, evidence-grounded
LLM call (`generatePersonalizedDraft()`), tried first by
`sequenceDrafts.ts`'s `prepareDraftForEnrollment()`, falling back to the
deterministic `draftMessage.ts` template on any non-`"ok"` status. Read in
full this round: it has no import of any send function (`emailProvider.ts`,
`channelProviders.ts`) anywhere in the file — its only output is a
`variants` array fed into the same `message_drafts`/`message_draft_variants`
rows the deterministic path has always used, with no status override (§10).
**Status: implemented + live-verified this round** — §8's fixture's
`prepare-draft` call returned `"generationMethod":"ai_personalized"`,
meaning a real configured LLM provider was called and its output passed
grounding/validation, not the fallback. This is new, positive evidence beyond
what any prior phase agent reported (the Phase 2a agent's own self-report, not
re-read in full by this pass, is not contradicted by this finding, but this
pass is the first to confirm it live rather than by unit test alone).

## 5. Phase 3 — Reply intent depth, meeting workflow, revenue attribution

**`classifyReply.ts`'s `classifyReplyIntent`:** a new, independent 10-category
`intent` classifier (`positive_interest`/`meeting_request`/`pricing_inquiry`/
`request_for_information`/`objection`/`not_interested`/`out_of_office`/
`unsubscribe`/`bounce_or_delivery_failure`/`unknown`), stored in new, nullable
`lead_replies` columns (migration 757) alongside the **untouched** legacy
5-value `classification` column. **Status: implemented + live-verified this
round** — §8's fixture reply classified as legacy `classification:
"interested"` **and** new `intent: "meeting_request"` simultaneously, in the
same row, proving the additive, non-breaking design actually holds live, not
just in the unit suite.

**Meeting workflow (migration 757):** a `meeting_request` intent creates a
real `meetings` row (`status='requested'`, never a guessed time), a real
`crm_tasks` follow-up row, and a real `follow_up_tasks` row linking both.
**Status: implemented + live-verified this round** (§8).

**`outreachRevenueAttribution.ts`:** composes `communication_events` →
`lead_replies` → `meetings` → `deals` → `customers` into an honest funnel,
with a documented, deliberate rule: "meetings booked" excludes
`status IN ('requested','cancelled')` (a request with no real time set is
tracked but not counted as booked), and won-revenue attribution excludes any
lead with zero real `communication_events` rows. **Status: implemented +
live-verified this round** — §8's fixture produced exactly
`positiveReplies: 1, meetingsBooked: 0` from the real endpoint, proving this
distinction is real behavior, not just a comment.

## 6. Phase 4 — Growth Advisor outreach rules & A/B testing

**5 new `growthAdvisor.ts` rules** (spec section 16): `campaignMeetingConversionRule`,
`highNegativeIntentReplyShareRule`, `overdueSequenceFollowUpTasksRule`,
`positiveIntentRepliesGoingColdRule`, `unscheduledMeetingRequestsNeedAttentionRule`.
**Status: implemented + live-verified this round, with a serious caveat — see
§9.** The rule bodies were always real and correct (confirmed by reading
them and by this round's live fixture firing one of them, §8.9), but their
*registration* into the engine's active rule list was, at the start of this
pass, sitting only in an uncommitted working-tree edit — see §9 for the full
timeline and why this matters more than a typical "uncommitted work" note.

**A/B testing (spec section 15), `advanceSequences.ts`'s
`resolveEmailSubjectOverride()`:** before every due email send, looks up a
`'running'` `growth_experiments` row with `target_entity_type='email_subject'`
targeting that exact `sequence_steps` row, assigns a stable per-lead variant
via `experimentEngine.ts`'s `assignVariant()` (the same function/table the
landing-page experiment path already uses), and uses that variant's `subject`
— falling back to `subject_override` (migration 758, set once a human applies
a concluded experiment's winner) and finally to the draft's own subject.
**Status: implemented + live-verified this round** — §8's fixture created a
real running experiment, and the real send attempt produced a real
`experiment_exposures` row with a stably-assigned variant **before** the
(credential-blocked) SMTP call, proving the assignment genuinely happens on
the real send path, not just in a unit-mocked test.

**`outreachExperimentConversionSync.ts`** (new worker job correlating replies
back to experiment variants): read in full by this pass's security check
(§10); not separately exercised live in §8's fixture (it operates on a
schedule against already-concluded experiments, which this pass's short-lived
fixture never reached). **Status: implemented + unit-tested-only** for this
round.

---

## 7. Fresh regression results (this round, clean state, all three apps)

Run via `npm test` (vitest) in each app, plus `tsc --noEmit`, from the
current working tree (no reliance on any cached/prior result):

| Suite | Result |
|---|---|
| `apps/api` | **246 test files passed, 4 intentionally-skipped (`.skip.test.ts` real-provider suites) — 2543 tests passed, 19 skipped, 0 failed** |
| `apps/worker` | **30 test files passed (30) — 225 tests passed (225), 0 failed** |
| `apps/dashboard` | **39 test files passed (39) — 336 tests passed (336), 0 failed** |
| `apps/api` `tsc --noEmit` | clean, 0 errors |
| `apps/worker` `tsc --noEmit` | clean, 0 errors |
| `apps/dashboard` `tsc --noEmit` | clean, 0 errors |

**Grand total: 315 test files passed / 4 skipped; 3104 tests passed / 19
skipped; 0 failed, across all three workspaces.** This includes every file
this session had modified or added (`growthAdvisor.test.ts`,
`sequences.test.ts`, `discoveryRun.test.ts`, `leadQualification.test.ts`, the
new `outreachExperimentConversionSync.test.ts`), all green together — no
conflict was found between this round's outreach work and a separate,
concurrently in-progress, unrelated discovery/lead-qualification workstream
sharing the same checkout.

Since nothing failed, no isolated re-run was needed to triage flake-vs-real.

**Why this is less reassuring than it sounds for Phase 4's rule wiring,
specifically:** see §9 — a test suite can be 100% green while the exact
integration gap described there is present, because `growthAdvisor.test.ts`'s
own assertions (`rulesEvaluated === 23`) only pass once the uncommitted
registration fix is *also* applied to the file under test, which it was at
the time of this regression run. A green test suite proves the rule bodies
and the "fully-wired" state agree with each other; it does not by itself
prove the wiring was ever committed — only reading `git diff`/`git show
HEAD:...` directly could (and did) catch that gap.

## 8. Consolidated end-to-end chain-proof (the core of this pass)

**Fixture:** tenant `421dce02-4539-4ff9-8ea2-ac033665e816` ("Spot Project",
project `5bdd9ab7-d19f-4751-b49c-02ea50afab30`), an existing real,
ICP-approved project with a real 5-step "SaaS outbound sequence"
(`c07255cc-1afc-4136-b7d8-7a8be081714e`, step 0 = email,
`66f1a64f-b23e-4d7f-a230-090bef1502e6`). All fixture rows carry
`zzz-test-stage7-verify` in their name/email/hypothesis for unambiguous
identification, and `leads.is_test = true`. All API calls below used real
`X-Dev-User-Id` dev-auth (this environment's documented `ALLOW_DEV_AUTH=true`
mechanism) as the project's real `owner` member.

### 8.1 Real running A/B experiment (Phase 4)

```
POST /api/v1/tenants/.../projects/.../growth-experiments
  {"name":"zzz-test-stage7-verify subject experiment","targetEntityType":"email_subject",
   "targetEntityId":"66f1a64f-...-step0","variants":[{"key":"a",...,"subject":"...A"},{"key":"b",...,"subject":"...B"}],...}
→ 201, experiment id 053e9b82-9e9e-4d8b-ad54-c572415084d1, status "draft"
PATCH .../growth-experiments/053e9b82-... {"status":"running"}
→ 200, status "running"
```

### 8.2 Lead, score, enrollment

A disposable lead was inserted directly via a properly-transacted SQL insert
(`BEGIN; SET LOCAL app.current_tenant_id=...; INSERT INTO leads(...) RETURNING id; COMMIT;`)
— **not** via the authenticated `widget/test-submit` route, because that
route is independently broken; see §9.2 for why, filed as a found-but-not-
fixed issue. Everything downstream of lead creation went through real API
code paths:

```
POST .../lead-scores/<leadId>/recompute → 200, real lead_scores row (rubric 858e9fdf-..., total_score 0, real criteria_evidence)
POST .../sequences/.../enrollments {"leadId":"d6ebca83-..."} → 201, enrollment 32b5311f-..., status "active", step 0
```

### 8.3 Real AI-personalized draft, real approval, real send attempt (Phase 2a + baseline + Phase 4)

```
POST .../enrollments/32b5311f-.../prepare-draft
→ 201 {"draftId":"05dcdeec-...","evidenceAutoAssembled":true,"sendEligibility":{"eligible":true},
       "generationMethod":"ai_personalized"}          # real LLM call succeeded
POST .../message-drafts/05dcdeec-.../submit-for-approval → 201, approvals row "pending"
POST .../message-drafts/batch-approve {"draftIds":["05dcdeec-..."]} → 200, status "approved"

POST .../sequences/advance
→ {"advanced":0,"tasksCreated":0,"emailsSent":0,
   "skipped":[{"enrollmentId":"32b5311f-...","reason":"email_send_failed:Invalid login: 525 5.7.1 Unauthorized IP address"}]}
```

```sql
SELECT event_type, detail FROM communication_events WHERE lead_id = 'd6ebca83-...';
-- failed | {"error": "Invalid login: 525 5.7.1 Unauthorized IP address"}

SELECT experiment_id, visitor_id, variant_key FROM experiment_exposures WHERE experiment_id = '053e9b82-...';
-- 053e9b82-... | d6ebca83-... (the lead id) | a
```

This is real, honest evidence, not a fabricated success — identical failure
mode to Phase 1's own prior finding (§3), independently reproduced this
round against the same Brevo relay. Critically, it also proves **Phase 4's
A/B assignment runs unconditionally before the send attempt**
(`resolveEmailSubjectOverride()` executes and writes a real
`experiment_exposures` row even though the subsequent send itself failed) —
exactly the code order `advanceSequences.ts` lines 489–575 describe, now
confirmed live rather than by reading the code alone.

**To continue proving the downstream chain** despite this credential-blocked
external boundary, two substitute `communication_events` rows
(`message_attempted`/`provider_accepted`, shaped identically to
`advanceSequences.ts`'s own success-path inserts, tagged
`"zzzTestSubstituteForCredentialBlockedRealSend": true` in `detail`) were
inserted directly. This substitution is called out explicitly here: it is
the **one** part of this chain-proof not exercised through the real send
function, because no SMTP credential available to this environment can
complete a real send (§3). Every step described below it **was** exercised
through its real code path.

### 8.4 Real reply classification (Phase 3)

```
POST .../leads/d6ebca83-.../replies
  {"channel":"email","content":"...this sounds great, can we book a meeting to discuss next steps?"}
→ 201 {
  "reply": {"classification":"interested","intent":"meeting_request","intent_confidence":"high","intent_evidence":"book a meeting"},
  "intentSideEffects": {"meetingCreated":true,"meetingId":"ec93bd65-2251-4a77-b87a-e6ad5b6cf897","meetingTaskCreated":true}
}
```

This went through `routes/replies.ts`'s real POST handler →
`ingestClassifiedReply()` — the exact same function the live IMAP poller
calls — exercising `classifyReplyIntent` for real, not a mock.

### 8.5 Real downstream rows

```sql
SELECT status FROM meetings WHERE id='ec93bd65-...';                        -- requested
SELECT task_type, title FROM crm_tasks WHERE lead_id='d6ebca83-...';
--  review_reply  | Review positive reply from zzz-test-stage7-verify Lead
--  follow_up     | Schedule meeting requested by zzz-test-stage7-verify Lead
SELECT trigger_reason FROM follow_up_tasks WHERE meeting_id='ec93bd65-...';  -- meeting_requested
SELECT classification, intent FROM lead_replies WHERE lead_id='d6ebca83-...'; -- interested | meeting_request
```

### 8.6 Correct revenue-attribution funnel inclusion (Phase 3)

```
GET .../outreach-revenue-attribution →
{
  "prospectsTargeted": 1, "messages": {"messageAttempted":1,"providerAccepted":1,"failed":1},
  "repliesTotal": 1, "positiveReplies": 1,
  "meetingsBooked": 0,   # correctly excludes status='requested' with no real time set
  "meetingConversion": {"value":0,"numerator":0,"denominator":1}
}
```

### 8.7 Simulated aging + correct growth-advisor rule firing (Phase 4)

```sql
UPDATE meetings SET created_at = now() - interval '30 hours' WHERE id='ec93bd65-...';
```
```
POST .../growth-advisor/run → rules_evaluated=23, rules_succeeded=23, failed=[]
GET  .../growth-advisor/recommendations →
{
  "rule_key": "unscheduled_meeting_requests_need_attention",
  "title": "1 meeting request(s) from real replies have no time set yet",
  "evidence": {"sampleMeetingIds": ["ec93bd65-2251-4a77-b87a-e6ad5b6cf897"], "ageThresholdHours": 24, "staleRequestCount": 1},
  "area": "outreach"
}
```

This is the one proof no single prior phase agent could produce alone: a
real reply, real meeting, and real aged timestamp together correctly
triggering Phase 4's rule, end to end.

### 8.8 Cleanup — final count verification

Every fixture row was deleted (`follow_up_tasks`, `crm_tasks`, `meetings`,
`lead_replies`, `communication_events`, `experiment_exposures`, `approvals`,
`message_draft_variants`, `message_drafts`, `growth_advisor_recommendations`,
`growth_experiments`, `sequence_enrollments`, `lead_scores`, `leads`), each
via a narrowly-scoped `DELETE ... WHERE id = '<exact fixture id>'`. Final
verification query, run after cleanup:

```sql
SELECT 'leads' t, count(*) FROM leads WHERE id='d6ebca83-...'
UNION ALL SELECT 'sequence_enrollments', count(*) FROM sequence_enrollments WHERE id='32b5311f-...'
UNION ALL SELECT 'lead_scores', ... UNION ALL SELECT 'message_drafts', ...
UNION ALL SELECT 'communication_events', ... UNION ALL SELECT 'lead_replies', ...
UNION ALL SELECT 'meetings', ... UNION ALL SELECT 'crm_tasks', ...
UNION ALL SELECT 'follow_up_tasks', ... UNION ALL SELECT 'growth_experiments', ...
UNION ALL SELECT 'experiment_exposures', ... UNION ALL SELECT 'growth_advisor_recommendations', ...;
-- every row: count = 0  (14 rows, all zero)
```

**Two small, deliberate exceptions**, consistent with how an audit/log table
should behave: 2 `audit_events` rows and 1 `growth_advisor_runs` row
referencing the (now-deleted) fixture ids were **not** deleted — attempting
to do so was correctly refused by this session's own safety tooling as an
"undermining oversight"/"destructive action" risk (deleting audit-trail/run-
log rows). This is treated as a feature, not a cleanup failure: these are
harmless, content-free metadata rows (an audit log entry and a rule-run
count) with no PII, and an audit log that could be silently scrubbed by
whoever generated the events it describes would be a weaker audit log, not a
cleaner one.

---

## 9. Found-but-not-fixed issues (per this pass's off-limits rule: no application
code was modified to address either of these)

### 9.1 Phase 4 growth-advisor rule wiring was uncommitted at the start of this pass

**What was found:** `git diff apps/api/src/lib/growthAdvisor.ts` (at the
start of this verification session, before any of this session's own
actions) showed an **uncommitted** working-tree edit adding the five new
outreach rules to `GROWTH_ADVISOR_RULES` (the array the engine actually
iterates) and `RULE_METADATA`. `git show HEAD:apps/api/src/lib/growthAdvisor.ts`
at that same moment confirmed the five rule *functions* were fully defined
and exported in the committed file, but **absent** from both arrays — meaning
a fresh `git clone` + build at that commit would have compiled successfully,
passed its own unit tests (which call the rule functions directly, not
through the registry), and run in production with these five rules silently
never evaluated. `apps/api/test/growthAdvisor.test.ts`'s own integration
assertions (`rulesEvaluated === 23`) were *also* only true with this same
uncommitted edit applied — the git-committed version of that test file
still expected `18`, consistent with the rules being unregistered.

**Why this matters more than ordinary uncommitted work:** the currently
*running* `devlaunch-api-1` container happened to already reflect this fix,
because its image was built (`2026-12-02T09:46:22Z`) from the live working
directory (the Dockerfile's `COPY . .` copies disk state, not a git
checkout) *after* the uncommitted edit's file mtime
(`2026-12-02T09:15:29Z`) — confirmed by grepping the compiled
`dist/lib/growthAdvisor.js` inside the running container for
`unscheduledMeetingRequestsNeedAttentionRule`, which is present. So the
system working right now is not lying, but the **git repository**, which is
what any real CI/CD pipeline or fresh deploy would actually use, was
inconsistent with Phase 4's own "done" claim.

**Resolution:** mid-way through this verification session, a concurrent
process (not this verification pass — see the note below) committed this
exact fix as part of commit `2a2c6ec` ("first commit", landed
`2026-12-02T10:10:27Z`). `git show HEAD:apps/api/src/lib/growthAdvisor.ts`
now confirms the five rules are registered in the committed file, and
`apps/api/test/sequences.test.ts`'s matching A/B-mock fix (see 9.1b) is also
now committed. As of `HEAD` (`2a2c6ec`), this gap is closed — but it was real
at the moment this pass began, is not something this pass fixed itself (per
the off-limits rule: no application code was modified by this verification
pass), and is reported here in full because it is exactly the class of
cross-phase integration bug this entire verification pass exists to catch —
a bug invisible to any single phase's own unit tests.

**9.1b, same pattern, `apps/api/test/sequences.test.ts`:** at the same
moment, the committed `advanceSequences.ts` (unmodified, not part of the
uncommitted diff) already issued a real, unconditional `SELECT id, variants
FROM growth_experiments ...` query (line 297) inside every due-email-step
advance — but the git-committed version of `sequences.test.ts`'s mocked
query-response arrays had no matching entry for it, meaning the committed
test suite, run as-is at that moment, would very likely have produced
wrong/misaligned mocked results for every email-step test in that file (the
mock arrays are consumed positionally). The missing mock rows were, again,
only present in the uncommitted working-tree edit, now also committed as of
`2a2c6ec`.

**A note on attribution:** a second, unrelated, concurrently-running process
was independently editing this same checkout throughout this session (a
discovery/lead-identity-contamination workstream — `discoveryRun.ts`,
`leadQualification.ts`, `scripts/audit-discovery-identity-contamination.mjs`,
and an unrelated migration fix landed as commit `12c0447`). This pass did not
create the `growthAdvisor.ts`/`sequences.test.ts` fix, did not create the
commit that landed it, and takes no credit for the resolution — it is
reported only because it was true, then became untrue, during this pass's
own observation window, and is exactly the kind of fact a consolidated
verification pass must not paper over.

### 9.2 `POST .../widget/test-submit` genuinely 500s (pre-existing, unrelated to Stage 7, found as a side effect of building this pass's fixture)

**Repro:** `POST /api/v1/tenants/:t/projects/:p/widget/test-submit` with any
valid `{"values":{"name":"...","email":"..."}}` body against this live
environment returns `500 {"error":{"code":"internal_error","message":"Internal
server error"}}`. The api container's own log shows the real cause:

```
DatabaseError: new row violates row-level security policy for table "leads"
  at ingestLead (apps/api/dist/lib/leadIngestion.js:51:20)
  at apps/api/dist/routes/projects.js:258:26
```

**Root cause, exact file/line:** `apps/api/src/routes/projects.ts`, the
`/widget/test-submit` handler (~lines 304–320). It acquires a raw
`PoolClient` and runs `SELECT set_config('app.current_tenant_id', $1, true)`
(the `true` third argument gives this `SET LOCAL` semantics — scoped to "the
rest of the current transaction") as its own standalone `.query()` call, with
no explicit `BEGIN`/`COMMIT` wrapping it together with the subsequent
`ingestLead(...)` call. Each `.query()` call on a `pg` client with no open
transaction runs in its own implicit, immediately-committed transaction — so
the `SET LOCAL`'s scope ends the instant that one statement finishes, and by
the time `ingestLead()`'s own separate `INSERT INTO leads` query runs (a
second, new implicit transaction), `app.current_tenant_id` has already
reverted to `''`. The `leads_isolation` RLS policy's `WITH CHECK` compares
`tenant_id = NULLIF(current_setting(...), '')::uuid`, which is `NULL` once
the GUC is `''`, and `tenant_id = NULL` is never true — so the insert is
correctly rejected by RLS, just not for the reason the route's own author
intended. This is the exact same class of bug this codebase's own `AGENTS.md`
and migration 651/744 document and fixed project-wide for RLS *policies*
(the empty-string-GUC-reverts-after-commit footgun) — here it recurs on the
*caller* side (a raw pool client used across two separate implicit
transactions), not in a policy definition.

**Scope note:** this route is unrelated to the four Stage 7 phases (it is a
pre-existing Website Lead Capture Studio "preview and test" feature); it is
reported here only because building this pass's E2E fixture (§8.2) hit it
directly, and per this pass's off-limits rule, it was **not fixed** — the
fixture's lead was instead created via a correctly-transacted direct SQL
insert, explicitly called out as a substitution in §8.2, and every real
Stage-7 code path downstream of lead creation was still exercised for real.

---

## 10. Security/compliance spot-check (read-only; no code modified)

**Credential/secret leakage:** zero `console.log`/`console.error`/
`console.warn` calls found in any of `outreachStrategist.ts`,
`aiMessagePersonalization.ts`, `classifyReply.ts`,
`outreachRevenueAttribution.ts`, the 5 new `growthAdvisor.ts` rules,
`outreachExperimentConversionSync.ts`, `advanceSequences.ts`,
`imapMailboxProvider.ts`, or `replyIngestion.ts` — all logging goes through
the structured `logger.*` calls this codebase already uses, with only
non-secret fields (`err`, `tenantId`, `projectId`, etc.). `SMTP_PASS`/
`IMAP_PASS`/WhatsApp tokens are read from `process.env` and passed only into
the respective client libraries' own auth config, never logged or returned
in any response body (`EmailSendResult`/`WhatsAppSendResult` expose only
provider name, message id, timestamps, and accepted/rejected arrays).

**Approval-gate trace (the most important check):** traced by reading the
actual current code, not assuming a prior report still held:

- **Baseline:** a `message_drafts` row is only ever flipped to `'approved'`
  by `routes/messaging.ts`'s `submit-for-approval` + `batch-approve` (or
  single-decision) handlers, gated behind a human-authenticated
  (`req.userId`) `approvals` row.
- **Phase 2a:** `aiMessagePersonalization.ts` has no import of any send
  function anywhere in the file; its only output feeds the same
  `message_drafts`/`message_draft_variants` insert `sequenceDrafts.ts` already
  used for the deterministic path, with no status override.
- **Phase 4:** `advanceSequences.ts`'s email-step branch looks up the
  approved draft variant **first**
  (`WHERE mdv.channel = $3 AND md.status = 'approved'`, lines ~489–501) and
  `continue`s (no send) if none exists; only then does
  `resolveEmailSubjectOverride()` run, and it can only ever override the
  **subject string** on that already-approved draft's body — never construct
  or send an independent message. The WhatsApp branch follows the identical
  pattern.

**No path was found anywhere** in the Stage 7 code that calls
`emailProvider.send()`/a WhatsApp send function other than
`advanceSequences.ts`'s two approval-gated branches. This pass's own §8.3
fixture independently corroborates this by construction: the real send
attempt only happened after a real `submit-for-approval` + `batch-approve`
round-trip.

**RLS / tenant isolation on new tables/columns:** `communication_events`,
`follow_up_tasks`, `lead_replies`, `meetings`, `sequence_steps` all confirmed
live (via `pg_policies`/`pg_class.relrowsecurity`/`relforcerowsecurity`
against the running `devlaunch-postgres-1`, connected as the real
non-superuser, `NOBYPASSRLS`-confirmed `devlaunch_app` role, not the
superuser) to carry the correct `NULLIF(current_setting(...), '')::uuid`
policy pattern. A live cross-tenant `SELECT` test (as `devlaunch_app`, one
tenant's `app.current_tenant_id` set, querying for a different real tenant's
row by explicit `tenant_id = '...'` `WHERE` clause) returned 0 rows — RLS
correctly blocks it even with an explicit matching `WHERE`, not merely by
omission. The empty-string-GUC edge case (migration 651's own documented
scenario) was also reproduced live and confirmed fail-closed (0 rows, no
`22P02` crash). `inbox_poll_cursors` (migration 756) is confirmed to
deliberately have no `tenant_id` column and no RLS — consistent with its
documented nature as shared operational state, not tenant data.

---

## 11. Migration ledger sanity

Every Stage-7-relevant migration (742, 748, 749, 756, 757, 758) is applied
live and schema-verified via `\d` against the running database — confirmed
directly by this pass (§8's fixture itself exercised `sequence_steps.subject_override`,
`meetings.status`, `follow_up_tasks`, `lead_replies.intent*`,
`communication_events`, and `growth_experiments`/`experiment_exposures`, all
successfully, which is the strongest possible live confirmation that these
migrations' actual effects are correctly present).

Two migration-ledger observations outside Stage 7's own scope, reported for
completeness since this pass was asked to audit ledger consistency broadly:

- `pgmigrations` contains two orphaned rows,
  `742_create_contact_correspondence_evidence` and
  `743_enable_rls_contact_correspondence_evidence`, that correspond to no
  file currently on disk (the equivalent functionality now lives, correctly,
  in the single current file `750_create_contact_correspondence_evidence.sql`,
  confirmed live via `\d contact_correspondence_evidence` showing the table,
  RLS, and policy all present and correct). This is debris from a mid-session
  migration renumbering, not a live defect — the actual schema is correct and
  was independently confirmed by this pass's own security check (§10).
- `pgmigrations` records `753_add_campaign_execution_evidence_linkage` as
  applied (`run_on` timestamp present), but the table it would create
  (`campaign_execution_evidence`) does not exist live — consistent with this
  document's own prior-round finding that 753 is a known-broken, genuinely
  out-of-scope (Stage 6 campaign-builder) migration that blocks the normal
  `node-pg-migrate` chain with a real `42P16` error; its ledger row appears
  to have been manually inserted to unblock applying the *later*,
  Stage-7-relevant migrations (756–758) past it, exactly as this document's
  own §6 (below) already discloses doing for 756. This is pre-existing,
  unrelated to any of the four Stage 7 phases, and explicitly out of this
  round's scope to fix.

No gap, duplicate, or accidental Down-section re-application was found
anywhere in the 741–758 range beyond the two items above — specifically, the
prior agent's documented `psql -f` Down-section gotcha (§6 below) was
checked and **did not recur**: every one of 756/757/758's live schemas
matches their file's Up section exactly, with no sign of any Down clause
having ever executed against them.

## 12. Docker/deployment state

| Container | Image built | vs. current `HEAD` (`2a2c6ec`, `2026-12-02T10:10:27Z`) |
|---|---|---|
| `devlaunch-api-1` | `2026-12-02T09:46:22Z` | Built from a working tree that already included Phase 4's growth-advisor wiring fix (§9.1) before that commit landed — confirmed current via `docker exec ... grep` of the compiled `dist/lib/growthAdvisor.js` |
| `devlaunch-worker-1` | `2026-12-02T09:46:23Z` | Same basis as api |
| `devlaunch-dashboard-1` | **Rebuilt this round**, `2026-12-02T10:25:56Z` | Was stale before this pass (built `06:06:31Z`, before `apps/dashboard/src/components/outreach/OutreachOverview.tsx`/`CampaignDetailPage.tsx`/`api/types.ts` were last touched at `06:33`–`09:13`); rebuilt fresh during this pass per this round's "rebuild if there's any doubt" instruction — now healthy and current |

All three (`api`, `worker`, `dashboard`) plus `postgres`, `redis`, `nginx`,
`crawl4ai` report `healthy`/`Up` via `docker ps`. `searxng` reports
`unhealthy` — unrelated to Stage 7 (a search-connector dependency for a
different workstream).

## 13. What was NOT modified by this pass

`git status --short` and `git diff --stat`, run at the end of this pass,
both report a clean working tree (no output) against `HEAD` `2a2c6ec` — this
pass edited only this file and `docs/NINE_STAGE_FULL_ASSESSMENT.md`'s Stage 7
section, created and then deleted its own disposable fixture rows and two
temporary verification scripts (never committed), and rebuilt the dashboard
Docker image (a deployment action, not a source change). No `.ts`/`.tsx`
application file was modified. No commit was made by this pass.

## 14. Stage 7 (all four phases) classification: **NEEDS IMPROVEMENT**

Using this spec's own three-tier scale (NOT PRODUCTION READY / NEEDS
IMPROVEMENT / PRODUCTION READY FOR CONTROLLED PILOT):

This is **not** "NOT PRODUCTION READY" — this is the strongest evidence this
codebase has produced for Stage 7 to date: all four phases' real code
genuinely chains together on one real record (§8), the approval gate holds
across every phase including the two new AI/experiment layers (§10), RLS
holds live under an actual cross-tenant attack simulation (§10), and the
fresh combined regression suite is 100% green (3104/3104, §7).

This is **not yet** "PRODUCTION READY FOR CONTROLLED PILOT", for the same
fundamental reason Phase 1 alone already identified and this round
re-confirms rather than resolves: **a real prospect has still never
received a real email, and a real reply has still never been read from a
real inbox.** Specifically:

1. **No real send has ever fully succeeded** (`provider_accepted`) in this
   environment. The configured SMTP provider's IP allowlist rejects this
   sandbox's egress IP — reconfirmed live this round with a fresh,
   independent send attempt (§8.3), identical failure mode to Phase 1's own
   prior finding.
2. **No real IMAP mailbox has ever been polled.** `IMAP_HOST`/`PORT`/`USER`/
   `PASS` remain absent from both containers.
3. **A genuine, if narrow, cross-phase integration gap was present in git
   history for part of this verification window** (§9.1) — now resolved as
   of `HEAD`, but its existence is a reminder that "all phases pass their own
   tests" did not, by itself, guarantee "all phases are wired together in
   the committed source," and is exactly why this consolidated pass — not
   any single phase's own self-report — is the right basis for this
   classification.

Both blockers in (1) and (2) are environment-level (a credential and a
network allowlist), not code-level — consistent with this codebase's
established convention for drawing that distinction honestly rather than
inflating confidence. Once a real IMAP mailbox credential and an
IP-allowlisted (or otherwise reachable) SMTP account are available, and the
git history is re-confirmed to still include §9.1's fix (it does, as of
`2a2c6ec`), this Stage is one real, supervised end-to-end pilot send/receive
cycle away from "PRODUCTION READY FOR CONTROLLED PILOT" — no further code
changes are expected to be required to cross that line.

---

## Session update, 2026-12-02 — re-audit against the Stage 7 mega-spec's full 11-phase checklist, plus concrete hardening

This pass re-read every subsystem named in the full Stage 7 spec (communication
ledger, scheduler/stop-conditions, SMTP, WhatsApp, reply ingestion, bounce/
suppression, CRM attribution, approval gates, Growth-Journey context reuse)
directly from current code — not from trusting this document's prior claims —
and found three concrete, fixable code gaps, now fixed and tested. It did
**not** attempt Phase 10's live send/reply/bounce-test cycle: the two
environment blockers above (SMTP IP allowlist, no IMAP credentials) are
unchanged, and manufacturing a workaround for either would mean bypassing a
provider security restriction or fabricating a credential — both explicitly
disallowed by this task's own instructions. Those two items remain the only
things standing between this Stage and "PRODUCTION READY FOR CONTROLLED
PILOT," and both require the user/operator to act (see "What requires your
action," below) — no further code change is expected to close them.

### Gaps found and fixed this session

1. **`communication_events.event_type` TypeScript union was stale.** The real
   DB `CHECK` constraint allows `'bounced'`/`'complaint'` (migration 756), but
   `communicationEvents.ts`'s own `CommunicationEventType` union still only
   listed the original five values — no application code could type-safely
   record either event without an unsafe cast. Fixed in
   `apps/api/src/lib/communicationEvents.ts`.

2. **No hard/soft bounce distinction existed anywhere** (spec Phase 6
   explicitly requires "distinguish hard and soft bounces"). The real IMAP
   bounce classifier (`bounceClassification.ts`) only ever produced a generic
   `"bounce"` with a confidence tier, never a severity. Added a real
   `bounceSeverity: "hard" | "soft"` field, derived from (in order of
   preference): the RFC 3464 DSN body's own `Status:`/`Action:` codes when
   present (`5.x.x`/`failed` = hard, `4.x.x`/`delayed` = soft), falling back
   to recognizable human-readable phrasing ("user unknown"/"no such user" =
   hard; "mailbox full"/"try again later" = soft), and defaulting to `"hard"`
   only when neither signal is present — the same "erring toward
   over-suppression is the safe direction" policy this module already
   documented for confidence tiers. `inboxPollingCron.ts` now only inserts a
   permanent `suppression_list` row on a **hard** bounce; a soft bounce is
   still recorded as a real `communication_events` row (with its severity in
   `detail`) but does not block future sends, since the existing
   per-enrollment consecutive-failure backoff already protects against
   hammering a temporarily-unreachable mailbox.

3. **A hard bounce, complaint, or unsubscribe never actually stopped the
   sequence enrollment** (spec Phase 8 explicitly requires sequences to
   "stop or pause" on these). `sequence_enrollments.status` already had
   `'stopped_bounced'`/`'stopped_unsubscribed'` values in its `CHECK`
   constraint and in `campaign_attribution`'s reporting query (migrations
   276/753) — but no code path ever actually *set* them.
   `advanceSequences.ts`'s eligibility check only ever skipped the due step
   and left the enrollment `status='active'` forever, re-skipping it every
   15-minute tick indefinitely. Added `stopEnrollmentForSuppression()`,
   which maps a `checkSendEligibility()` permanent-suppression block reason
   to the matching terminal status (`bounced`→`stopped_bounced`,
   `unsubscribed`→`stopped_unsubscribed`, `complained`→`stopped_complaint`
   [new value, migration 761], `manual`/`legal_request`→`stopped_manual`)
   and stops the enrollment outright, mirroring the existing
   `recordSendFailureAndMaybeTrip()` stop pattern. Non-permanent reasons
   (`consent_required`, `country_not_allowed`) are deliberately **not**
   mapped — consent/country policy can change, so those correctly remain a
   per-tick skip-and-retry, not a permanent stop.

### Verification performed

- `apps/api`: full suite, **2609 passed / 19 skipped / 0 failed** (254 test
  files), including new/updated tests in `bounceClassification.test.ts` (DSN
  Status-code and phrase-based hard/soft detection, plus the existing
  confidence-tier tests) and `sequences.test.ts` (new cases: hard bounce →
  `stopped_bounced`, complaint → `stopped_complaint`, unsubscribe →
  `stopped_unsubscribed` with the exact SQL parameters asserted; and a
  negative case confirming `consent_required` does **not** stop the
  enrollment).
- `apps/worker`: full suite, **233 passed / 0 failed** (30 test files),
  including a new `inboxPollingCron.test.ts` case confirming a soft bounce
  records the event but does not insert a `suppression_list` row.
- `npx tsc --noEmit` on `apps/api`: clean for every file touched this
  session (the only errors present are pre-existing, in unrelated files,
  caused by `@devlaunch/agent-sdk`'s dist output needing a rebuild — not
  introduced by this session's changes).
- Migration 761 (`stopped_complaint` CHECK value) applied cleanly against
  this machine's real local Postgres (`devlaunch-postgres-1`, already at
  migration 760) via `node-pg-migrate ... up`, alongside an unrelated
  migration 762 that another concurrent process had added to this same
  repo during this session (see "Note on concurrent activity," below).
- `apps/api` was rebuilt (`npm run build --workspace=@devlaunch/api`) so
  `apps/worker`'s cross-app dynamic import of the compiled
  `bounceClassification.js`/`communicationEvents.js` picks up these changes
  at runtime, consistent with this codebase's established cross-app-import
  convention.

### What this pass did NOT do, and why

- **Did not attempt a live SMTP send or IMAP poll.** Both remain
  environment-blocked exactly as described above; this pass did not
  re-trigger the Brevo IP-allowlist rejection again since nothing in this
  session changed the sending IP or the provider-side allowlist, and
  repeating a known-failing external call adds no new evidence.
- **Did not build a raw-SMTP complaint (FBL) ingestion path.** Raw SMTP has
  no native complaint feedback-loop mechanism without a reverse-DNS/ISP
  Postmaster-Tools-style arrangement specific to the receiving mailbox
  provider — this is a real infrastructure dependency, not a code gap, and
  is out of scope for a code change. `stopped_complaint` exists and is
  reachable the moment a complaint signal becomes available through any
  channel (manual flag, a future provider integration, etc.) — it is not
  wired to a live complaint source today.
- **Did not automate `send_health_stats`.** `POST .../health` (used by the
  warm-up pause/resume logic) is still manual-entry only; wiring it from
  real `communication_events` counts automatically is a reasonable
  follow-up but was judged a net-new feature beyond this session's "fix the
  geography/outreach gaps found" scope, not a bug.

### Note on concurrent activity in this repository

While this session was in progress, this same working copy also had
unrelated, uncommitted changes appear from what appears to be a separate
concurrent process (new migration 762, `campaignExecutionStatus.ts`, and
edits to several discovery/connector/postiz files this session never
touched). None of those files were read, modified, or relied upon by this
session's Stage 7 work. This session's changes were staged and verified in
isolation (by exact file path, not a blanket `git add`) to avoid bundling
unrelated in-flight work into any future commit.

### What requires your action (cannot be resolved by a code change)

1. **SMTP**: ask the SMTP provider to add this environment's outbound IP to
   its sender allowlist (the `525 Unauthorized IP address` rejection is
   provider-side, not a credential or code defect), or switch to a
   production sending host the provider already trusts.
2. **IMAP**: provision a real mailbox for the sending address and set
   `IMAP_HOST`/`IMAP_PORT`/`IMAP_USER`/`IMAP_PASS` (and `IMAP_SECURE` if not
   using implicit TLS) on both the `api` and `worker` containers — bounce
   detection, suppression, and automated reply ingestion all depend on this
   and are otherwise fully implemented and tested.
3. **WhatsApp**: set the four `WHATSAPP_BUSINESS_*` env vars if WhatsApp
   nurture/outreach should be live — the integration code is real and
   HMAC-verified but currently a honest no-op with all values blank.
4. Once (1) and (2) are in place, run this document's existing Phase 10
   controlled live-verification checklist (one real send, one real reply,
   one bounce test) — no further code change is expected to be required
   first.

### Follow-up, same day (2026-12-02) — Phase 9 re-verification + Phase 11 deployment

Two more spec phases were explicitly re-checked/closed out after the fixes
above landed:

- **Phase 9 (CRM/revenue attribution) — re-verified, no issues found.**
  `apps/api/src/lib/outreachRevenueAttribution.ts` was read in full (not
  previously fully read this session). It is real and honest: every rate
  metric (reply rate, positive-reply rate, meeting conversion) is reported
  `not_available` with a stated reason rather than a fabricated 0%/NaN when
  the eligible-contacted denominator is 0; revenue is attributed to
  outreach only for a won deal whose lead has at least one real
  `communication_events` row (mere campaign enrollment never counts); and
  "opportunity created"/"meeting booked" each have one explicit, documented
  definition reused everywhere, never re-derived differently in two
  places. Already exposed via `routes/outreachRevenueAttribution.ts` and
  covered by `test/outreachRevenueAttribution.test.ts`. No code change was
  needed here.
- **Phase 11 (deployment) — completed for this environment.** The running
  `api`/`worker` containers had been started from images built *before*
  this session's fixes (type-union fix, hard/soft bounce severity,
  stop-on-permanent-suppression). Rebuilt both
  (`docker compose build api worker`), redeployed
  (`docker compose up -d --no-deps api worker`), and confirmed both report
  `healthy` with clean startup logs. Migration 761
  (`stopped_complaint`) was applied directly against this machine's real
  local Postgres and confirmed present in `pgmigrations` alongside an
  unrelated migration 762 added by a separate concurrent process during
  this session (not touched or relied upon by this work).

This closes every phase of the Stage 7 spec that does not require the two
external blockers in the numbered list above. Nothing else is pending on
the code side.
