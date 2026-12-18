import type pg from "pg";
import { runOptional, firstCount } from "./pgOptional.js";

/**
 * Growth Journey: the 7 guided onboarding/growth stages shown in the
 * dashboard's journey widget (apps/api/src/routes/journey.ts) and used by
 * the one growth-advisor rule that nudges a user toward the next
 * incomplete stage (apps/api/src/lib/growthAdvisor.ts's
 * firstIncompleteJourneyStageRule). Pulled out into this one shared module
 * so both callers compute completion identically — never two independently
 * maintained copies of the same "is this stage done" logic.
 *
 * Every signal here is a small, explicit COUNT/EXISTS query against real
 * tables already in this schema, run through pgOptional.ts's runOptional so
 * a table that doesn't exist yet in a given environment degrades to
 * "not_started" with an honest evidence string instead of throwing — same
 * defensive convention as nextBestAction.ts / growthAdvisor.ts.
 */

// Expanded from the original 7 to 9 stages (master spec Section 5A: nine
// stages in the guided Growth Journey). Two genuinely new real-data stages
// were added — `visitor_analytics` (site visit tracking, previously not a
// journey stage at all) and `outreach` (sequence-based outreach, previously
// folded invisibly into `marketing_engagement`) — rather than renaming any
// existing key, so no existing `journey_progress.stage_key` dismissal row,
// `pageGuides.ts` stage tag, or test fixture silently breaks. `lead_generation`
// and `sales_conversion`'s signals were *broadened* (more real evidence
// OR'd in — see each function's comment) to reflect that this codebase's
// real "prospect discovery" and "conversations" features already exist
// under those stages' umbrellas, without changing their keys or labels.
// See docs/DECISIONS.md-style reasoning in the PR/handback notes for the
// full read of journeyStages.ts that produced this mapping.
export const JOURNEY_STAGE_KEYS = [
  "business_setup",
  "market_intelligence",
  "visitor_analytics",
  "icp",
  "lead_generation",
  "marketing_engagement",
  "outreach",
  "sales_conversion",
  "growth_optimization",
] as const;

export type JourneyStageKey = (typeof JOURNEY_STAGE_KEYS)[number];

// "in_progress" added for the nine-stage visual Growth Journey redesign —
// genuine partial-activity evidence, never a fabricated percentage. Only
// added where a REAL, already-queried signal distinguishes "some real work
// started" from "nothing at all" without changing any existing stage's
// `completed` boundary (so no previously-completed project silently
// regresses, and no existing test fixture's "completed" outcome changes).
// Not every stage has such a signal today — business_setup, icp, and
// lead_generation do; the other six remain the same real binary
// not_started/completed distinction they always were, which is itself
// honest (there is no genuine persisted "partial" evidence to report for
// them yet) rather than an invented three-way split for its own sake.
export type JourneyStageStatus = "not_started" | "in_progress" | "completed";

export interface JourneyStageSignal {
  key: JourneyStageKey;
  status: JourneyStageStatus;
  evidence: string;
}

export const JOURNEY_STAGE_LABELS: Record<JourneyStageKey, string> = {
  business_setup: "Business Setup",
  market_intelligence: "Website & SEO Analysis",
  visitor_analytics: "Visitor Analytics",
  icp: "Ideal Customer Profile",
  lead_generation: "Lead Generation & Prospect Discovery",
  marketing_engagement: "Marketing Campaigns",
  outreach: "Outreach",
  sales_conversion: "CRM & Conversations",
  growth_optimization: "Growth Optimization",
};

// The real route a user should be pointed at to work on each stage — used
// both by the frontend (via GET .../journey) and the growth-advisor rule's
// suggestedAction.
export const JOURNEY_STAGE_ROUTES: Record<JourneyStageKey, string> = {
  business_setup: "profile",
  market_intelligence: "market-intelligence",
  visitor_analytics: "site-analytics",
  icp: "icp-profiles",
  lead_generation: "leads",
  marketing_engagement: "campaigns",
  outreach: "sequences",
  sales_conversion: "deals",
  growth_optimization: "growth-experiments",
};

