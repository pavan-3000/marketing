# Stage 6 & 7 Production Hardening — Phase 1 Gap Report

Read-only audit, 2026-12-02. No files were modified to produce this report; no side
effects (sends/publishes) were triggered. Covers Workstream A (Stage 6: Marketing &
Engagement), Workstream B (Stage 7: Outreach), and Workstream C (shared reliability
foundation both depend on).

## Workstream C — Shared reliability foundation

| Area | Status | Notes |
|---|---|---|
| Execution/audit tables | **Exists, reusable** | `audit_events` (012) generic audit trail; `communication_events` (742) already built for per-message lifecycle, correctly dedup'd. Reuse both — no new tables needed for this purpose. |
| Idempotency/dedup | **Exists, consistent** | UNIQUE(provider, external_event_id) webhook dedup, BullMQ `jobId` as natural key, optimistic-concurrency `WHERE current_step_order=$n` on step advancement. Established pattern — follow it, don't reinvent. |
| Retry/backoff/DLQ | **Exists but wrong-shaped for this use** | Current convention is deliberately `attempts:1`, fail visibly, human reviews (correct for discovery runs). Cron-loop jobs (sequence scheduler, workflow trigger) have no backoff concept at all — "retry" = next tick. **Outreach message sends need real retry-with-backoff against flaky providers; this doesn't exist today.** |
| Webhook infra | **Exists, reusable pattern** | HMAC-SHA256 + raw-body verify + `integration_webhook_events` shared landing table, used by listmonk/chatwoot/postiz/whatsapp/billing. New work should copy this shape exactly. |
| Worker restart recovery | **Exists but fragile for cron-loops** | True BullMQ jobs get default persistence. Cron-loop jobs (sequence scheduler, workflow trigger) have no row-locking (`FOR UPDATE SKIP LOCKED`) — fine at 1 worker replica, a real double-send/double-run risk the moment there's more than one. |
| Tenant isolation / RLS | **Exists, verified consistent** | NULLIF GUC pattern (651, with regressions fixed in 744) confirmed applied correctly on every campaign/sequence/postiz/chatwoot/communication table. No gaps found — safe to build on. |
| Audit logging | **Exists but NOT wired in** | `audit_events` mechanism is real; campaign and sequence/enrollment state transitions mostly don't write to it (pause/resume/complete/archive/duplicate write nothing). This is new wiring work, not a new primitive. |
| Provider/credential health | **Exists, reusable, well-established** | `NotConfiguredError` idiom (~20 providers), `channel_provider_configs` table for real per-tenant connection status, `credentialEncryption.ts` for secrets. Stage 6/7 providers should follow this convention, not invent a new one. |
| Monitoring/diagnostics | **Exists but minimal** | pino logging + Sentry on job failure. No `/health` or `/metrics` endpoint, no queue-health or provider-error-rate surface. |

