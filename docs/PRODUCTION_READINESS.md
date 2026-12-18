# DevLauch — First Customer Production Readiness: Audit Reconciliation and Execution

## Objective

We have completed a nine-stage production-readiness audit and subsequently implemented additional changes, including:

- Migration 742: communication_events execution ledger.
- Migration 743: WhatsApp webhook tenant resolution.
- Migration 744: existing concurrent migration work.
- Stage 5 enrollment and send-time qualification gate.
- Deterministic primary ICP selection.
- ICP primary replacement handling.
- LLM budget enforcement improvements.
- AI output grounding checks.
- WhatsApp delivery webhook integration.

The goal is to make DevLauch work end-to-end for one real customer.

## Phase 1 — Reconcile current state

Do not assume the December 1–2 audit is still fully current.

Compare every audit finding against the actual current code, migrations, database and running containers.

Explicitly recheck:

1. Stage 2 tenant-membership denial error path.
2. Stage 3 tracking configuration, live browser ingestion and RLS migration drift.
3. Stage 4 approved ICP uniqueness, primary selection and journey completion.
4. Stage 5 promotion qualification, decision-maker discovery and contact verification.
5. Stage 6 campaign execution, workflow initialization and audience-segment cron.
6. Stage 7 SMTP environment configuration, communication_events and real provider capability.
7. Stage 8 stalled-deal cron under the actual production role.
8. Stage 9 analytics accuracy and remaining reporting gaps.

For each finding, classify it as:
- Already fixed and live-verified.
- Fixed in code but not deployed.
- Still broken.
- Partially fixed.
- Blocked by external credentials.
- Superseded by a newer implementation.

Do not redo completed work.

## Phase 2 — P0 implementation

Prioritize the following in order.

### P0.1 — Stage 5 Prospect Discovery

- Investigate the 2.4% decision-maker lookup rate.
- Improve relevant-role discovery and evidence.
- Improve contact verification depth.
- Ensure discovered organizations cannot become qualified CRM leads without the strict qualification gate.
- Connect promotion to the unified lead-ingestion and workflow-event pipeline.
- Preserve audit evidence and never invent missing information.

### P0.2 — Stage 7 Outreach

- Verify all SMTP variables inside the running API container without printing values.
- Confirm actual message attempts and provider acceptance.
- Verify delivery/bounce events where the provider supports them.
- Test WhatsApp webhook processing with signed test events.
- Verify reply matching and follow-up stopping rules.
- Verify CRM linkage and accurate funnel counts.

Do not send to real prospects without approval.

### P0.3 — Stage 6 Marketing & Engagement

- Verify campaign lifecycle through actual execution.
- Verify Postiz publishing and Chatwoot synchronization.
- Confirm audience segment cron creates real membership records.
- Verify seeded workflows are applied when intended.
- Ensure discovery and marketing leads trigger the same unified event pipeline.

### P0.4 — Stage 4 and Stage 8

- Enforce one authoritative approved ICP per project safely.
- Make approval and journey completion consistent.
- Repair stalled-deal detection without relying on RLS bypass.
- Verify follow-up task creation using the real application database role.

## Phase 3 — Stage 3 and Stage 9

- Verify real tracking on the pilot website.
- Repair migration-file/live-database RLS drift.
- Verify analytics derive from actual events.
- Verify revenue and conversion reporting against real CRM records.

## Engineering constraints

- Preserve existing work and customer data.
- Do not recreate existing systems.
- Use safe additive migrations.
- Do not run destructive database operations.
- Do not expose credentials or secret fragments.
- Avoid competing Docker builds and container restarts.
- Use isolated worktrees for parallel agents.
- Do not send external communications without explicit approval.
- Distinguish tests with mocks from real provider validation.

## Final acceptance

Run a real, controlled end-to-end test:

Business profile
→ market research
→ real website visitor
→ approved ICP
→ qualified prospect
→ marketing or outreach
→ provider-confirmed execution
→ reply/conversation
→ CRM deal
→ measured conversion.

Produce evidence for every handoff.

The final report must answer:

Can the pilot customer use DevLauch to acquire, manage and convert their own clients reliably?

Do not claim success based on nine completed UI stages, passing unit tests or healthy containers alone.