// ---------------------------------------------------------------------------
// 1. business_setup — a project_profiles row exists with both a
// website_url and a value_proposition set (006_create_project_profiles.sql).
async function businessSetupSignal(
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
): Promise<JourneyStageSignal> {
  const result = await runOptional<{ website_url: string | null; value_proposition: string | null }>(
    tenantDb,
    `SELECT website_url, value_proposition FROM project_profiles WHERE tenant_id = $1 AND project_id = $2`,
    [tenantId, projectId],
    "project_profiles",
  );
  if (result.degraded) {
    return { key: "business_setup", status: "not_started", evidence: "project_profiles table not available yet" };
  }
  const row = result.rows[0];
  if (!row) {
    return { key: "business_setup", status: "not_started", evidence: "no business profile saved yet" };
  }
  const hasWebsite = row.website_url !== null && row.website_url !== "";
  const hasValueProp = row.value_proposition !== null && row.value_proposition !== "";
  if (hasWebsite && hasValueProp) {
    return { key: "business_setup", status: "completed", evidence: "business profile has a website URL and a value proposition" };
  }
  const missing = [!hasWebsite && "website URL", !hasValueProp && "value proposition"].filter(Boolean).join(" and ");
  // A real, persisted project_profiles row already exists — real work has
  // genuinely started, it just isn't done yet. Distinct from "no row at
  // all" below, which is a real not_started.
  return { key: "business_setup", status: "in_progress", evidence: `business profile is missing its ${missing}` };
}

// ---------------------------------------------------------------------------
// 2. market_intelligence — at least one competitor is tracked, OR a
// competitor snapshot has been crawled, OR a growth analysis has been run
// for this project (096_create_competitors.sql, 097_create_competitor_snapshots.sql,
// 260_create_growth_analyses.sql).
async function marketIntelligenceSignal(
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
): Promise<JourneyStageSignal> {
  const competitors = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count FROM competitors WHERE tenant_id = $1 AND project_id = $2`,
    [tenantId, projectId],
    "competitors",
  );
  const snapshots = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count
     FROM competitor_snapshots cs
     JOIN competitors c ON c.id = cs.competitor_id AND c.tenant_id = cs.tenant_id
     WHERE cs.tenant_id = $1 AND c.project_id = $2`,
    [tenantId, projectId],
    "competitor_snapshots",
  );
  const analyses = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count FROM growth_analyses WHERE tenant_id = $1 AND project_id = $2`,
    [tenantId, projectId],
    "growth_analyses",
  );

  const competitorCount = competitors.degraded ? 0 : firstCount(competitors);
  const snapshotCount = snapshots.degraded ? 0 : firstCount(snapshots);
  const analysisCount = analyses.degraded ? 0 : firstCount(analyses);

  if (competitorCount > 0 || snapshotCount > 0 || analysisCount > 0) {
    const parts = [
      competitorCount > 0 && `${competitorCount} competitor(s) tracked`,
      snapshotCount > 0 && `${snapshotCount} competitor snapshot(s) crawled`,
      analysisCount > 0 && `${analysisCount} growth analysis/analyses run`,
    ].filter(Boolean);
    return { key: "market_intelligence", status: "completed", evidence: parts.join(", ") };
  }
  return {
    key: "market_intelligence",
    status: "not_started",
    evidence: "0 competitors tracked, 0 competitor snapshots, 0 growth analyses run",
  };
}

// ---------------------------------------------------------------------------
// visitor_analytics — EITHER a real diagnostic tracking event has been
// verified end-to-end (project_profiles.tracking_verified_at, set exactly
// once by lib/testWebsiteConnection.ts's trackingVerified check — see
// migration 734's header comment), OR the website tracking widget has
// actually recorded a real visitor session/visitor
// (500_create_site_visitors.sql, 501_create_site_sessions.sql). The first
// path is deliberately NOT gated on a real human visitor ever arriving
// (Growth Journey Stage 3 fix spec: "a user must NOT wait for their first
// real visitor to complete Stage 3") — a verified-working installation is a
// real, independently-sufficient technical milestone. The second path is
// kept as-is so a tenant whose traffic was already flowing before this fix
// shipped (and therefore never ran/needed the newer verification check)
// still correctly completes this stage, never regressing.
async function visitorAnalyticsSignal(
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
): Promise<JourneyStageSignal> {
  const verification = await runOptional<{ tracking_verified_at: string | null }>(
    tenantDb,
    `SELECT tracking_verified_at FROM project_profiles WHERE tenant_id = $1 AND project_id = $2`,
    [tenantId, projectId],
    "project_profiles",
  );
  const trackingVerifiedAt = verification.degraded ? null : (verification.rows[0]?.tracking_verified_at ?? null);
  if (trackingVerifiedAt) {
    return {
      key: "visitor_analytics",
      status: "completed",
      evidence: `tracking setup verified at ${trackingVerifiedAt} (real diagnostic event accepted)`,
    };
  }

  const sessions = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count FROM site_sessions WHERE tenant_id = $1 AND project_id = $2`,
    [tenantId, projectId],
    "site_sessions",
  );
  const visitors = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count FROM site_visitors WHERE tenant_id = $1 AND project_id = $2`,
    [tenantId, projectId],
    "site_visitors",
  );

  const sessionCount = sessions.degraded ? 0 : firstCount(sessions);
  const visitorCount = visitors.degraded ? 0 : firstCount(visitors);

  if (sessionCount > 0 || visitorCount > 0) {
    const parts = [
      sessionCount > 0 && `${sessionCount} tracked session(s)`,
      visitorCount > 0 && `${visitorCount} tracked visitor(s)`,
    ].filter(Boolean);
    return { key: "visitor_analytics", status: "completed", evidence: parts.join(", ") };
  }
  return {
    key: "visitor_analytics",
    status: "not_started",
    evidence: "tracking setup not verified yet, 0 tracked sessions, 0 tracked visitors — install the website tracking widget",
  };
}

// ---------------------------------------------------------------------------
// 3. icp — a primary icp_profiles row exists for this project
// (007_create_icp_profiles.sql's is_primary boolean column).
async function icpSignal(tenantDb: pg.PoolClient, tenantId: string, projectId: string): Promise<JourneyStageSignal> {
  const result = await runOptional<{ total: number; primary_count: number }>(
    tenantDb,
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE is_primary)::int AS primary_count
     FROM icp_profiles WHERE tenant_id = $1 AND project_id = $2`,
    [tenantId, projectId],
    "icp_profiles",
  );
  if (result.degraded) {
    return { key: "icp", status: "not_started", evidence: "icp_profiles table not available yet" };
  }
  const row = result.rows[0];
  const total = row?.total ?? 0;
  const primaryCount = row?.primary_count ?? 0;
  if (primaryCount > 0) {
    return { key: "icp", status: "completed", evidence: `${primaryCount} primary ICP profile set (${total} total)` };
  }
  if (total > 0) {
    // Real, persisted draft ICP profile(s) exist — genuine partial progress,
    // just not finalized as primary yet.
    return { key: "icp", status: "in_progress", evidence: `${total} ICP profile(s) exist but none marked primary` };
  }
  return { key: "icp", status: "not_started", evidence: "no ICP profile created yet" };
}

