import type pg from "pg";
import { computeDealHealthForDeal } from "./dealHealth.js";
import { STAGE_STALL_THRESHOLD_DAYS, type DealStage } from "./salesPipeline.js";
import {
  computeAllJourneyStageSignals,
  JOURNEY_STAGE_LABELS,
  JOURNEY_STAGE_ROUTES,
  type JourneyStageKey,
} from "./journeyStages.js";
import { runOptional, firstCount } from "./pgOptional.js";
import { extractPricingSignals } from "./positioningInsights.js";
import type { SnapshotPage } from "./competitorChangeDetection.js";

/**
 * AI Growth Advisor: a small set of deterministic rules, each backed by one
 * real SQL aggregation against genuinely existing tables — never an LLM
 * call, never an invented number. Same honesty convention as every other
 * "AI agent" in this codebase (growthAnalyzer.ts, marketingQa.ts,
 * nextBestAction.ts).
 *
 * Every rule requires a real minimum sample size before it can fire, so a
 * tenant with too little data never gets a noisy/statistically-meaningless
 * recommendation. A rule that can match more than one concrete entity in a
 * project (a specific prospecting campaign, a specific landing page) returns
 * one Recommendation per matching entity, with the entity's id folded into
 * `ruleKey` (e.g. `high_invalid_email_rate:<campaignId>`) so each instance
 * upserts independently in runGrowthAdvisor below. A project-level,
 * singleton rule (e.g. `too_many_unassigned_leads`) returns at most one.
 *
 * Explicitly NOT implemented here, and why (see docs/FEATURE_STATUS.md's own
 * documented gaps for the same honesty convention):
 *   - "Landing page traffic but few leads" / generic website traffic vs.
 *     lead-volume rule — no real pageview/visitor-tracking table exists
 *     outside of landing_page_events (which is scoped to a specific landing
 *     page's own page_view/form_submit events, used by the
 *     weak_landing_page_conversion rule below). FEATURE_STATUS.md already
 *     documents this exact gap: "the existing 'website traffic' number is a
 *     UTM/lead proxy, not real analytics." Fabricating a generic traffic
 *     number here would violate the platform's no-fabrication rule.
 *   - "Campaign generates meetings but few opportunities" — meetings and
 *     deals both key off `lead_id` only; there is no `campaign_id` column on
 *     either table, and the existing `campaign_attribution` view (migration
 *     276) rolls up campaign_members/sequence_enrollments/lead_replies, not
 *     meetings/deals. Computing "meetings per campaign" would require
 *     inventing a join this schema doesn't support — skipped rather than
 *     faked.
 */

export type RecommendationSeverity = "low" | "medium" | "high";

/**
 * Always an ESTIMATE, always labeled as one — Section 4's "expected impact
 * labeled as an estimate" requirement. `basis` names the real counts the
 * estimate was derived from (never invented); `estimate` is a plain-
 * language, non-numeric-precision statement — this codebase has no
 * A/B-tested, verified before/after number to attach a precise percentage
 * to, so none is fabricated here.
 */
export interface ExpectedImpact {
  metric: string;
  direction: "increase" | "decrease";
  estimate: string;
  basis: string;
}

/**
 * A reproducible, bounded function of a rule's own real sample size versus
 * its own documented minimum-sample threshold — NOT a statistical p-value
 * or confidence interval. Deliberately conservative (never above 0.9) and
 * deliberately not computed for every rule: a caller only attaches this
 * when the rule's firing condition is itself a rate over a real sample
 * size ("confidence where supportable," not confidence always).
 */
export function estimateConfidenceFromSampleSize(sampleSize: number, minSampleSize: number): number {
  if (minSampleSize <= 0 || sampleSize < minSampleSize) return 0.5;
  const ratio = (sampleSize - minSampleSize) / (minSampleSize * 4);
  const bounded = Math.max(0, Math.min(1, ratio));
  return Math.round((0.5 + 0.4 * bounded) * 1000) / 1000;
}

export interface RecommendationInput {
  ruleKey: string;
  severity: RecommendationSeverity;
  title: string;
  description: string;
  evidence: Record<string, unknown>;
  suggestedAction?: Record<string, unknown> | null;
  /** Which real Growth Journey stage (journeyStages.ts) this problem most relates to. Omit when no single stage fits. */
  relatedGrowthStage?: JourneyStageKey | null;
  /** 0..1, heuristic (see estimateConfidenceFromSampleSize) — omit entirely when not supportable, never guessed. */
  confidence?: number | null;
  expectedImpact?: ExpectedImpact | null;
}

export type GrowthAdvisorRule = (
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
) => Promise<RecommendationInput[]>;

// ---------------------------------------------------------------------------
// Rule 1: a prospecting campaign's discovered contacts have a high invalid-
// email rate. Backed by prospecting_campaigns (323_create_prospecting_
// campaigns.sql) -> discovered_organizations.prospecting_campaign_id ->
// discovered_contacts.verification_status (set by apps/api/src/lib/
// emailVerification.ts's real DNS/MX + syntax check). Requires at least 20
// contacts with an email before it can fire, so one or two bad addresses on
// a brand-new campaign never trips it.
const MIN_EMAIL_SAMPLE = 20;
const INVALID_EMAIL_RATE_THRESHOLD = 0.2;

export const highInvalidEmailRateRule: GrowthAdvisorRule = async (tenantDb, tenantId, projectId) => {
  const result = await tenantDb.query<{
    campaign_id: string;
    campaign_name: string;
    total_with_email: string;
    invalid_count: string;
  }>(
    `SELECT pc.id AS campaign_id, pc.name AS campaign_name,
            count(dc.id) FILTER (WHERE dc.email IS NOT NULL) AS total_with_email,
            count(dc.id) FILTER (WHERE dc.email IS NOT NULL AND dc.verification_status = 'invalid') AS invalid_count
     FROM prospecting_campaigns pc
     JOIN discovered_organizations do_ ON do_.prospecting_campaign_id = pc.id AND do_.tenant_id = pc.tenant_id
     JOIN discovered_contacts dc ON dc.organization_id = do_.id AND dc.tenant_id = pc.tenant_id
     WHERE pc.tenant_id = $1 AND pc.project_id = $2
     GROUP BY pc.id, pc.name`,
    [tenantId, projectId],
  );

  const recommendations: RecommendationInput[] = [];
  for (const row of result.rows) {
    const totalWithEmail = Number(row.total_with_email);
    const invalidCount = Number(row.invalid_count);
    if (totalWithEmail < MIN_EMAIL_SAMPLE) continue;
    const invalidRate = invalidCount / totalWithEmail;
    if (invalidRate <= INVALID_EMAIL_RATE_THRESHOLD) continue;

    recommendations.push({
      ruleKey: `high_invalid_email_rate:${row.campaign_id}`,
      severity: invalidRate > 0.4 ? "high" : "medium",
      title: `Prospecting campaign "${row.campaign_name}" has a high invalid-email rate`,
      description:
        `${invalidCount} of ${totalWithEmail} discovered contacts with an email address ` +
        `(${(invalidRate * 100).toFixed(1)}%) failed email verification (syntax/MX check) for ` +
        `campaign "${row.campaign_name}". Consider reviewing this campaign's discovery sources.`,
      evidence: {
        campaignId: row.campaign_id,
        campaignName: row.campaign_name,
        totalWithEmail,
        invalidCount,
        invalidRate,
        threshold: INVALID_EMAIL_RATE_THRESHOLD,
        minSampleSize: MIN_EMAIL_SAMPLE,
      },
    });
  }
  return recommendations;
};

// ---------------------------------------------------------------------------
// Rule 2: too many leads have never been assigned to a rep. Backed by
// leads (015_create_leads.sql) + lead_assignments (279_create_lead_
// assignments.sql) — a lead counts as unassigned if it has zero rows in
// lead_assignments at all. Excludes leads already rejected/archived (dead,
// not actionable). Requires at least 10 unassigned leads.
const MIN_UNASSIGNED_LEADS = 10;
const MAX_SUGGESTED_ASSIGN_LEAD_IDS = 50;

export const tooManyUnassignedLeadsRule: GrowthAdvisorRule = async (tenantDb, tenantId, projectId) => {
  const result = await tenantDb.query<{ lead_id: string }>(
    `SELECT l.id AS lead_id
     FROM leads l
     WHERE l.tenant_id = $1 AND l.project_id = $2
       AND l.status NOT IN ('rejected', 'archived')
       AND NOT EXISTS (SELECT 1 FROM lead_assignments la WHERE la.lead_id = l.id)
     ORDER BY l.created_at ASC`,
    [tenantId, projectId],
  );

  const unassignedLeadIds = result.rows.map((r) => r.lead_id);
  if (unassignedLeadIds.length < MIN_UNASSIGNED_LEADS) return [];

  const suggestedLeadIds = unassignedLeadIds.slice(0, MAX_SUGGESTED_ASSIGN_LEAD_IDS);

  return [
    {
      ruleKey: "too_many_unassigned_leads",
      severity: unassignedLeadIds.length >= 25 ? "high" : "medium",
      title: `${unassignedLeadIds.length} leads have never been assigned to a rep`,
      description:
        `This project has ${unassignedLeadIds.length} active leads with no entry in lead_assignments at all. ` +
        `Unowned leads are the single highest-leverage gap this platform's own audit has flagged before ` +
        `(scoring and CRM "never talk to each other"). A round-robin auto-assign action can be prepared for ` +
        `human approval below.`,
      evidence: {
        unassignedCount: unassignedLeadIds.length,
        sampleLeadIds: unassignedLeadIds.slice(0, 20),
        minThreshold: MIN_UNASSIGNED_LEADS,
      },
      suggestedAction: {
        actionType: "auto_assign_leads",
        leadIds: suggestedLeadIds,
        truncated: unassignedLeadIds.length > suggestedLeadIds.length,
      },
    },
  ];
};

// ---------------------------------------------------------------------------
// Rule 3: a landing page's tracked visitors rarely convert. Backed by
// landing_pages + landing_page_events (263/266_create_landing_pages.sql /
// _landing_page_events.sql) — real, publicly-tracked page_view/form_submit
// counts (apps/api/src/routes/publicLandingPages.ts), never estimated.
// Requires at least 50 real page_view events on that page.
const MIN_PAGE_VIEWS = 50;
const WEAK_CONVERSION_RATE_THRESHOLD = 0.02;

export const weakLandingPageConversionRule: GrowthAdvisorRule = async (tenantDb, tenantId, projectId) => {
  const result = await tenantDb.query<{
    landing_page_id: string;
    title: string;
    views: string;
    submits: string;
  }>(
    `SELECT lp.id AS landing_page_id, lp.title,
            count(e.id) FILTER (WHERE e.event_type = 'page_view') AS views,
            count(e.id) FILTER (WHERE e.event_type = 'form_submit') AS submits
     FROM landing_pages lp
     JOIN landing_page_events e ON e.landing_page_id = lp.id AND e.tenant_id = lp.tenant_id
     WHERE lp.tenant_id = $1 AND lp.project_id = $2
     GROUP BY lp.id, lp.title`,
    [tenantId, projectId],
  );

  const recommendations: RecommendationInput[] = [];
  for (const row of result.rows) {
    const views = Number(row.views);
    const submits = Number(row.submits);
    if (views < MIN_PAGE_VIEWS) continue;
    const conversionRate = submits / views;
    if (conversionRate >= WEAK_CONVERSION_RATE_THRESHOLD) continue;

    recommendations.push({
      ruleKey: `weak_landing_page_conversion:${row.landing_page_id}`,
      severity: conversionRate < 0.005 ? "high" : "medium",
      title: `Landing page "${row.title}" is converting below ${(WEAK_CONVERSION_RATE_THRESHOLD * 100).toFixed(0)}%`,
      description:
        `${submits} of ${views} real tracked page views (${(conversionRate * 100).toFixed(2)}%) resulted in a ` +
        `form submission for landing page "${row.title}". Consider reviewing its copy/offer or running an A/B test.`,
      evidence: {
        landingPageId: row.landing_page_id,
        title: row.title,
        views,
        submits,
        conversionRate,
        threshold: WEAK_CONVERSION_RATE_THRESHOLD,
        minSampleSize: MIN_PAGE_VIEWS,
      },
    });
  }
  return recommendations;
};