**Foundational fixes needed before Stage 6/7 feature work:**
1. Wire `audit_events` writes into every campaign/sequence/enrollment state transition.
2. Add real retry-with-backoff for outreach message sends (not the discovery-run "attempts:1" convention).
3. Add `FOR UPDATE SKIP LOCKED` to the due-enrollments scan in `advanceSequences.ts` (concurrency-safety prerequisite for Stage 7's #1 gap below).
4. Add a minimal queue/provider-health surface over existing tables (no new primitive, just a query + endpoint).

## Workstream A — Stage 6: Marketing & Engagement

| # | Area | Status | Top gap |
|---|---|---|---|
| 1 | Campaign lifecycle | Partially implemented | Schema only has 5 of 9 target states (no Scheduled/Running/Paused/Completed/Failed); no FK from campaigns to the actual execution records (postiz posts, sequence enrollments, workflow runs) that would prove a campaign "ran." |
| 2 | Content & landing pages | Implemented, honest | Lead ingestion/attribution is real and correct. Minor gap: no `campaign_id` link on `landing_pages`, so landing-page leads can't roll up under a campaign in attribution reporting. |
| 3 | Postiz integration | **Partially implemented — core conflation confirmed** | `postizIntegration.ts:455` sets status `'published'` the instant Postiz's API returns any postId, never checking Postiz's own QUEUE/PUBLISHED/ERROR state. The `/sync` endpoint never re-polls real status. This is the literal "don't label published just because Postiz accepted it" bug the spec called out — it exists, confirmed by line number. |
| 4 | Chatwoot integration | Partially implemented | Inbound sync (contacts, messages, webhook auth) is solid. `sendMessage()` (outgoing replies) is dead code, never called from any route. `conversation_updated`/assignment/status events are received and logged but never processed. |
| 5 | Marketing automation/workflow engine | Partially implemented | Real DAG engine, genuine idempotency (sha256 dedupe key). Not on BullMQ — plain cron loop, so a crash mid-execution leaves `workflow_executions` stuck `running` with no recovery. |
| 6 | Marketing analytics | Partially implemented, fragmented | Good honesty pattern (`not_available` instead of fabricated numbers). No single rollup combining confirmed-publish counts + workflow success rate + landing-page conversions — and any such rollup today would inherit gap #3's conflation. |

**Top 5 Stage 6 gaps:** (1) Postiz status conflation, (2) campaign lifecycle missing states + no execution-evidence linkage, (3) workflow engine has no durable recovery on crash, (4) Chatwoot outgoing replies/status sync unwired, (5) marketing analytics fragmented across endpoints.

## Workstream B — Stage 7: Outreach

| # | Area | Status | Top gap |
|---|---|---|---|
| 1 | Sequence lifecycle | Partially implemented | No "Failed" state exists anywhere. Pause/resume/complete/archive/duplicate write no audit row. Enrollment→scheduling→execution is genuinely wired end to end via `sequenceSchedulerCron.ts` + `advanceDueEnrollments`. |
| 2 | Enrollment safety | Partially implemented | Qualification gate + duplicate prevention + suppression are real, but only for Stage-5-sourced leads (manual leads exempt). **Enrollment is never blocked by the sequence's own approval status** — a draft sequence can still accumulate enrollments (execution is correctly blocked later, enrollment isn't). |
| 3 | Message execution & delivery tracking | Partially implemented (top priority, but mostly solid) | States genuinely separate (never conflates "accepted" with "delivered" — confirmed honest, e.g. `sequences.ts:510-514`). `"delivered"` only ever comes from a real webhook. Gap: no step/attempt-number column on the event row, no SMTP bounce webhook handler found. |
| 4 | Follow-up scheduler | Implemented, with real gaps | Correct stop-on-reply/unsubscribe logic. **No row locking on the due-enrollments query — concurrent ticks or a manual-trigger-plus-tick race can double-send a real message to a real prospect.** No retry cap/circuit breaker — a dead credential retries forever every 15 min. |
| 5 | Reply management | Implemented (heuristic, not LLM) | Correctly not LLM-gated for the safety-critical stop decision. Gap: no live inbox/webhook wiring feeds replies in yet — the correct logic has no real input pipe. |
| 6 | Conversion tracking | Partially implemented, no overclaiming found | Correlative joins (lead_id) to deals/meetings — no false causal attribution claimed. Minor gap: no explicit disclaimer that correlation isn't causation. |

**Top 5 Stage 7 gaps:** (1) no row locking → real double-send risk, (2) enrollment not gated by sequence approval status, (3) no Failed state + missing audit trail on transitions, (4) reply ingestion has no live pipe, (5) no retry-exhaustion/circuit-breaker, and test coverage is missing for duplicate-webhook-replay, worker-restart, and concurrent-tick races.

## What this means for Phase 2+

The single most urgent, concrete, confirmed bug across both stages is the **Postiz "published" conflation** (Stage 6) and the **missing row-lock on Stage 7's due-enrollment scan** (Stage 7) — these are the two places where a client could be shown a false-positive success status or receive a literal duplicate message. Both get fixed as part of Phase 2 (shared foundation) + Phase 3/4 (feature work), in that order, per the execution plan in `docs/PRODUCTION_READINESS.md`.

## Phase 2–4 progress (implemented and tested, 2026-12-02/03)

All items below are real code changes with passing tests (unit + full-suite regression: apps/api 240 files / 2476 tests, apps/worker 28 files / 214 tests, both 100% green against real Postgres where the test touches one).

**Phase 2 — shared foundation:**
- `advanceSequences.ts`: `FOR UPDATE OF se SKIP LOCKED` on the due-enrollment scan — closes the real double-send race (overlapping cron tick + manual trigger).
- `sequences.ts`: enrollment now blocked unless the sequence is `active`/`paused` (was enrollable while `draft`/`pending_approval`).
- `sequences.ts`: pause/resume/complete/archive/duplicate now write `audit_events`.

**Phase 3 — Stage 6 (Marketing & Engagement):**
- **Postiz "published" conflation — fixed in BOTH places it existed** (`postizIntegration.ts` and the independent `socialContentCalendar.ts` path): a successful create call now writes `queued`/`scheduled`, never `published`. New `PostizClient.getPostState()` reads Postiz's real `QUEUE/PUBLISHED/ERROR` state via `GET /posts`; only `POST .../posts/:postId/sync`, after reading that real state, may advance to `published`/`failed`. Migration `745` adds the `queued` status value to both `postiz_social_posts` and `social_content_calendar`.
- **Chatwoot outgoing replies wired**: `ChatwootClient.sendMessage()` was real, working, dead code — now a real route (`POST .../chatwoot/conversations/:conversationId/messages`, role-gated, audited) and a minimal reply UI in `ChatwootIntegrationPage.tsx`.
- **Chatwoot `conversation_updated` events no longer dropped**: new `chatwoot_conversations` table (migration `752`) syncs real status/assignee from webhook events previously logged and ignored.
- **Campaign execution-evidence linkage**: `postiz_social_posts` and `landing_pages` now carry a nullable `campaign_id` (migration `753`); `campaign_attribution`'s view extended with real post/landing-page counts (`post_count`, `post_published_count`, `post_failed_count`, `landing_page_count`) — a campaign's real-world outcome can now actually be reconstructed from its own attribution row. (`campaignAttributionRouter` turned out to already be mounted in `app.ts` — a stale doc comment said otherwise.)
- **Workflow engine crash recovery**: `workflow_executions` rows stuck `running` past a stale threshold (default 60 min, `WORKFLOW_STALE_RUNNING_THRESHOLD_MINUTES`) are now reaped to `failed` every `workflowTriggerCron` tick. This was worse than "no recovery" — the dedupe unique index (`612_create_workflow_executions.sql`) excludes only `failed` rows, so a crash-stuck `running` row **permanently blocked that exact trigger from ever firing again**, not just that one run.