// ---------------------------------------------------------------------------
// 4. lead_generation — at least one lead has a computed lead_scores row
// (015_create_leads.sql, 032_create_lead_scores.sql), OR at least one
// organization has been found via the Prospect Discovery feature
// (027_create_discovered_organizations.sql). Broadened (not renamed) to
// cover both "found new prospects" and "scored existing leads" — read
// discoveryRun.ts/discovery.ts, confirmed real and already shipped in this
// codebase, before concluding scoring was the only real signal here.
async function leadGenerationSignal(
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
): Promise<JourneyStageSignal> {
  const scored = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count
     FROM lead_scores ls
     JOIN leads l ON l.id = ls.lead_id
     WHERE ls.tenant_id = $1 AND l.project_id = $2`,
    [tenantId, projectId],
    "leads/lead_scores",
  );
  const discovered = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count FROM discovered_organizations WHERE tenant_id = $1 AND project_id = $2`,
    [tenantId, projectId],
    "discovered_organizations",
  );

  const scoredCount = scored.degraded ? 0 : firstCount(scored);
  const discoveredCount = discovered.degraded ? 0 : firstCount(discovered);

  if (scoredCount > 0 || discoveredCount > 0) {
    const parts = [
      scoredCount > 0 && `${scoredCount} scored lead(s)`,
      discoveredCount > 0 && `${discoveredCount} discovered organization(s)`,
    ].filter(Boolean);
    return { key: "lead_generation", status: "completed", evidence: parts.join(", ") };
  }

  // Real, persisted evidence that discovery work has genuinely started even
  // though nothing has been found/scored yet: either weekly discovery
  // automation is turned on, or a real discovery run is currently pending/
  // running (719_create_weekly_discovery_automation.sql) — never inferred,
  // never a guess at "effort."
  const automationEnabled = await runOptional<{ enabled: boolean }>(
    tenantDb,
    `SELECT enabled FROM discovery_automation_settings WHERE tenant_id = $1 AND project_id = $2`,
    [tenantId, projectId],
    "discovery_automation_settings",
  );
  const activeRuns = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count FROM weekly_discovery_runs
     WHERE tenant_id = $1 AND project_id = $2 AND status IN ('pending', 'running')`,
    [tenantId, projectId],
    "weekly_discovery_runs",
  );
  const isAutomationEnabled = !automationEnabled.degraded && automationEnabled.rows[0]?.enabled === true;
  const activeRunCount = activeRuns.degraded ? 0 : firstCount(activeRuns);

  if (isAutomationEnabled || activeRunCount > 0) {
    const parts = [
      isAutomationEnabled && "weekly discovery automation is enabled",
      activeRunCount > 0 && `${activeRunCount} discovery run(s) currently pending/running`,
    ].filter(Boolean);
    return { key: "lead_generation", status: "in_progress", evidence: parts.join(", ") };
  }

  return {
    key: "lead_generation",
    status: "not_started",
    evidence: "0 scored leads, 0 discovered organizations",
  };
}

// ---------------------------------------------------------------------------
// 5. marketing_engagement — a campaign, a landing page, or a content
// calendar item exists for this project (020_create_campaigns.sql,
// 263_create_landing_pages.sql, 071/072_create_content_calendars(_items).sql).
async function marketingEngagementSignal(
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
): Promise<JourneyStageSignal> {
  const campaigns = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count FROM campaigns WHERE tenant_id = $1 AND project_id = $2`,
    [tenantId, projectId],
    "campaigns",
  );
  const landingPages = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count FROM landing_pages WHERE tenant_id = $1 AND project_id = $2`,
    [tenantId, projectId],
    "landing_pages",
  );
  const contentItems = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count
     FROM content_calendar_items ci
     JOIN content_calendars cc ON cc.id = ci.calendar_id AND cc.tenant_id = ci.tenant_id
     WHERE ci.tenant_id = $1 AND cc.project_id = $2`,
    [tenantId, projectId],
    "content_calendar_items",
  );

  const campaignCount = campaigns.degraded ? 0 : firstCount(campaigns);
  const landingPageCount = landingPages.degraded ? 0 : firstCount(landingPages);
  const contentItemCount = contentItems.degraded ? 0 : firstCount(contentItems);

  if (campaignCount > 0 || landingPageCount > 0 || contentItemCount > 0) {
    const parts = [
      campaignCount > 0 && `${campaignCount} campaign(s)`,
      landingPageCount > 0 && `${landingPageCount} landing page(s)`,
      contentItemCount > 0 && `${contentItemCount} content calendar item(s)`,
    ].filter(Boolean);
    return { key: "marketing_engagement", status: "completed", evidence: parts.join(", ") };
  }
  return {
    key: "marketing_engagement",
    status: "not_started",
    evidence: "0 campaigns, 0 landing pages, 0 content calendar items",
  };
}