// ---------------------------------------------------------------------------
// Rule 4: leads a human already marked 'qualified' are stuck with no deal
// ever created for them. Backed by leads.status (015_create_leads.sql) +
// deals.lead_id (278_create_deals.sql). Requires at least 5 such leads.
const MIN_STUCK_QUALIFIED_LEADS = 5;

export const qualifiedLeadsNotConvertingToDealsRule: GrowthAdvisorRule = async (tenantDb, tenantId, projectId) => {
  const result = await tenantDb.query<{ lead_id: string }>(
    `SELECT l.id AS lead_id
     FROM leads l
     WHERE l.tenant_id = $1 AND l.project_id = $2 AND l.status = 'qualified'
       AND NOT EXISTS (SELECT 1 FROM deals d WHERE d.lead_id = l.id)
     ORDER BY l.created_at ASC`,
    [tenantId, projectId],
  );

  const stuckLeadIds = result.rows.map((r) => r.lead_id);
  if (stuckLeadIds.length < MIN_STUCK_QUALIFIED_LEADS) return [];

  return [
    {
      ruleKey: "qualified_leads_not_converting_to_deals",
      severity: stuckLeadIds.length >= 15 ? "high" : "medium",
      title: `${stuckLeadIds.length} qualified leads have no deal in the pipeline`,
      description:
        `${stuckLeadIds.length} leads with status = 'qualified' have no row in deals at all — qualification is ` +
        `not translating into a tracked sales opportunity. Consider promoting these to the CRM pipeline.`,
      evidence: {
        stuckCount: stuckLeadIds.length,
        sampleLeadIds: stuckLeadIds.slice(0, 20),
        minThreshold: MIN_STUCK_QUALIFIED_LEADS,
      },
    },
  ];
};

// ---------------------------------------------------------------------------
// Rule 5: the most recent SEO audit for this project still has unresolved
// high-severity issues. Backed by seo_audits + seo_audit_issues
// (076/077_create_seo_audits.sql / _seo_audit_issues.sql) — real broken-
// link/metadata/sitemap findings (apps/api/src/lib/siteAudit.ts), never
// estimated. Requires that at least one audit has actually been run (the
// "minimum sample size" here), and at least 3 high-severity issues on the
// latest one.
const MIN_HIGH_SEVERITY_ISSUES = 3;

export const unresolvedHighSeverityCrawlIssuesRule: GrowthAdvisorRule = async (tenantDb, tenantId, projectId) => {
  const result = await tenantDb.query<{
    audit_id: string;
    domain: string;
    audited_at: string;
    high_count: string;
  }>(
    `SELECT sa.id AS audit_id, sa.domain, sa.audited_at,
            count(i.id) FILTER (WHERE i.severity = 'high') AS high_count
     FROM seo_audits sa
     LEFT JOIN seo_audit_issues i ON i.audit_id = sa.id AND i.tenant_id = sa.tenant_id
     WHERE sa.tenant_id = $1 AND sa.project_id = $2
     GROUP BY sa.id, sa.domain, sa.audited_at
     ORDER BY sa.audited_at DESC
     LIMIT 1`,
    [tenantId, projectId],
  );

  const latest = result.rows[0];
  if (!latest) return [];
  const highCount = Number(latest.high_count);
  if (highCount < MIN_HIGH_SEVERITY_ISSUES) return [];

  return [
    {
      ruleKey: "unresolved_high_severity_seo_issues",
      severity: highCount >= 8 ? "high" : "medium",
      title: `${highCount} unresolved high-severity SEO issues on ${latest.domain}`,
      description:
        `The most recent SEO audit (run ${new Date(latest.audited_at).toISOString()}) for ${latest.domain} found ` +
        `${highCount} high-severity issues (broken links / missing titles-descriptions / missing sitemap or robots.txt). ` +
        `These can directly suppress organic search visibility.`,
      evidence: {
        auditId: latest.audit_id,
        domain: latest.domain,
        auditedAt: latest.audited_at,
        highSeverityIssueCount: highCount,
        minThreshold: MIN_HIGH_SEVERITY_ISSUES,
      },
    },
  ];
};

// ---------------------------------------------------------------------------
// Rule 6 (sales): a late-stage ('proposal') deal has sat stalled past the
// stage-stall threshold (salesPipeline.ts's own STAGE_STALL_THRESHOLD_DAYS —
// the same 7-day signal checkStalledDeals already uses to create a follow-up
// task) AND its REAL, freshly-computed health score is low. Deliberately
// REUSES dealHealth.ts's computeDealHealthForDeal (the exact function
// apps/api/src/routes/dealHealth.ts's GET /:dealId/health and
// meetingPrep.ts's brief both call) rather than re-deriving a second,
// possibly-divergent "is this deal in trouble" signal from scratch — the
// health score already folds in stage stall, meeting/reply signals, and
// activity recency, so recomputing any of that here would risk this rule
// and the health endpoint disagreeing about the same deal.
const LATE_STAGE = "proposal_sent" as const;
const LOW_HEALTH_SCORE_THRESHOLD = 40;

export const lateStageDealPoorHealthRule: GrowthAdvisorRule = async (tenantDb, tenantId, projectId) => {
  const result = await tenantDb.query<{
    id: string;
    lead_id: string;
    stage: DealStage;
    stage_changed_at: string;
    created_at: string;
    value_amount: string | null;
  }>(
    `SELECT id, lead_id, stage, stage_changed_at, created_at, value_amount
     FROM deals
     WHERE tenant_id = $1 AND project_id = $2 AND stage = $3
       AND stage_changed_at < now() - ($4 * interval '1 day')`,
    [tenantId, projectId, LATE_STAGE, STAGE_STALL_THRESHOLD_DAYS],
  );

  const recommendations: RecommendationInput[] = [];
  for (const deal of result.rows) {
    const health = await computeDealHealthForDeal(tenantDb, tenantId, projectId, deal);
    if (health.score >= LOW_HEALTH_SCORE_THRESHOLD) continue;

    const daysInStage = Math.round(
      (Date.now() - new Date(deal.stage_changed_at).getTime()) / (1000 * 60 * 60 * 24),
    );

    recommendations.push({
      ruleKey: `late_stage_deal_poor_health:${deal.id}`,
      severity: health.score < 20 ? "high" : "medium",
      title: `A '${LATE_STAGE}'-stage deal has been stalled ${daysInStage} days with a low health score (${health.score}/100)`,
      description:
        `This deal has sat in stage '${LATE_STAGE}' for ${daysInStage} day(s) — over the ` +
        `${STAGE_STALL_THRESHOLD_DAYS}-day stall threshold — and its real, freshly-computed health score is ` +
        `${health.score}/100 (see the attached breakdown). Consider reaching out or reassessing this deal before it goes cold.`,
      evidence: {
        dealId: deal.id,
        leadId: deal.lead_id,
        stage: deal.stage,
        daysInStage,
        healthScore: health.score,
        healthWhy: health.why,
        stallThresholdDays: STAGE_STALL_THRESHOLD_DAYS,
        lowHealthScoreThreshold: LOW_HEALTH_SCORE_THRESHOLD,
      },
    });
  }
  return recommendations;
};

// ---------------------------------------------------------------------------
// Rule 7 (sales): a sales rep has an unusually high ratio of stalled open
// deals among their own open pipeline. Backed entirely by deals.owner_user_id
// / deals.stage / deals.stage_changed_at (278_create_deals.sql) — the same
// "stalled" definition salesPipeline.ts's checkStalledDeals already uses.
// Requires at least MIN_OPEN_DEALS_FOR_REP_RATIO open deals owned by that rep
// before a ratio is meaningful (one or two deals would make the ratio
// meaningless/noisy).
const MIN_OPEN_DEALS_FOR_REP_RATIO = 5;
const HIGH_STALLED_RATIO_THRESHOLD = 0.6;

export const repHighStalledDealRatioRule: GrowthAdvisorRule = async (tenantDb, tenantId, projectId) => {
  const result = await tenantDb.query<{
    owner_user_id: string;
    owner_name: string | null;
    open_count: string;
    stalled_count: string;
  }>(
    `SELECT d.owner_user_id, u.full_name AS owner_name,
            count(*) FILTER (WHERE d.stage NOT IN ('won', 'lost')) AS open_count,
            count(*) FILTER (
              WHERE d.stage NOT IN ('won', 'lost')
                AND d.stage_changed_at < now() - ($3 * interval '1 day')
            ) AS stalled_count
     FROM deals d
     LEFT JOIN users u ON u.id = d.owner_user_id
     WHERE d.tenant_id = $1 AND d.project_id = $2 AND d.owner_user_id IS NOT NULL
     GROUP BY d.owner_user_id, u.full_name`,
    [tenantId, projectId, STAGE_STALL_THRESHOLD_DAYS],
  );

  const recommendations: RecommendationInput[] = [];
  for (const row of result.rows) {
    const openCount = Number(row.open_count);
    const stalledCount = Number(row.stalled_count);
    if (openCount < MIN_OPEN_DEALS_FOR_REP_RATIO) continue;
    const stalledRatio = stalledCount / openCount;
    if (stalledRatio <= HIGH_STALLED_RATIO_THRESHOLD) continue;

    const repLabel = row.owner_name ?? row.owner_user_id;
    recommendations.push({
      ruleKey: `rep_high_stalled_deal_ratio:${row.owner_user_id}`,
      severity: stalledRatio >= 0.8 ? "high" : "medium",
      title: `${repLabel} has ${stalledCount} of ${openCount} open deals stalled`,
      description:
        `${stalledCount} of ${openCount} open deals (${(stalledRatio * 100).toFixed(0)}%) owned by ${repLabel} ` +
        `have sat in their current stage for over ${STAGE_STALL_THRESHOLD_DAYS} days. Consider checking in on this rep's pipeline.`,
      evidence: {
        ownerUserId: row.owner_user_id,
        ownerName: row.owner_name,
        openCount,
        stalledCount,
        stalledRatio,
        threshold: HIGH_STALLED_RATIO_THRESHOLD,
        minSampleSize: MIN_OPEN_DEALS_FOR_REP_RATIO,
        stallThresholdDays: STAGE_STALL_THRESHOLD_DAYS,
      },
    });
  }
  return recommendations;
};

// ---------------------------------------------------------------------------
// Rule 8 (sales): a lead a human already marked 'qualified' has sat for
// QUALIFIED_LEAD_NO_MEETING_DAYS+ days with no meeting ever scheduled.
// Backed by leads.status (015_create_leads.sql) + meetings.lead_id
// (280_create_meetings.sql) — distinct from the existing
// qualifiedLeadsNotConvertingToDealsRule above (that one is about a missing
// *deal*; this one is about a missing *meeting*, a different, earlier gap in
// the funnel a rep can act on immediately by booking a call). Requires at
// least MIN_STUCK_QUALIFIED_LEADS_NO_MEETING such leads.
const QUALIFIED_LEAD_NO_MEETING_DAYS = 7;
const MIN_STUCK_QUALIFIED_LEADS_NO_MEETING = 5;