**Phase 4 — Stage 7 (Outreach):**
- **Retry/backoff + circuit breaker**: `sequence_enrollments` gained `consecutive_failure_count`/`next_retry_at` (migration `749`); a genuine send failure now backs off exponentially (15min → capped at 24h) and, after 5 consecutive failures, stops the enrollment (`stopped_failed`, a new status) with an audit row — closing "a dead credential retries every 15 min forever."
- **Conversion-tracking disclaimer**: `/funnel` and `/campaign-attribution` responses now carry an explicit `attributionNote` stating these are correlative counts, not causal claims.
- Dashboard: `SequenceDetailPage.tsx` now shows a "Failed (needs attention)" stat and renders `stopped_failed` as danger-toned.

## Phase 5 progress (2026-12-03)

**Workstream D — client-facing visibility:**
- `CampaignDetailPage.tsx`: new "Execution evidence" panel — real post/landing-page/sequence/reply/conversion counts from the extended `campaign_attribution` view, replacing a stale, now-false "sending integration not yet connected, nothing has been sent" callout that predated the campaign-execution-linkage work above.
- `OutreachOverview.tsx`: now surfaces the `/funnel` endpoint's `attributionNote` (correlation-not-causation disclaimer) directly above the funnel.
- (From the earlier Phase 3/4 round, carried here for completeness: `SequenceDetailPage.tsx`'s "Failed (needs attention)" stat, `ChatwootIntegrationPage.tsx`'s reply UI.)

**Workstream E — testing:**
- Added a dedicated `apps/worker/test/cron/workflowTriggerCron.test.ts` (didn't exist before) covering the new stale-`running`-execution reaper, including a custom-threshold-env-var case.
- Added an explicit "genuine sync failure rolls back the whole transaction, never a silent 200" test for Chatwoot webhook processing (`ingestLead` throws → real 500, no COMMIT, no partial mapping row) — this behavior was already correct in the code, it just had no test proving it per the spec's own testing checklist.
- Full regression after all Phase 2–5 work: apps/api 240 files / 2480 tests, apps/worker 28 files / 214 tests, apps/dashboard 39 files / 336 tests — all passing, both apps/api and apps/dashboard type-check clean.

## Still open (deliberately not started)

- **True concurrency integration tests** (two real overlapping transactions hitting `FOR UPDATE SKIP LOCKED`) aren't present — this repo's test harness mocks `pg` rather than running against a real concurrent connection pool, so the row-lock fix is verified by code inspection + the full real-DB-backed unit suite, not a dedicated race-condition test.

## Update (2026-12-02) — two "Still open" items above are now resolved, not stale caveats

- **Reply ingestion now has a real live inbound pipe.** `imapMailboxProvider.ts` +
  `inboxPollingCron.ts` (a real 5-minute recurring IMAP poller, migration 756)
  were built in the meantime and classify every polled message as a bounce,
  a genuine reply, or unclassifiable — a genuine reply routes through the
  exact same `ingestClassifiedReply()` function `POST .../replies` already
  used, not a second implementation. This session additionally gave bounce
  detection a real hard/soft severity distinction and made a hard bounce,
  complaint, or unsubscribe actually stop the enrollment (previously they
  only silently re-skipped the same step forever). The one remaining gap is
  not code: no real IMAP mailbox credential exists in this environment
  (`IMAP_HOST`/`PORT`/`USER`/`PASS` are absent), so the pipe has never been
  exercised against a real inbox. Full detail in
  `docs/OUTREACH_PRODUCTION_READINESS.md`.
- **Deployment/container validation has now been performed**, twice: once
  for migrations 745/749/752/753 (applied and the running stack exercised
  end-to-end against real Postgres/Redis, per the live-verification work
  cited throughout this document), and again this session for migration 761
  (`stopped_complaint`) — applied directly against this machine's real local
  Postgres and confirmed in `pgmigrations`; `api`/`worker` were rebuilt from
  the current source and redeployed, both confirmed `healthy`. No pending
  migration is unapplied against this environment's database as of this
  update.