// ---------------------------------------------------------------------------
// outreach — at least one outreach sequence has been created, or a lead has
// actually been enrolled into one (046_create_sequences.sql,
// 048_create_sequence_enrollments.sql). Pulled out as its own stage because
// sequence-based outreach is a real, separately-built feature from drafting
// a campaign/landing page (marketing_engagement, above) — see
// apps/api/src/routes/sequences.ts and lib/advanceSequences.ts.
// sequence_enrollments has no project_id column of its own (only
// tenant_id + sequence_id), so enrollment count is scoped by joining back to
// sequences for project_id.
async function outreachSignal(tenantDb: pg.PoolClient, tenantId: string, projectId: string): Promise<JourneyStageSignal> {
  const sequences = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count FROM sequences WHERE tenant_id = $1 AND project_id = $2`,
    [tenantId, projectId],
    "sequences",
  );
  const enrollments = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count
     FROM sequence_enrollments se
     JOIN sequences s ON s.id = se.sequence_id AND s.tenant_id = se.tenant_id
     WHERE se.tenant_id = $1 AND s.project_id = $2`,
    [tenantId, projectId],
    "sequence_enrollments",
  );

  const sequenceCount = sequences.degraded ? 0 : firstCount(sequences);
  const enrollmentCount = enrollments.degraded ? 0 : firstCount(enrollments);

  if (sequenceCount > 0 || enrollmentCount > 0) {
    const parts = [
      sequenceCount > 0 && `${sequenceCount} outreach sequence(s)`,
      enrollmentCount > 0 && `${enrollmentCount} lead(s) enrolled`,
    ].filter(Boolean);
    return { key: "outreach", status: "completed", evidence: parts.join(", ") };
  }
  return { key: "outreach", status: "not_started", evidence: "0 outreach sequences, 0 leads enrolled" };
}