export const qualifiedLeadNoMeetingScheduledRule: GrowthAdvisorRule = async (tenantDb, tenantId, projectId) => {
  const result = await tenantDb.query<{ lead_id: string }>(
    `SELECT l.id AS lead_id
     FROM leads l
     WHERE l.tenant_id = $1 AND l.project_id = $2 AND l.status = 'qualified'
       AND l.created_at < now() - ($3 * interval '1 day')
       AND NOT EXISTS (SELECT 1 FROM meetings m WHERE m.tenant_id = l.tenant_id AND m.lead_id = l.id)
     ORDER BY l.created_at ASC`,
    [tenantId, projectId, QUALIFIED_LEAD_NO_MEETING_DAYS],
  );

  const stuckLeadIds = result.rows.map((r) => r.lead_id);
  if (stuckLeadIds.length < MIN_STUCK_QUALIFIED_LEADS_NO_MEETING) return [];

  return [
    {
      ruleKey: "qualified_lead_no_meeting_scheduled",
      severity: stuckLeadIds.length >= 15 ? "high" : "medium",
      title: `${stuckLeadIds.length} qualified leads have sat ${QUALIFIED_LEAD_NO_MEETING_DAYS}+ days with no meeting scheduled`,
      description:
        `${stuckLeadIds.length} leads with status = 'qualified' have been sitting for at least ` +
        `${QUALIFIED_LEAD_NO_MEETING_DAYS} days with zero rows in meetings — qualification is stalling before a ` +
        `single call even gets booked. Consider scheduling meetings for these leads.`,
      evidence: {
        stuckCount: stuckLeadIds.length,
        sampleLeadIds: stuckLeadIds.slice(0, 20),
        minThreshold: MIN_STUCK_QUALIFIED_LEADS_NO_MEETING,
        noMeetingDaysThreshold: QUALIFIED_LEAD_NO_MEETING_DAYS,
      },
    },
  ];
};

// ---------------------------------------------------------------------------
// Rule 9: nudge toward the next incomplete Growth Journey stage. Backed by
// apps/api/src/lib/journeyStages.ts's shared, real per-stage completion
// signals (project_profiles / competitors+growth_analyses / icp_profiles /
// leads+lead_scores / campaigns+landing_pages+content_calendar_items /
// deals / growth_experiments+site_sessions) — the exact same signals GET
// .../journey returns, so this recommendation and the journey widget can
// never disagree about which stage is "next."
//
// This is a project-level, singleton rule (one recommendation at most, not
// one per entity), so a single "incomplete_journey_stage" rule_key is used,
// same convention as too_many_unassigned_leads.
//
// Growth Guide consistency fix (Growth Journey Stage 8/9 spec section 7):
// this rule now DOES consult journey_progress's dismissed_at, same table
// GET .../journey reads to compute its own per-user `currentStage` — it
// previously ignored it entirely, which is exactly why the Growth Guide
// could keep recommending an earlier stage (e.g. "Visitor Analytics")
// forever after a user dismissed/skipped it, even while that same user's
// Growth Journey page correctly showed them on a later stage (e.g. "Sales
// Conversion") as current. Dismissing the resulting
// growth_advisor_recommendations row (POST /recommendations/:id/dismiss)
// never actually fixed this: the next POST /run just regenerated the exact
// same stale recommendation, since the rule had no memory of the dismissal
// at all.
//
// journey_progress is dismissed per (tenant, project, USER), but this
// recommendation feed is project-level (no userId in GrowthAdvisorRule's
// signature — recommendations are stored once per project, read by every
// member). Rather than inventing per-user project-level recommendations
// (a real architecture change out of scope here), a stage counts as
// "handled" for this project-level nudge once ANY member of the
// tenant/project has dismissed it — the same honest, conservative
// approximation as "the team decided to skip this for now," and it never
// writes to or alters journey_progress itself (so an individual user's own
// skipped/dismissed status on any stage is read-only here, never changed).
export const firstIncompleteJourneyStageRule: GrowthAdvisorRule = async (tenantDb, tenantId, projectId) => {
  const signals = await computeAllJourneyStageSignals(tenantDb, tenantId, projectId);

  const dismissedByAnyMember = await runOptional<{ stage_key: string }>(
    tenantDb,
    `SELECT DISTINCT stage_key FROM journey_progress
     WHERE tenant_id = $1 AND project_id = $2 AND dismissed_at IS NOT NULL`,
    [tenantId, projectId],
    "journey_progress",
  );
  const dismissedKeys = new Set(dismissedByAnyMember.degraded ? [] : dismissedByAnyMember.rows.map((r) => r.stage_key));

  const nextStage = signals.find((s) => s.status !== "completed" && !dismissedKeys.has(s.key));
  if (!nextStage) return [];

  const label = JOURNEY_STAGE_LABELS[nextStage.key];
  const route = JOURNEY_STAGE_ROUTES[nextStage.key];

  return [
    {
      ruleKey: "incomplete_journey_stage",
      severity: "low",
      title: `Next Growth Journey step: ${label}`,
      description: `Your Growth Journey's "${label}" stage isn't complete yet (${nextStage.evidence}). Complete it to keep moving through the guided growth flow.`,
      evidence: {
        stageKey: nextStage.key,
        stageLabel: label,
        stageEvidence: nextStage.evidence,
      },
      suggestedAction: {
        actionType: "navigate_to_journey_stage",
        stageKey: nextStage.key,
        route,
      },
    },
  ];
};

// ---------------------------------------------------------------------------
// Rule 10: no website/growth analysis has EVER been run for this project.
// Backed by growth_analyses (260_create_growth_analyses.sql) and
// website_intelligence_snapshots (640_create_website_intelligence_snapshots.sql)
// — two independent extraction pipelines, so this only fires when BOTH are
// genuinely empty. Project-level, singleton, zero-minimum-sample-size rule
// (same convention as firstIncompleteJourneyStageRule below it): this is a
// "has this ever happened at all" gate, not a rate/ratio that needs a
// sample to be statistically meaningful. Distinct from
// firstIncompleteJourneyStageRule's market_intelligence signal (which also
// checks competitors/competitor_snapshots) — this rule is specifically
// about whether THIS project's own site has ever been analyzed.
export const noWebsiteAnalysisRunRule: GrowthAdvisorRule = async (tenantDb, tenantId, projectId) => {
  const analyses = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count FROM growth_analyses WHERE tenant_id = $1 AND project_id = $2`,
    [tenantId, projectId],
    "growth_analyses",
  );
  const snapshots = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count FROM website_intelligence_snapshots WHERE tenant_id = $1 AND project_id = $2`,
    [tenantId, projectId],
    "website_intelligence_snapshots",
  );
  const analysisCount = analyses.degraded ? 0 : firstCount(analyses);
  const snapshotCount = snapshots.degraded ? 0 : firstCount(snapshots);
  if (analysisCount > 0 || snapshotCount > 0) return [];

  return [
    {
      ruleKey: "no_website_analysis_run",
      severity: "medium",
      title: "No website growth analysis has ever been run for this project",
      description:
        `This project has 0 rows in growth_analyses and 0 rows in website_intelligence_snapshots — no one has ` +
        `ever run a website crawl/analysis here. Running one extracts real products/services, value propositions, ` +
        `a suggested ICP, and technical/content gaps this project currently has none of.`,
      evidence: { growthAnalysesCount: analysisCount, websiteIntelligenceSnapshotsCount: snapshotCount },
      suggestedAction: {
        actionType: "navigate_to_journey_stage",
        stageKey: "market_intelligence",
        route: JOURNEY_STAGE_ROUTES.market_intelligence,
      },
    },
  ];
};

// ---------------------------------------------------------------------------
// Rule 11: no ICP profile exists at all. Backed by icp_profiles
// (007_create_icp_profiles.sql). Distinct from journeyStages.ts's icpSignal
// (which only cares whether a PRIMARY ICP is set — a project can have 3 ICP
// profiles and still be "not_started" there if none is primary) and from
// firstIncompleteJourneyStageRule (which nudges toward whichever journey
// stage is next, only one recommendation at a time, in a fixed stage
// order): this rule fires independently of where the project is in the
// journey, specifically because zero ICP profiles means lead scoring,
// prospecting targeting, and messaging all have no real audience to aim at.
// Zero-minimum-sample-size (same "has this ever happened" rationale as
// Rule 10 above).
export const noIcpProfileExistsRule: GrowthAdvisorRule = async (tenantDb, tenantId, projectId) => {
  const result = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count FROM icp_profiles WHERE tenant_id = $1 AND project_id = $2`,
    [tenantId, projectId],
    "icp_profiles",
  );
  const count = result.degraded ? 0 : firstCount(result);
  if (count > 0) return [];

  return [
    {
      ruleKey: "no_icp_profile_exists",
      severity: "medium",
      title: "No Ideal Customer Profile has been created for this project",
      description:
        `This project has 0 rows in icp_profiles — no ICP has ever been defined or accepted. Create one manually, ` +
        `or run a website growth analysis and accept its suggested ICP, so lead scoring and prospecting have a ` +
        `real audience to target.`,
      evidence: { icpProfilesCount: count },
      suggestedAction: { actionType: "navigate_to_journey_stage", stageKey: "icp", route: JOURNEY_STAGE_ROUTES.icp },
    },
  ];
};

// ---------------------------------------------------------------------------
// Rule 12: zero discovered/prospected organizations. Backed by
// discovered_organizations (027_create_discovered_organizations.sql) — the
// table discovery_sources/prospecting_campaigns runs
// (apps/api/src/routes/discovery.ts, apps/api/src/lib/prospectingCampaigns.ts)
// actually populate, upstream of discovered_contacts and eventually leads.
// Zero-minimum-sample-size, same "has this ever happened" rationale as
// Rules 10-11.
export const zeroDiscoveredLeadsRule: GrowthAdvisorRule = async (tenantDb, tenantId, projectId) => {
  const result = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count FROM discovered_organizations WHERE tenant_id = $1 AND project_id = $2`,
    [tenantId, projectId],
    "discovered_organizations",
  );
  const count = result.degraded ? 0 : firstCount(result);
  if (count > 0) return [];

  return [
    {
      ruleKey: "zero_discovered_leads",
      severity: "low",
      title: "No organizations have been discovered/prospected for this project yet",
      description:
        `This project has 0 rows in discovered_organizations — no discovery run or prospecting campaign has ever ` +
        `found a candidate organization. Configure a discovery source or launch a prospecting campaign to start ` +
        `building a lead pipeline.`,
      evidence: { discoveredOrganizationsCount: count },
      suggestedAction: {
        actionType: "navigate_to_journey_stage",
        stageKey: "lead_generation",
        route: JOURNEY_STAGE_ROUTES.lead_generation,
      },
    },
  ];
};

// ---------------------------------------------------------------------------
// Rule 13: real leads exist but not one of them has ever been scored.
// Backed by leads (015_create_leads.sql) + lead_scores
// (032_create_lead_scores.sql, computed by apps/worker/src/agents/
// leadScoring.ts). Requires at least MIN_LEADS_FOR_SCORING_GAP active
// (not rejected/archived) leads before "zero scored" is worth flagging —
// a brand-new project's first lead hasn't had time to be scored yet, that's
// not a gap.
const MIN_LEADS_FOR_SCORING_GAP = 5;

export const leadsExistButNoneScoredRule: GrowthAdvisorRule = async (tenantDb, tenantId, projectId) => {
  const leadsResult = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count FROM leads WHERE tenant_id = $1 AND project_id = $2 AND status NOT IN ('rejected', 'archived')`,
    [tenantId, projectId],
    "leads",
  );
  const scoresResult = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count
     FROM lead_scores ls
     JOIN leads l ON l.id = ls.lead_id
     WHERE ls.tenant_id = $1 AND l.project_id = $2`,
    [tenantId, projectId],
    "lead_scores",
  );
  const leadCount = leadsResult.degraded ? 0 : firstCount(leadsResult);
  const scoreCount = scoresResult.degraded ? 0 : firstCount(scoresResult);
  if (leadCount < MIN_LEADS_FOR_SCORING_GAP || scoreCount > 0) return [];

  return [
    {
      ruleKey: "leads_exist_but_none_scored",
      severity: leadCount >= 20 ? "high" : "medium",
      title: `${leadCount} leads exist but none have ever been scored`,
      description:
        `This project has ${leadCount} active lead(s) in leads and 0 rows in lead_scores — lead scoring has never ` +
        `run (or never completed) for any of them. Without a score, prioritizing which lead to work next is a ` +
        `guess rather than a ranked queue.`,
      evidence: { leadCount, scoreCount, minThreshold: MIN_LEADS_FOR_SCORING_GAP },
    },
  ];
};

// ---------------------------------------------------------------------------
// Rule 14: leads a human already marked 'qualified' exist, but this project
// has never created a single campaign to reach them. Backed by leads.status
// (015_create_leads.sql) + campaigns (020_create_campaigns.sql) — distinct
// from qualifiedLeadsNotConvertingToDealsRule/qualifiedLeadNoMeetingScheduledRule
// above (both about an individual lead's own missing next step); this one is
// project-level: even one outreach campaign would address every qualified
// lead at once, so "zero campaigns at all" is the gap, not a per-lead count.
// Requires at least MIN_QUALIFIED_LEADS_FOR_CAMPAIGN_GAP qualified leads
// before flagging — one qualified lead doesn't yet justify a campaign.
const MIN_QUALIFIED_LEADS_FOR_CAMPAIGN_GAP = 3;

export const qualifiedLeadsButNoCampaignsRule: GrowthAdvisorRule = async (tenantDb, tenantId, projectId) => {
  const qualifiedResult = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count FROM leads WHERE tenant_id = $1 AND project_id = $2 AND status = 'qualified'`,
    [tenantId, projectId],
    "leads",
  );
  const campaignsResult = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count FROM campaigns WHERE tenant_id = $1 AND project_id = $2`,
    [tenantId, projectId],
    "campaigns",
  );
  const qualifiedCount = qualifiedResult.degraded ? 0 : firstCount(qualifiedResult);
  const campaignCount = campaignsResult.degraded ? 0 : firstCount(campaignsResult);
  if (qualifiedCount < MIN_QUALIFIED_LEADS_FOR_CAMPAIGN_GAP || campaignCount > 0) return [];

  return [
    {
      ruleKey: "qualified_leads_no_campaigns",
      severity: qualifiedCount >= 10 ? "high" : "medium",
      title: `${qualifiedCount} qualified leads exist but this project has never created a campaign`,
      description:
        `This project has ${qualifiedCount} lead(s) with status = 'qualified' and 0 rows in campaigns — there is ` +
        `no outreach plan in place to actually reach them. Consider drafting a campaign targeting these ` +
        `qualified leads.`,
      evidence: { qualifiedLeadCount: qualifiedCount, campaignCount, minThreshold: MIN_QUALIFIED_LEADS_FOR_CAMPAIGN_GAP },
    },
  ];
};

// ---------------------------------------------------------------------------
// Rule 15 (competitor intelligence): a tracked competitor's pricing/plan
// language actually changed between its two most recent snapshots. Backed by
// competitor_changes (098_create_competitor_changes.sql) joined to the exact
// before/after competitor_snapshots rows it points at
// (097_create_competitor_snapshots.sql's `pages` jsonb — real SnapshotPage[]
// as crawled by routes/competitors.ts's POST /:id/crawl), then re-running
// ../lib/positioningInsights.ts's extractPricingSignals (the same real,
// trigger-phrase sentence extraction routes/competitors.ts's own report
// endpoint uses) on each snapshot's full page set and diffing the two real
// sentence lists.
//
// This deliberately does NOT trust competitor_changes.diff_summary/change_type
// alone (an unrelated blog edit is "content_changed" too) — it recomputes
// real pricing sentences on both sides and only fires if that specific,
// real set of sentences differs, exactly per this task's spec: "a real
// string comparison of extracted signals, not just 'any change happened on
// any page'". Requires before_snapshot_id IS NOT NULL (i.e. a real prior
// snapshot existed to diff against — a competitor's very first crawl can
// never fire this, satisfying "at least 2 snapshots to compare"), and only
// looks at changes detected in the last PRICING_CHANGE_LOOKBACK_DAYS days.
// One recommendation per (competitor, change) pair since each is a distinct
// real event; DISTINCT ON keeps only the most recent per competitor so a
// single competitor doesn't flood the feed.
const PRICING_CHANGE_LOOKBACK_DAYS = 14;

export const competitorPricingChangeDetectedRule: GrowthAdvisorRule = async (tenantDb, tenantId, projectId) => {
  const result = await runOptional<{
    change_id: string;
    competitor_id: string;
    competitor_name: string;
    page_url: string;
    diff_summary: string;
    detected_at: string;
    before_pages: SnapshotPage[];
    after_pages: SnapshotPage[];
  }>(
    tenantDb,
    `SELECT DISTINCT ON (cc.competitor_id)
            cc.id AS change_id, cc.competitor_id, c.name AS competitor_name, cc.page_url,
            cc.diff_summary, cc.detected_at, before_s.pages AS before_pages, after_s.pages AS after_pages
     FROM competitor_changes cc
     JOIN competitors c ON c.id = cc.competitor_id AND c.tenant_id = cc.tenant_id
     JOIN competitor_snapshots before_s ON before_s.id = cc.before_snapshot_id AND before_s.tenant_id = cc.tenant_id
     JOIN competitor_snapshots after_s ON after_s.id = cc.after_snapshot_id AND after_s.tenant_id = cc.tenant_id
     WHERE cc.tenant_id = $1 AND c.project_id = $2 AND c.is_active = true
       AND cc.before_snapshot_id IS NOT NULL
       AND cc.change_type IN ('new_page', 'content_changed', 'messaging_changed')
       AND cc.detected_at > now() - ($3 * interval '1 day')
     ORDER BY cc.competitor_id, cc.detected_at DESC`,
    [tenantId, projectId, PRICING_CHANGE_LOOKBACK_DAYS],
    "competitor_changes",
  );
  if (result.degraded) return [];

  const recommendations: RecommendationInput[] = [];
  for (const row of result.rows) {
    const beforeSignals = extractPricingSignals(row.before_pages ?? []);
    const afterSignals = extractPricingSignals(row.after_pages ?? []);
    const beforeSentences = new Set(beforeSignals.map((s) => s.sentence));
    const afterSentences = new Set(afterSignals.map((s) => s.sentence));

    const addedSentences = afterSignals.filter((s) => !beforeSentences.has(s.sentence)).map((s) => s.sentence);
    const removedSentences = beforeSignals.filter((s) => !afterSentences.has(s.sentence)).map((s) => s.sentence);
    if (addedSentences.length === 0 && removedSentences.length === 0) continue;

    const changedCount = addedSentences.length + removedSentences.length;
    recommendations.push({
      ruleKey: `competitor_pricing_change_detected:${row.competitor_id}:${row.change_id}`,
      severity: changedCount >= 3 ? "high" : "medium",
      title: `${row.competitor_name}'s pricing/plan language changed`,
      description:
        `Re-extracting pricing/plan sentences from ${row.competitor_name}'s two most recent crawls found a real ` +
        `difference: ${addedSentences.length} new pricing sentence(s) and ${removedSentences.length} removed ` +
        `pricing sentence(s) (detected via page ${row.page_url}, ${new Date(row.detected_at).toISOString()}). ` +
        `${addedSentences[0] ? `Example new text: "${addedSentences[0]}"` : ""}`,
      evidence: {
        competitorId: row.competitor_id,
        competitorName: row.competitor_name,
        changeId: row.change_id,
        pageUrl: row.page_url,
        detectedAt: row.detected_at,
        diffSummary: row.diff_summary,
        addedPricingSentences: addedSentences,
        removedPricingSentences: removedSentences,
        lookbackDays: PRICING_CHANGE_LOOKBACK_DAYS,
      },
    });
  }
  return recommendations;
};

// ---------------------------------------------------------------------------
// Rule 16 (competitor intelligence): a tracked competitor is publishing new
// pages much faster than this project is producing its own content, in the
// same recent window. Backed by competitor_changes.change_type = 'new_page'
// (098_create_competitor_changes.sql) vs. content_calendar_items
// (072_create_content_calendar_items.sql) joined through content_calendars
// (071_create_content_calendars.sql) for project scoping.
//
// Own-content proxy: content_calendar_items has no 'published' status (only
// 'draft'/'approved' — see that migration's own doc comment: 'approved'
// is "a human mark a piece reviewed before it's used"), and content_drafts
// (073_create_content_drafts.sql) has no status column at all. Rather than
// inventing a 'published' concept this schema doesn't have, this honestly
// reuses content_calendar_items.status = 'approved' (updated_at in the same
// window) as the real proxy for "own content output" — the closest real
// signal to "content this project actually finished," same honesty
// convention as this file's own header comment about not fabricating a
// metric no real table supports.
//
// Fires only when BOTH sides have real data to compare: at least one
// tracked competitor with >= NEW_PAGE_SURGE_THRESHOLD new_page changes in
// the window, AND this project has produced at least one approved content
// piece in the same window (zero own-content activity is reported as
// "insufficient data" by simply not firing, same convention as every other
// rule's minimum-sample-size gate) AND the competitor's new-page count
// exceeds the project's own approved-content count (the real "relative to
// own output" comparison the task calls for), not just an absolute count.
const CONTENT_SURGE_WINDOW_DAYS = 14;
const NEW_PAGE_SURGE_THRESHOLD = 3;