// ---------------------------------------------------------------------------
// 6. sales_conversion — THREE separate, intentionally-not-conflated
// concepts (Growth Journey Stage 8/9 fix — see
// packages/db/migrations/730_create_sales_pipeline_setup.sql's header):
//
//   A. "sales setup completed" — sales_pipeline_setup has an activated_at
//      row for this project. This is the ONLY thing basic stage completion
//      requires: a user who reviewed and activated their pipeline, with
//      zero deals/conversations/tasks yet, now correctly completes this
//      stage (previously impossible — the old signal required real
//      activity to exist at all).
//   B. "sales activity started" — a real deal/conversation/task exists.
//      Still an independent, OR'd-in way to complete the stage (preserves
//      every pre-existing tenant that already has real CRM activity but
//      never clicked an "activate pipeline" button that didn't exist yet —
//      see the dealCount>0 branch below, kept byte-for-byte identical to
//      the pre-fix behavior/evidence string an existing test asserts on).
//   C. "sales outcome achieved" — a deal has actually reached won/lost.
//      NOT required for completion either; exposed only as richer evidence
//      text when present, since a won/lost outcome is strictly more
//      newsworthy than an open deal.
//
// Completion is A OR B (never required together) — exactly the spec's "do
// NOT require an existing deal/conversation/task/revenue for basic
// completion" while never regressing a tenant whose completion already
// rested on real activity.
async function salesConversionSignal(
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
): Promise<JourneyStageSignal> {
  const deals = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count FROM deals WHERE tenant_id = $1 AND project_id = $2`,
    [tenantId, projectId],
    "deals",
  );
  const wonLostDeals = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count FROM deals WHERE tenant_id = $1 AND project_id = $2 AND stage IN ('won', 'lost')`,
    [tenantId, projectId],
    "deals",
  );
  const conversations = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count FROM chatbot_conversations WHERE tenant_id = $1 AND project_id = $2`,
    [tenantId, projectId],
    "chatbot_conversations",
  );
  const tasks = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count FROM crm_tasks WHERE tenant_id = $1 AND project_id = $2`,
    [tenantId, projectId],
    "crm_tasks",
  );
  const pipelineSetup = await runOptional<{ activated_at: string }>(
    tenantDb,
    `SELECT activated_at FROM sales_pipeline_setup WHERE tenant_id = $1 AND project_id = $2`,
    [tenantId, projectId],
    "sales_pipeline_setup",
  );

  const dealCount = deals.degraded ? 0 : firstCount(deals);
  const wonLostCount = wonLostDeals.degraded ? 0 : firstCount(wonLostDeals);
  const conversationCount = conversations.degraded ? 0 : firstCount(conversations);
  const taskCount = tasks.degraded ? 0 : firstCount(tasks);
  const setupActivated = !pipelineSetup.degraded && pipelineSetup.rows.length > 0;

  if (dealCount > 0) {
    // Keep the exact original evidence sentence when a deal exists — this is
    // the primary, most-common path and the one an existing test asserts on
    // verbatim. Outcome evidence (concept C) is appended, never substituted,
    // so this sentence's leading text is unchanged for any existing caller
    // that does a prefix/substring check.
    const outcomeSuffix = wonLostCount > 0 ? `, ${wonLostCount} reached won/lost` : "";
    return {
      key: "sales_conversion",
      status: "completed",
      evidence: `${dealCount} deal(s) in the pipeline${outcomeSuffix}`,
    };
  }
  if (conversationCount > 0 || taskCount > 0) {
    const parts = [
      conversationCount > 0 && `${conversationCount} chatbot conversation(s)`,
      taskCount > 0 && `${taskCount} CRM task(s)`,
    ].filter(Boolean);
    return { key: "sales_conversion", status: "completed", evidence: parts.join(", ") };
  }
  if (setupActivated) {
    // Concept A alone: the user configured/activated their sales pipeline
    // but has no deals/conversations/tasks yet — a real, honest, completed
    // "basic setup" state, not a fabricated activity count.
    return {
      key: "sales_conversion",
      status: "completed",
      evidence: "sales pipeline set up and ready — no deals, conversations or CRM tasks yet",
    };
  }
  return {
    key: "sales_conversion",
    status: "not_started",
    evidence: "0 deals in the pipeline, 0 conversations, 0 CRM tasks",
  };
}