export const competitorContentVolumeSurgeRule: GrowthAdvisorRule = async (tenantDb, tenantId, projectId) => {
  const ownContentResult = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count
     FROM content_calendar_items cci
     JOIN content_calendars cal ON cal.id = cci.calendar_id AND cal.tenant_id = cci.tenant_id
     WHERE cci.tenant_id = $1 AND cal.project_id = $2 AND cci.status = 'approved'
       AND cci.updated_at > now() - ($3 * interval '1 day')`,
    [tenantId, projectId, CONTENT_SURGE_WINDOW_DAYS],
    "content_calendar_items",
  );
  if (ownContentResult.degraded) return [];
  const ownContentCount = firstCount(ownContentResult);
  // Minimum sample size: a tenant with zero of their own content activity
  // in this window has nothing real to compare against — don't fire.
  if (ownContentCount === 0) return [];

  const competitorResult = await runOptional<{
    competitor_id: string;
    competitor_name: string;
    new_page_count: number;
  }>(
    tenantDb,
    `SELECT c.id AS competitor_id, c.name AS competitor_name, count(cc.id)::int AS new_page_count
     FROM competitors c
     JOIN competitor_changes cc ON cc.competitor_id = c.id AND cc.tenant_id = c.tenant_id
       AND cc.change_type = 'new_page' AND cc.detected_at > now() - ($3 * interval '1 day')
     WHERE c.tenant_id = $1 AND c.project_id = $2 AND c.is_active = true
     GROUP BY c.id, c.name`,
    [tenantId, projectId, CONTENT_SURGE_WINDOW_DAYS],
    "competitor_changes",
  );
  if (competitorResult.degraded) return [];

  const recommendations: RecommendationInput[] = [];
  for (const row of competitorResult.rows) {
    const newPageCount = Number(row.new_page_count);
    if (newPageCount < NEW_PAGE_SURGE_THRESHOLD) continue;
    if (newPageCount <= ownContentCount) continue;

    recommendations.push({
      ruleKey: `competitor_content_volume_surge:${row.competitor_id}`,
      severity: newPageCount >= ownContentCount * 3 ? "high" : "medium",
      title: `${row.competitor_name} published ${newPageCount} new pages in ${CONTENT_SURGE_WINDOW_DAYS} days — outpacing this project's own content output`,
      description:
        `${row.competitor_name} had ${newPageCount} real new-page detections in competitor_changes over the last ` +
        `${CONTENT_SURGE_WINDOW_DAYS} days, versus ${ownContentCount} approved content piece(s) this project produced ` +
        `in the same window. Consider reviewing their new pages and increasing this project's own content cadence.`,
      evidence: {
        competitorId: row.competitor_id,
        competitorName: row.competitor_name,
        newPageCount,
        ownApprovedContentCount: ownContentCount,
        windowDays: CONTENT_SURGE_WINDOW_DAYS,
        newPageThreshold: NEW_PAGE_SURGE_THRESHOLD,
      },
    });
  }
  return recommendations;
};

// ---------------------------------------------------------------------------
// NOT implemented, and why (same documented-gap convention as this file's
// header comment): "competitor keyword/content gap grown materially."
// ../lib/keywordOpportunities.ts's computeKeywordOpportunities is a pure,
// stateless recompute over each side's CURRENT latest crawled keyword set —
// nothing persists a keyword-opportunity count over time anywhere in this
// schema (no keyword_opportunities table, no historical snapshot of a prior
// opportunity count to diff against). Detecting "grown" (vs. "exists") would
// require inventing new tracking infrastructure (a table to persist each
// run's opportunity count per project, so a later run has a real prior value
// to compare to) — exactly the kind of parallel-infra buildout this task
// asked to skip rather than force. A rule that only checks "opportunity
// count >= 5 right now" would just be a less-grounded restatement of GET
// /competitors/keyword-opportunities's existing real output, not a new
// "has this grown" signal, so it's left out.

// ---------------------------------------------------------------------------
// Rule (Stage 9 / Section 4 worked example (a)): a low visitor-to-lead
// conversion rate over a real tracked window. Ties Stage 3's real visitor
// analytics to Stage 2's conversion-optimization page: this never invents a
// visitor count — a tenant with no site_sessions rows (no tracking snippet
// installed) simply never meets MIN_VISITORS_FOR_CONVERSION and the rule
// does not fire.
const CONVERSION_WINDOW_DAYS = 30;
const MIN_VISITORS_FOR_CONVERSION = 200;
const LOW_VISITOR_TO_LEAD_RATE_THRESHOLD = 0.01;

export const lowVisitorToLeadConversionRule: GrowthAdvisorRule = async (tenantDb, tenantId, projectId) => {
  const visitorsResult = await tenantDb.query<{ count: string }>(
    `SELECT count(DISTINCT s.visitor_id)::int AS count
     FROM site_sessions s
     WHERE s.tenant_id = $1 AND s.project_id = $2 AND s.is_bot = false
       AND s.started_at >= now() - ($3 * interval '1 day')`,
    [tenantId, projectId, CONVERSION_WINDOW_DAYS],
  );
  const visitors = Number(visitorsResult.rows[0]?.count ?? 0);
  if (visitors < MIN_VISITORS_FOR_CONVERSION) return [];

  const leadsResult = await tenantDb.query<{ count: string }>(
    `SELECT count(*)::int AS count FROM leads
     WHERE tenant_id = $1 AND project_id = $2 AND created_at >= now() - ($3 * interval '1 day')`,
    [tenantId, projectId, CONVERSION_WINDOW_DAYS],
  );
  const leads = Number(leadsResult.rows[0]?.count ?? 0);
  const conversionRate = leads / visitors;
  if (conversionRate >= LOW_VISITOR_TO_LEAD_RATE_THRESHOLD) return [];

  return [
    {
      ruleKey: "low_visitor_to_lead_conversion",
      severity: conversionRate < LOW_VISITOR_TO_LEAD_RATE_THRESHOLD / 2 ? "high" : "medium",
      title: `Only ${(conversionRate * 100).toFixed(2)}% of real tracked visitors became a lead in the last ${CONVERSION_WINDOW_DAYS} days`,
      description:
        `${leads} of ${visitors} real tracked unique visitors (site_sessions, bot traffic excluded) became a ` +
        `lead in the last ${CONVERSION_WINDOW_DAYS} days (${(conversionRate * 100).toFixed(2)}%), below the ` +
        `${(LOW_VISITOR_TO_LEAD_RATE_THRESHOLD * 100).toFixed(0)}% threshold. Review your landing page headline/CTA ` +
        `in Conversion Optimization and check Site Analytics' top landing pages for where visitors are dropping off.`,
      evidence: {
        windowDays: CONVERSION_WINDOW_DAYS,
        visitors,
        leads,
        conversionRate,
        threshold: LOW_VISITOR_TO_LEAD_RATE_THRESHOLD,
        minSampleSize: MIN_VISITORS_FOR_CONVERSION,
      },
      relatedGrowthStage: "lead_generation",
      confidence: estimateConfidenceFromSampleSize(visitors, MIN_VISITORS_FOR_CONVERSION),
      expectedImpact: {
        metric: "visitor_to_lead_conversion_rate",
        direction: "increase",
        estimate:
          "Improving the headline/CTA on your highest-traffic landing page(s) could meaningfully raise this rate — " +
          "no before/after test has been run yet, so no numeric lift is claimed.",
        basis: `Derived from ${visitors} real tracked visitors and ${leads} real leads in the last ${CONVERSION_WINDOW_DAYS} days.`,
      },
      suggestedAction: {
        actionType: "review_conversion_optimization",
        route: "conversion-optimization",
      },
    },
  ];
};

// ---------------------------------------------------------------------------
// Rule (Stage 9 / Section 4 worked example (b)): an outbound campaign's
// reply rate is low. Re-derives the same real aggregation the
// campaign_attribution view (276_create_campaign_attribution.sql) computes
// — campaigns -> campaign_members -> sequence_enrollments/lead_replies,
// joined on the real shared lead_id — directly here rather than going
// through campaignAttribution.ts's listCampaignAttribution(), which filters
// on the view's `project_id` column; project_id was added to that view's
// SELECT list by this migration file, but at least one real running
// environment was found with an EARLIER version of 276 (without that
// column) already applied — a genuine, documented migration/environment
// drift, not a bug in the view's current source file. Re-deriving the
// aggregation directly here, scoped via campaigns.project_id (a real column
// that has existed since 020_create_campaigns.sql and never drifted), keeps
// this rule correct regardless of which version of that view is live.
// sequence_enrollment_count is the real count of outreach sequences started
// for this campaign ("outreach sent" at the enrollment level — this schema
// has no per-message send/delivery event log, so enrollment count is the
// honest proxy, documented as such) and reply_count is real inbound
// lead_replies. Ties Stage 6's outreach data to a message/audience-change
// recommendation. Requires a real minimum enrollment sample before firing.
const MIN_ENROLLMENTS_FOR_REPLY_RATE = 25;
const LOW_REPLY_RATE_THRESHOLD = 0.03;

interface CampaignReplyRateRow {
  campaign_id: string;
  campaign_name: string;
  sequence_enrollment_count: string;
  reply_count: string;
  bounced_count: string;
}

export const lowCampaignReplyRateRule: GrowthAdvisorRule = async (tenantDb, tenantId, projectId) => {
  const result = await tenantDb.query<CampaignReplyRateRow>(
    `SELECT c.id AS campaign_id, c.name AS campaign_name,
            count(DISTINCT se.id) AS sequence_enrollment_count,
            count(DISTINCT se.id) FILTER (WHERE se.status = 'stopped_bounced') AS bounced_count,
            count(DISTINCT lr.id) AS reply_count
     FROM campaigns c
     LEFT JOIN campaign_members cm ON cm.tenant_id = c.tenant_id AND cm.campaign_id = c.id
     LEFT JOIN sequence_enrollments se ON se.tenant_id = cm.tenant_id AND se.lead_id = cm.lead_id
     LEFT JOIN lead_replies lr ON lr.tenant_id = cm.tenant_id AND lr.lead_id = cm.lead_id
     WHERE c.tenant_id = $1 AND c.project_id = $2
     GROUP BY c.id, c.name`,
    [tenantId, projectId],
  );

  const recommendations: RecommendationInput[] = [];
  for (const row of result.rows) {
    const sequenceEnrollmentCount = Number(row.sequence_enrollment_count);
    const replyCount = Number(row.reply_count);
    const bouncedCount = Number(row.bounced_count);
    if (sequenceEnrollmentCount < MIN_ENROLLMENTS_FOR_REPLY_RATE) continue;
    const replyRate = replyCount / sequenceEnrollmentCount;
    if (replyRate >= LOW_REPLY_RATE_THRESHOLD) continue;

    recommendations.push({
      ruleKey: `low_campaign_reply_rate:${row.campaign_id}`,
      severity: replyRate < LOW_REPLY_RATE_THRESHOLD / 2 ? "high" : "medium",
      title: `Campaign "${row.campaign_name}" has a low reply rate (${(replyRate * 100).toFixed(1)}%)`,
      description:
        `${replyCount} replies from ${sequenceEnrollmentCount} real outreach sequence enrollments ` +
        `(${(replyRate * 100).toFixed(2)}%) for campaign "${row.campaign_name}", below the ` +
        `${(LOW_REPLY_RATE_THRESHOLD * 100).toFixed(0)}% threshold (${bouncedCount} of those enrollments ` +
        `bounced). Consider reviewing this campaign's target audience and message copy.`,
      evidence: {
        campaignId: row.campaign_id,
        campaignName: row.campaign_name,
        sequenceEnrollmentCount,
        replyCount,
        bouncedCount,
        replyRate,
        threshold: LOW_REPLY_RATE_THRESHOLD,
        minSampleSize: MIN_ENROLLMENTS_FOR_REPLY_RATE,
      },
      relatedGrowthStage: "marketing_engagement",
      confidence: estimateConfidenceFromSampleSize(sequenceEnrollmentCount, MIN_ENROLLMENTS_FOR_REPLY_RATE),
      expectedImpact: {
        metric: "campaign_reply_rate",
        direction: "increase",
        estimate:
          "Narrowing the target audience or revising the opening message could meaningfully raise this reply rate — " +
          "no before/after test has been run yet, so no numeric lift is claimed.",
        basis: `Derived from ${sequenceEnrollmentCount} real sequence enrollments and ${replyCount} real replies for this campaign.`,
      },
      suggestedAction: {
        actionType: "review_campaign_audience_and_message",
        campaignId: row.campaign_id,
      },
    });
  }
  return recommendations;
};

// =============================================================================
// Section 16 ("AI Outreach Advisor", Stage 7 Phase 4 "Intelligence") — new
// rules added to this SAME engine, never a second advisor system. Every rule
// below follows the exact same conventions as every rule above it:
// deterministic SQL only (zero LLM calls — this file's own header comment
// already establishes this engine is zero-LLM throughout, and nothing here
// changes that), a real minimum-sample-size gate before firing, and a
// `ruleKey` convention for per-entity dedup.
//
// Section 16's spec asks eight real questions. Two of them are DELIBERATELY
// NOT implemented as a new rule here, each for a documented reason (same
// "NOT implemented, and why" discipline this file's header comment already
// uses for Stage 9 gaps):
//
//   - "Which prospects to contact today" — this is exactly
//     outreachStrategist.ts's job (generateOutreachStrategy /
//     gatherOutreachStrategyContext), already shipped this session: it
//     ranks REAL qualified_leads candidates by ICP/lead-score fit, decision-
//     maker classification, channel availability, and staleness, with a
//     real-data deterministic fallback when no LLM is configured. A
//     GrowthAdvisorRule returns a flat list of independent problem/gap
//     recommendations, not a ranked top-N "do these next" list grounded in
//     per-candidate contact/channel/evidence detail — rebuilding that
//     ranking logic a second time here, with a narrower SQL-only rule
//     shape, would either duplicate outreachStrategist.ts's real work or
//     silently diverge from it (two different "who to contact" answers for
//     the same tenant). The deliberate integration point is the existing
//     GET .../outreach-strategy route calling that module directly — not a
//     new growth_advisor_recommendations row here.
//   - "Which message performs better" — this is exactly section 15's job
//     (apps/api/src/lib/experimentEngine.ts's evaluateExperiment, now wired
//     end-to-end for 'email_subject' experiments via
//     advanceSequences.ts/outreachExperimentConversionSync.ts this same
//     round). evaluateExperiment already has its own, stricter, two-
//     proportion-z-test "never significant on a tiny sample" guarantee —
//     re-expressing "variant B appears to be winning" as a growthAdvisor
//     rule would either (a) use a cruder significance test than the real
//     one that already exists (dishonest), or (b) just restate
//     GET .../growth-experiments/:id/evaluate's own output in a different
//     place. Surfacing a concluded experiment's real winner is left to that
//     existing endpoint/UI, not duplicated here.
//
// The six real, SQL-grounded rules below cover the rest: which campaign
// produces the most meetings, why replies skew negative even when they do
// arrive, which follow-ups are overdue, which contacts show real buying
// interest, and which conversations need immediate attention.
// =============================================================================

// ---------------------------------------------------------------------------
// Rule (outreach 1): a specific campaign's meetings-per-member ratio is a
// real standout relative to this project's OTHER campaigns in the same
// window — "which campaign produces the most meetings", expressed as a
// relative comparison (never an arbitrary absolute threshold, since "3
// meetings" could be great or terrible depending on audience size) against
// a real baseline computed from this project's own other qualifying
// campaigns, same discipline as repHighStalledDealRatioRule's per-rep ratio
// comparison above.
//
// Backed by campaign_members (021_create_campaign_members.sql) joined to
// meetings (280_create_meetings.sql) via the real shared lead_id — the
// exact same real join lowCampaignReplyRateRule above already uses for
// lead_replies, extended here to meetings. This directly revisits (and
// supersedes, for this one specific real-joinable case) this file's own
// earlier documented gap-note above ("meetings and deals both key off
// lead_id only... computing 'meetings per campaign' would require
// inventing a join this schema doesn't support") — that note is simply
// incorrect for meetings specifically: campaign_members.lead_id and
// meetings.lead_id are both real, already-used columns, and
// lowCampaignReplyRateRule already proves this exact join pattern is real
// and correct for lead_replies. "Booked" means a REAL scheduled time, same
// definition outreachRevenueAttribution.ts's meetingsBooked uses (status
// NOT IN ('requested', 'cancelled')).
//
// Requires at least MIN_CAMPAIGN_MEMBERS_FOR_MEETING_RATE real members for
// a campaign's own ratio to be meaningful, AND at least
// MIN_QUALIFYING_CAMPAIGNS_FOR_BASELINE other qualifying campaigns to
// compute a real baseline average against — a project with only one real
// campaign has nothing to compare it to, so this never fires there.
const MIN_CAMPAIGN_MEMBERS_FOR_MEETING_RATE = 15;
const MIN_QUALIFYING_CAMPAIGNS_FOR_BASELINE = 2;
const STANDOUT_MEETING_RATIO_MULTIPLE = 2;

interface CampaignMeetingRow {
  campaign_id: string;
  campaign_name: string;
  member_count: string;
  meetings_booked_count: string;
}

export const campaignMeetingConversionRule: GrowthAdvisorRule = async (tenantDb, tenantId, projectId) => {
  const result = await tenantDb.query<CampaignMeetingRow>(
    `SELECT c.id AS campaign_id, c.name AS campaign_name,
            count(DISTINCT cm.lead_id) AS member_count,
            count(DISTINCT m.lead_id) FILTER (WHERE m.status NOT IN ('requested', 'cancelled')) AS meetings_booked_count
     FROM campaigns c
     JOIN campaign_members cm ON cm.tenant_id = c.tenant_id AND cm.campaign_id = c.id
     LEFT JOIN meetings m ON m.tenant_id = cm.tenant_id AND m.lead_id = cm.lead_id
     WHERE c.tenant_id = $1 AND c.project_id = $2
     GROUP BY c.id, c.name`,
    [tenantId, projectId],
  );

  const qualifying = result.rows
    .map((row) => ({
      campaignId: row.campaign_id,
      campaignName: row.campaign_name,
      memberCount: Number(row.member_count),
      meetingsBookedCount: Number(row.meetings_booked_count),
    }))
    .filter((row) => row.memberCount >= MIN_CAMPAIGN_MEMBERS_FOR_MEETING_RATE)
    .map((row) => ({ ...row, meetingRatio: row.meetingsBookedCount / row.memberCount }));

  if (qualifying.length < MIN_QUALIFYING_CAMPAIGNS_FOR_BASELINE + 1) return [];

  const recommendations: RecommendationInput[] = [];
  for (const candidate of qualifying) {
    const others = qualifying.filter((r) => r.campaignId !== candidate.campaignId);
    const othersAvgRatio = others.reduce((sum, r) => sum + r.meetingRatio, 0) / others.length;
    if (othersAvgRatio <= 0) continue; // no real baseline to compare against — don't guess
    if (candidate.meetingRatio < othersAvgRatio * STANDOUT_MEETING_RATIO_MULTIPLE) continue;

    recommendations.push({
      ruleKey: `campaign_meeting_conversion_standout:${candidate.campaignId}`,
      severity: "low",
      title: `Campaign "${candidate.campaignName}" books meetings at ${(candidate.meetingRatio * 100).toFixed(1)}% of members — well above this project's other campaigns`,
      description:
        `${candidate.meetingsBookedCount} of ${candidate.memberCount} real campaign members (${(candidate.meetingRatio * 100).toFixed(1)}%) ` +
        `for "${candidate.campaignName}" have a real scheduled meeting, versus a ${(othersAvgRatio * 100).toFixed(1)}% average across ` +
        `this project's other campaigns with enough members to compare. Consider allocating more prospects or budget to this campaign's approach.`,
      evidence: {
        campaignId: candidate.campaignId,
        campaignName: candidate.campaignName,
        memberCount: candidate.memberCount,
        meetingsBookedCount: candidate.meetingsBookedCount,
        meetingRatio: candidate.meetingRatio,
        othersAvgRatio,
        standoutMultiple: STANDOUT_MEETING_RATIO_MULTIPLE,
        minMembers: MIN_CAMPAIGN_MEMBERS_FOR_MEETING_RATE,
      },
      relatedGrowthStage: "outreach",
      suggestedAction: { actionType: "review_campaign_audience_and_message", campaignId: candidate.campaignId },
    });
  }
  return recommendations;
};

// ---------------------------------------------------------------------------
// Rule (outreach 2): of the real replies this project HAS received, most
// are negative-intent (objection / not_interested), not merely silence.
// Distinct from lowCampaignReplyRateRule above (which flags "too few people
// reply at all" — a volume/targeting problem) — this flags "people DO
// reply, but mostly to say no" (a messaging/offer-fit problem), the real
// "why people aren't responding [positively]" diagnostic the spec asks for
// that a bare reply-rate number cannot distinguish.
//
// Backed by lead_replies.intent (757_add_reply_intent_and_meeting_requested.sql)
// scoped to this project; a reply with intent IS NULL (recorded before that
// migration) is excluded from this specific rule rather than guessed into
// either bucket — it is counted neither as negative nor positive here (this
// rule only trusts the real, explicit intent taxonomy, unlike
// outreachRevenueAttribution.ts's positive-reply definition, which has a
// documented legacy fallback for a different, narrower purpose). Requires a
// real minimum number of intent-classified replies before a share is
// meaningful.
const MIN_INTENT_CLASSIFIED_REPLIES = 10;
const HIGH_NEGATIVE_INTENT_SHARE_THRESHOLD = 0.5;
const NEGATIVE_INTENTS = ["not_interested", "objection"];

export const highNegativeIntentReplyShareRule: GrowthAdvisorRule = async (tenantDb, tenantId, projectId) => {
  const result = await tenantDb.query<{ classified_count: string; negative_count: string }>(
    `SELECT count(*) FILTER (WHERE lr.intent IS NOT NULL) AS classified_count,
            count(*) FILTER (WHERE lr.intent = ANY($3)) AS negative_count
     FROM lead_replies lr
     WHERE lr.tenant_id = $1 AND lr.project_id = $2`,
    [tenantId, projectId, NEGATIVE_INTENTS],
  );
  const row = result.rows[0];
  const classifiedCount = Number(row?.classified_count ?? 0);
  if (classifiedCount < MIN_INTENT_CLASSIFIED_REPLIES) return [];
  const negativeCount = Number(row?.negative_count ?? 0);
  const negativeShare = negativeCount / classifiedCount;
  if (negativeShare < HIGH_NEGATIVE_INTENT_SHARE_THRESHOLD) return [];

  return [
    {
      ruleKey: "high_negative_intent_reply_share",
      severity: negativeShare >= 0.75 ? "high" : "medium",
      title: `${(negativeShare * 100).toFixed(0)}% of real classified replies are objections or "not interested"`,
      description:
        `${negativeCount} of ${classifiedCount} real lead_replies rows with a classified intent (${(negativeShare * 100).toFixed(1)}%) ` +
        `are 'objection' or 'not_interested' — people ARE replying, but mostly to decline, not merely staying silent. ` +
        `This points at message/offer/targeting fit, not deliverability or volume. Consider reviewing your value proposition and ICP targeting.`,
      evidence: {
        classifiedCount,
        negativeCount,
        negativeShare,
        threshold: HIGH_NEGATIVE_INTENT_SHARE_THRESHOLD,
        minSampleSize: MIN_INTENT_CLASSIFIED_REPLIES,
        negativeIntents: NEGATIVE_INTENTS,
      },
      relatedGrowthStage: "outreach",
      confidence: estimateConfidenceFromSampleSize(classifiedCount, MIN_INTENT_CLASSIFIED_REPLIES),
    },
  ];
};