// ---------------------------------------------------------------------------
// 7. growth_optimization — a growth experiment exists, or the AI Growth
// Advisor has produced at least one real recommendation, for this project
// (642_create_growth_experiments.sql, 432_create_growth_advisor_recommendations.sql).
// Previously this signal also counted site_sessions; that evidence moved to
// the new, earlier visitor_analytics stage (above) once "traffic is
// flowing" became its own stage, so growth_optimization's own signal was
// recentred on analysis/optimization in progress — growth_advisor_recommendations
// is a stronger, more specific "the AI has actually looked at your real data
// and found something" signal than a visitor count would be here.
async function growthOptimizationSignal(
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
): Promise<JourneyStageSignal> {
  const experiments = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count FROM growth_experiments WHERE tenant_id = $1 AND project_id = $2`,
    [tenantId, projectId],
    "growth_experiments",
  );
  const recommendations = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count FROM growth_advisor_recommendations WHERE tenant_id = $1 AND project_id = $2`,
    [tenantId, projectId],
    "growth_advisor_recommendations",
  );

  const experimentCount = experiments.degraded ? 0 : firstCount(experiments);
  const recommendationCount = recommendations.degraded ? 0 : firstCount(recommendations);

  if (experimentCount > 0 || recommendationCount > 0) {
    const parts = [
      experimentCount > 0 && `${experimentCount} growth experiment(s)`,
      recommendationCount > 0 && `${recommendationCount} growth advisor recommendation(s)`,
    ].filter(Boolean);
    return { key: "growth_optimization", status: "completed", evidence: parts.join(", ") };
  }
  return {
    key: "growth_optimization",
    status: "not_started",
    evidence: "0 growth experiments, 0 growth advisor recommendations",
  };
}

const SIGNAL_FNS: Record<
  JourneyStageKey,
  (tenantDb: pg.PoolClient, tenantId: string, projectId: string) => Promise<JourneyStageSignal>
> = {
  business_setup: businessSetupSignal,
  market_intelligence: marketIntelligenceSignal,
  visitor_analytics: visitorAnalyticsSignal,
  icp: icpSignal,
  lead_generation: leadGenerationSignal,
  marketing_engagement: marketingEngagementSignal,
  outreach: outreachSignal,
  sales_conversion: salesConversionSignal,
  growth_optimization: growthOptimizationSignal,
};

/**
 * Computes every stage's live completion signal, in the fixed order
 * JOURNEY_STAGE_KEYS defines. Callers on a shared tenantDb client must run
 * this sequentially (it is — each signal's own runOptional calls are
 * awaited one at a time), same constraint pgOptional.ts documents.
 */
export async function computeAllJourneyStageSignals(
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
): Promise<JourneyStageSignal[]> {
  const signals: JourneyStageSignal[] = [];
  for (const key of JOURNEY_STAGE_KEYS) {
    signals.push(await SIGNAL_FNS[key](tenantDb, tenantId, projectId));
  }
  return signals;
}

/**
 * The single first stage (in JOURNEY_STAGE_KEYS order) that is both
 * not-completed and not-dismissed by `userId` — used by the growth-advisor
 * rule to recommend exactly one "next step" stage. Returns null if every
 * stage is either completed or dismissed.
 */
export async function findFirstIncompleteUndismissedStage(
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
  userId: string,
): Promise<JourneyStageSignal | null> {
  const signals = await computeAllJourneyStageSignals(tenantDb, tenantId, projectId);

  const dismissed = await runOptional<{ stage_key: string }>(
    tenantDb,
    `SELECT stage_key FROM journey_progress
     WHERE tenant_id = $1 AND project_id = $2 AND user_id = $3 AND dismissed_at IS NOT NULL`,
    [tenantId, projectId, userId],
    "journey_progress",
  );
  const dismissedKeys = new Set(dismissed.degraded ? [] : dismissed.rows.map((r) => r.stage_key));

  for (const signal of signals) {
    if (signal.status !== "completed" && !dismissedKeys.has(signal.key)) {
      return signal;
    }
  }
  return null;
}