// ---------------------------------------------------------------------------
// Rule (outreach 3): real CRM follow-up tasks created by the sequence
// engine (advanceSequences.ts's call_task/linkedin_task steps — see
// 049_create_crm_tasks.sql's sequence_enrollment_id) have sat open past a
// real overdue threshold — "which follow-ups are overdue", answered
// directly from the one real place a due-but-manual outreach action is
// tracked (a call/LinkedIn step is deliberately NOT automated — see
// advanceSequences.ts's own module doc — so a human must act on it, and
// this rule is what notices when they haven't).
const OVERDUE_TASK_THRESHOLD_DAYS = 2;
const MIN_OVERDUE_FOLLOW_UP_TASKS = 5;

export const overdueSequenceFollowUpTasksRule: GrowthAdvisorRule = async (tenantDb, tenantId, projectId) => {
  const result = await tenantDb.query<{ task_id: string }>(
    `SELECT ct.id AS task_id
     FROM crm_tasks ct
     WHERE ct.tenant_id = $1 AND ct.project_id = $2 AND ct.status = 'open'
       AND ct.sequence_enrollment_id IS NOT NULL
       AND ct.due_at IS NOT NULL AND ct.due_at < now() - ($3 * interval '1 day')
     ORDER BY ct.due_at ASC`,
    [tenantId, projectId, OVERDUE_TASK_THRESHOLD_DAYS],
  );
  const overdueTaskIds = result.rows.map((r) => r.task_id);
  if (overdueTaskIds.length < MIN_OVERDUE_FOLLOW_UP_TASKS) return [];

  return [
    {
      ruleKey: "overdue_sequence_follow_up_tasks",
      severity: overdueTaskIds.length >= 15 ? "high" : "medium",
      title: `${overdueTaskIds.length} sequence follow-up tasks (calls/LinkedIn messages) are overdue`,
      description:
        `${overdueTaskIds.length} real crm_tasks rows created by an outreach sequence's call_task/linkedin_task step ` +
        `have been open for more than ${OVERDUE_TASK_THRESHOLD_DAYS} day(s) past their due date — these are manual, ` +
        `human-required steps (deliberately not auto-sent) that no one has completed yet.`,
      evidence: {
        overdueCount: overdueTaskIds.length,
        sampleTaskIds: overdueTaskIds.slice(0, 20),
        overdueThresholdDays: OVERDUE_TASK_THRESHOLD_DAYS,
        minThreshold: MIN_OVERDUE_FOLLOW_UP_TASKS,
      },
      relatedGrowthStage: "outreach",
    },
  ];
};

// ---------------------------------------------------------------------------
// Rule (outreach 4): a lead showed a REAL positive buying signal in a reply
// (intent IN ('positive_interest','meeting_request'), or the pre-Phase-3-
// taxonomy legacy fallback classification = 'interested' — same exact
// "positive reply" definition outreachRevenueAttribution.ts's module doc
// already documents and verifies, reused here rather than re-defined a
// third time) but, a real number of days later, still has neither a real
// scheduled meeting nor any deals row — "which contacts show buying
// interest" AND are being left to go cold, the most actionable framing of
// that question.
const POSITIVE_INTENT_STALE_DAYS = 3;
const MIN_STALE_POSITIVE_INTENT_LEADS = 3;

export const positiveIntentRepliesGoingColdRule: GrowthAdvisorRule = async (tenantDb, tenantId, projectId) => {
  const result = await tenantDb.query<{ lead_id: string; reply_id: string; received_at: string }>(
    `SELECT DISTINCT ON (lr.lead_id) lr.lead_id, lr.id AS reply_id, lr.received_at
     FROM lead_replies lr
     WHERE lr.tenant_id = $1 AND lr.project_id = $2
       AND (
         lr.intent IN ('positive_interest', 'meeting_request')
         OR (lr.intent IS NULL AND lr.classification = 'interested')
       )
       AND lr.received_at < now() - ($3 * interval '1 day')
       AND NOT EXISTS (
         SELECT 1 FROM meetings m WHERE m.tenant_id = lr.tenant_id AND m.lead_id = lr.lead_id AND m.status NOT IN ('requested', 'cancelled')
       )
       AND NOT EXISTS (SELECT 1 FROM deals d WHERE d.tenant_id = lr.tenant_id AND d.lead_id = lr.lead_id)
     ORDER BY lr.lead_id, lr.received_at DESC`,
    [tenantId, projectId, POSITIVE_INTENT_STALE_DAYS],
  );
  const staleLeadIds = result.rows.map((r) => r.lead_id);
  if (staleLeadIds.length < MIN_STALE_POSITIVE_INTENT_LEADS) return [];

  return [
    {
      ruleKey: "positive_intent_replies_going_cold",
      severity: staleLeadIds.length >= 10 ? "high" : "medium",
      title: `${staleLeadIds.length} contacts showed real buying interest but have no meeting or deal yet`,
      description:
        `${staleLeadIds.length} leads replied with a positive-interest or meeting-request signal more than ` +
        `${POSITIVE_INTENT_STALE_DAYS} day(s) ago and still have no real scheduled meeting and no deals row — ` +
        `real buying interest that risks going cold without a human following up.`,
      evidence: {
        staleCount: staleLeadIds.length,
        sampleLeadIds: staleLeadIds.slice(0, 20),
        staleDaysThreshold: POSITIVE_INTENT_STALE_DAYS,
        minThreshold: MIN_STALE_POSITIVE_INTENT_LEADS,
      },
      relatedGrowthStage: "outreach",
      suggestedAction: { actionType: "review_positive_replies_without_follow_up", leadIds: staleLeadIds.slice(0, 50) },
    },
  ];
};

// ---------------------------------------------------------------------------
// Rule (outreach 5): a lead asked for a meeting (a real 'requested' meetings
// row — 757_add_reply_intent_and_meeting_requested.sql's new status/
// booking_provider = 'reply_detected' value, created by replyIngestion.ts's
// meeting-request workflow) and it has sat with no real time ever set —
// "which conversations need immediate attention", the single most
// time-sensitive real signal this schema has: a real prospect is actively
// waiting on a human to pick a time. Zero-minimum-sample-size (same "has
// this specific real, urgent thing happened at all" rationale as
// noWebsiteAnalysisRunRule/noIcpProfileExistsRule above) — even one
// real stale meeting request is worth surfacing immediately, unlike a
// rate/ratio rule that needs real volume to be statistically meaningful.
const URGENT_MEETING_REQUEST_AGE_HOURS = 24;

export const unscheduledMeetingRequestsNeedAttentionRule: GrowthAdvisorRule = async (
  tenantDb,
  tenantId,
  projectId,
) => {
  const result = await tenantDb.query<{ meeting_id: string; lead_id: string; created_at: string }>(
    `SELECT m.id AS meeting_id, m.lead_id, m.created_at
     FROM meetings m
     WHERE m.tenant_id = $1 AND m.project_id = $2 AND m.status = 'requested'
       AND m.created_at < now() - ($3 * interval '1 hour')
     ORDER BY m.created_at ASC`,
    [tenantId, projectId, URGENT_MEETING_REQUEST_AGE_HOURS],
  );
  const staleRequestIds = result.rows.map((r) => r.meeting_id);
  if (staleRequestIds.length === 0) return [];

  return [
    {
      ruleKey: "unscheduled_meeting_requests_need_attention",
      severity: staleRequestIds.length >= 5 ? "high" : "medium",
      title: `${staleRequestIds.length} meeting request(s) from real replies have no time set yet`,
      description:
        `${staleRequestIds.length} real meetings row(s) with status = 'requested' (a lead asked for a call/demo in a ` +
        `reply, no time proposed yet) have been waiting more than ${URGENT_MEETING_REQUEST_AGE_HOURS} hour(s) for a ` +
        `human to actually schedule a real time. These conversations need immediate attention before the prospect's ` +
        `interest cools.`,
      evidence: {
        staleRequestCount: staleRequestIds.length,
        sampleMeetingIds: staleRequestIds.slice(0, 20),
        ageThresholdHours: URGENT_MEETING_REQUEST_AGE_HOURS,
      },
      relatedGrowthStage: "outreach",
      suggestedAction: { actionType: "schedule_requested_meetings", meetingIds: staleRequestIds.slice(0, 50) },
    },
  ];
};

export const GROWTH_ADVISOR_RULES: GrowthAdvisorRule[] = [
  highInvalidEmailRateRule,
  tooManyUnassignedLeadsRule,
  weakLandingPageConversionRule,
  qualifiedLeadsNotConvertingToDealsRule,
  unresolvedHighSeverityCrawlIssuesRule,
  lateStageDealPoorHealthRule,
  repHighStalledDealRatioRule,
  qualifiedLeadNoMeetingScheduledRule,
  firstIncompleteJourneyStageRule,
  noWebsiteAnalysisRunRule,
  noIcpProfileExistsRule,
  zeroDiscoveredLeadsRule,
  leadsExistButNoneScoredRule,
  qualifiedLeadsButNoCampaignsRule,
  competitorPricingChangeDetectedRule,
  competitorContentVolumeSurgeRule,
  lowVisitorToLeadConversionRule,
  lowCampaignReplyRateRule,
  campaignMeetingConversionRule,
  highNegativeIntentReplyShareRule,
  overdueSequenceFollowUpTasksRule,
  positiveIntentRepliesGoingColdRule,
  unscheduledMeetingRequestsNeedAttentionRule,
];

/**
 * Business-area taxonomy for the Growth Advisor UI (Section 4 of the
 * redesign spec: "Business Health overview"). This is a static, deterministic
 * mapping from each rule's own stable key (the part of `ruleKey` before any
 * `:<entityId>` suffix) to one of 6 real areas this rule engine actually
 * evaluates — never inferred at runtime, never guessed per-recommendation.
 * Every rule above is assigned exactly one area below; a rule added later
 * without an entry here fails loudly (see `getBusinessArea`'s dev-time
 * assertion in growthAdvisor.test.ts) rather than silently rendering as
 * "unknown".
 */
export type GrowthAdvisorArea =
  | "prospecting"
  | "marketing_campaigns"
  | "landing_pages"
  | "seo_website"
  | "sales_pipeline"
  | "growth_setup"
  | "outreach";

export const GROWTH_ADVISOR_AREAS: GrowthAdvisorArea[] = [
  "prospecting",
  "marketing_campaigns",
  "landing_pages",
  "seo_website",
  "sales_pipeline",
  "growth_setup",
  "outreach",
];

export const GROWTH_ADVISOR_AREA_LABELS: Record<GrowthAdvisorArea, string> = {
  prospecting: "Prospecting & lead management",
  marketing_campaigns: "Marketing campaigns",
  landing_pages: "Landing pages & conversion",
  seo_website: "SEO, website & market intelligence",
  sales_pipeline: "Sales pipeline & deals",
  growth_setup: "Business setup & growth journey",
  // Phase 4 ("Intelligence") section 16 — the AI Outreach Advisor's own
  // area, distinct from "marketing_campaigns" (campaign-level setup/
  // audience gaps) because every rule below is about REAL per-reply/
  // per-meeting/per-task outreach signal (lead_replies.intent, meetings,
  // crm_tasks, communication_events), not campaign configuration.
  outreach: "Outreach & conversations",
};

/** Route segment (relative to a project's base path) linking to this area's primary existing module. */
export const GROWTH_ADVISOR_AREA_LINKS: Record<GrowthAdvisorArea, string> = {
  prospecting: "/lead-generation-workflow",
  marketing_campaigns: "/campaigns",
  landing_pages: "/landing-pages",
  seo_website: "/market-intelligence",
  sales_pipeline: "/sales-pipeline",
  growth_setup: "/growth-journey",
  // Same route segment journeyStages.ts's own JOURNEY_STAGE_ROUTES.outreach
  // already uses for this exact real module — never a second, diverging
  // route for the same destination.
  outreach: "/sequences",
};

interface GrowthAdvisorRuleMeta {
  /** Stable rule key prefix (matches the part of ruleKey before any `:<entityId>` suffix). */
  key: string;
  label: string;
  area: GrowthAdvisorArea;
  run: GrowthAdvisorRule;
}

const RULE_METADATA: GrowthAdvisorRuleMeta[] = [
  { key: "high_invalid_email_rate", label: "Prospecting campaign email quality", area: "prospecting", run: highInvalidEmailRateRule },
  { key: "too_many_unassigned_leads", label: "Unassigned leads", area: "prospecting", run: tooManyUnassignedLeadsRule },
  { key: "weak_landing_page_conversion", label: "Landing page conversion", area: "landing_pages", run: weakLandingPageConversionRule },
  {
    key: "qualified_leads_not_converting_to_deals",
    label: "Qualified leads stuck without a deal",
    area: "sales_pipeline",
    run: qualifiedLeadsNotConvertingToDealsRule,
  },
  {
    key: "unresolved_high_severity_seo_issues",
    label: "Unresolved SEO issues",
    area: "seo_website",
    run: unresolvedHighSeverityCrawlIssuesRule,
  },
  { key: "late_stage_deal_poor_health", label: "Stalled late-stage deals", area: "sales_pipeline", run: lateStageDealPoorHealthRule },
  { key: "rep_high_stalled_deal_ratio", label: "Rep stalled-deal ratio", area: "sales_pipeline", run: repHighStalledDealRatioRule },
  {
    key: "qualified_lead_no_meeting_scheduled",
    label: "Qualified leads with no meeting",
    area: "sales_pipeline",
    run: qualifiedLeadNoMeetingScheduledRule,
  },
  { key: "incomplete_journey_stage", label: "Next Growth Journey stage", area: "growth_setup", run: firstIncompleteJourneyStageRule },
  { key: "no_website_analysis_run", label: "No website analysis run", area: "seo_website", run: noWebsiteAnalysisRunRule },
  { key: "no_icp_profile_exists", label: "No ICP profile yet", area: "growth_setup", run: noIcpProfileExistsRule },
  { key: "zero_discovered_leads", label: "No prospects discovered yet", area: "prospecting", run: zeroDiscoveredLeadsRule },
  { key: "leads_exist_but_none_scored", label: "Leads not yet scored", area: "prospecting", run: leadsExistButNoneScoredRule },
  {
    key: "qualified_leads_no_campaigns",
    label: "Qualified leads with no campaign",
    area: "marketing_campaigns",
    run: qualifiedLeadsButNoCampaignsRule,
  },
  {
    key: "competitor_pricing_change_detected",
    label: "Competitor pricing changes",
    area: "seo_website",
    run: competitorPricingChangeDetectedRule,
  },
  {
    key: "competitor_content_volume_surge",
    label: "Competitor content surge",
    area: "seo_website",
    run: competitorContentVolumeSurgeRule,
  },
  {
    key: "low_visitor_to_lead_conversion",
    label: "Visitor-to-lead conversion",
    area: "marketing_campaigns",
    run: lowVisitorToLeadConversionRule,
  },
  { key: "low_campaign_reply_rate", label: "Campaign reply rate", area: "marketing_campaigns", run: lowCampaignReplyRateRule },
  {
    key: "campaign_meeting_conversion_standout",
    label: "Standout campaign meeting conversion",
    area: "outreach",
    run: campaignMeetingConversionRule,
  },
  {
    key: "high_negative_intent_reply_share",
    label: "Negative-intent reply share",
    area: "outreach",
    run: highNegativeIntentReplyShareRule,
  },
  {
    key: "overdue_sequence_follow_up_tasks",
    label: "Overdue sequence follow-up tasks",
    area: "outreach",
    run: overdueSequenceFollowUpTasksRule,
  },
  {
    key: "positive_intent_replies_going_cold",
    label: "Buying-interest replies going cold",
    area: "outreach",
    run: positiveIntentRepliesGoingColdRule,
  },
  {
    key: "unscheduled_meeting_requests_need_attention",
    label: "Unscheduled meeting requests",
    area: "outreach",
    run: unscheduledMeetingRequestsNeedAttentionRule,
  },
];

const AREA_BY_RULE_KEY: Record<string, GrowthAdvisorArea> = Object.fromEntries(
  RULE_METADATA.map((m) => [m.key, m.area]),
);

/** Derives the business area for a recommendation's `rule_key` (which may carry a `:<entityId>` suffix). */
export function getBusinessArea(ruleKey: string): GrowthAdvisorArea | null {
  const base = ruleKey.includes(":") ? ruleKey.slice(0, ruleKey.indexOf(":")) : ruleKey;
  return AREA_BY_RULE_KEY[base] ?? null;
}

export { RULE_METADATA as GROWTH_ADVISOR_RULE_METADATA };

let growthAdvisorSavepointCounter = 0;

/**
 * Runs one rule inside its own SAVEPOINT so a bug in a single rule (a bad
 * join, a table that doesn't exist yet in this environment) can never
 * poison the shared tenant-scoped transaction for every other rule, nor
 * abort the whole evaluation run — same SAVEPOINT-isolation convention as
 * apps/api/src/lib/pgOptional.ts's runOptional, generalized here to wrap an
 * entire rule function (which may issue several queries) rather than one
 * query. Returns the rule's recommendations on success, or records a real
 * failure (never silently swallowed, never fabricated as "zero issues
 * found") on error.
 */
async function runRuleIsolated(
  tenantDb: pg.PoolClient,
  meta: GrowthAdvisorRuleMeta,
  tenantId: string,
  projectId: string,
): Promise<{ inputs: RecommendationInput[] } | { error: string }> {
  const savepoint = `growth_advisor_sp_${growthAdvisorSavepointCounter++}`;
  await tenantDb.query(`SAVEPOINT ${savepoint}`);
  try {
    const inputs = await meta.run(tenantDb, tenantId, projectId);
    await tenantDb.query(`RELEASE SAVEPOINT ${savepoint}`);
    return { inputs };
  } catch (err) {
    await tenantDb.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
    await tenantDb.query(`RELEASE SAVEPOINT ${savepoint}`);
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

export interface GrowthAdvisorRunResult {
  recommendations: GrowthRecommendationRow[];
  rulesEvaluated: number;
  rulesSucceeded: number;
  rulesFailed: { key: string; label: string; area: GrowthAdvisorArea; error: string }[];
}

export interface GrowthRecommendationRow {
  id: string;
  tenant_id: string;
  project_id: string;
  rule_key: string;
  severity: RecommendationSeverity;
  title: string;
  description: string;
  evidence: Record<string, unknown>;
  // 'actioned' is kept for backward compatibility with any row already
  // written under that status before this round — new writes use
  // 'in_progress' (action prepared/approved, not yet verified complete) and
  // 'completed' (action executed AND verified) instead, so a recommendation
  // is never presented as successfully done before it actually is. See
  // 710_extend_growth_advisor_recommendations.sql.
  status: "new" | "acknowledged" | "dismissed" | "actioned" | "in_progress" | "completed";
  suggested_action: Record<string, unknown> | null;
  related_growth_stage: JourneyStageKey | null;
  confidence: number | null;
  expected_impact: ExpectedImpact | null;
  outcome: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
}

const RECOMMENDATION_COLUMNS =
  "id, tenant_id, project_id, rule_key, severity, title, description, evidence, status, suggested_action, " +
  "related_growth_stage, confidence, expected_impact, outcome, created_at, updated_at";

/**
 * Runs every rule for this tenant/project (inside the caller's own
 * tenant-scoped transaction — callers must already have `tenantDb` from
 * `req.tenantDb` or `withTenantContext`), and upserts the result: if an open
 * (status = 'new' or 'acknowledged') recommendation already exists for the
 * same rule_key, its evidence/title/description/severity/suggested_action
 * are refreshed in place (never a duplicate row); otherwise a new row is
 * inserted. A rule_key no longer produced by this run is left untouched
 * (e.g. a dismissed row stays dismissed; a previously-open row for a
 * condition that has since resolved itself is NOT auto-resolved here — a
 * human dismisses it, same convention as the `approvals` queue never
 * auto-expiring a pending row on its own).
 */
export async function runGrowthAdvisor(
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
): Promise<GrowthAdvisorRunResult> {
  const allInputs: RecommendationInput[] = [];
  const rulesFailed: GrowthAdvisorRunResult["rulesFailed"] = [];
  for (const meta of RULE_METADATA) {
    const result = await runRuleIsolated(tenantDb, meta, tenantId, projectId);
    if ("error" in result) {
      rulesFailed.push({ key: meta.key, label: meta.label, area: meta.area, error: result.error });
    } else {
      allInputs.push(...result.inputs);
    }
  }

  const upserted: GrowthRecommendationRow[] = [];
  for (const input of allInputs) {
    const existing = await tenantDb.query<{ id: string }>(
      `SELECT id FROM growth_advisor_recommendations
       WHERE tenant_id = $1 AND project_id = $2 AND rule_key = $3 AND status IN ('new', 'acknowledged')`,
      [tenantId, projectId, input.ruleKey],
    );

    if (existing.rowCount && existing.rowCount > 0) {
      const updated = await tenantDb.query<GrowthRecommendationRow>(
        `UPDATE growth_advisor_recommendations
         SET severity = $4, title = $5, description = $6, evidence = $7::jsonb, suggested_action = $8::jsonb,
             related_growth_stage = $9, confidence = $10, expected_impact = $11::jsonb
         WHERE id = $1 AND tenant_id = $2 AND project_id = $3
         RETURNING ${RECOMMENDATION_COLUMNS}`,
        [
          existing.rows[0].id,
          tenantId,
          projectId,
          input.severity,
          input.title,
          input.description,
          JSON.stringify(input.evidence),
          input.suggestedAction ? JSON.stringify(input.suggestedAction) : null,
          input.relatedGrowthStage ?? null,
          input.confidence ?? null,
          input.expectedImpact ? JSON.stringify(input.expectedImpact) : null,
        ],
      );
      upserted.push(updated.rows[0]);
    } else {
      const inserted = await tenantDb.query<GrowthRecommendationRow>(
        `INSERT INTO growth_advisor_recommendations
           (tenant_id, project_id, rule_key, severity, title, description, evidence, suggested_action,
            related_growth_stage, confidence, expected_impact)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11::jsonb)
         RETURNING ${RECOMMENDATION_COLUMNS}`,
        [
          tenantId,
          projectId,
          input.ruleKey,
          input.severity,
          input.title,
          input.description,
          JSON.stringify(input.evidence),
          input.suggestedAction ? JSON.stringify(input.suggestedAction) : null,
          input.relatedGrowthStage ?? null,
          input.confidence ?? null,
          input.expectedImpact ? JSON.stringify(input.expectedImpact) : null,
        ],
      );
      upserted.push(inserted.rows[0]);
    }
  }

  return {
    recommendations: upserted,
    rulesEvaluated: RULE_METADATA.length,
    rulesSucceeded: RULE_METADATA.length - rulesFailed.length,
    rulesFailed,
  };
}

export { RECOMMENDATION_COLUMNS };
