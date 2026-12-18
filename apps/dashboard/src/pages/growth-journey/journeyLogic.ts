// Pure helpers for the Growth Journey page: stage copy, the stage-key -> real
// frontend route mapping (the backend's `route` field on each stage is only a
// hint, e.g. "profile" or "deals" — never a confirmed frontend path), and the
// guided-vs-condensed mode decision. Kept separate from the component so both
// are easy to unit test without rendering anything.
import type { JourneyStage, JourneyStageKey } from "../../api/types";

// Expanded from 7 to 9 stages (master spec Section 5A) — see the matching
// comment on apps/api/src/lib/journeyStages.ts's JOURNEY_STAGE_KEYS for the
// full reasoning. visitor_analytics and outreach are the two genuinely new
// stages; every other key is unchanged (only market_intelligence/
// lead_generation/sales_conversion's *labels* were refreshed to reflect
// their broadened real signals — their keys, and all other stages'
// behavior, are untouched).
export const JOURNEY_STAGE_KEYS: JourneyStageKey[] = [
  "business_setup",
  "market_intelligence",
  "visitor_analytics",
  "icp",
  "lead_generation",
  "marketing_engagement",
  "outreach",
  "sales_conversion",
  "growth_optimization",
];

export const STAGE_LABELS: Record<JourneyStageKey, string> = {
  business_setup: "Business Setup",
  market_intelligence: "Market Intelligence",
  visitor_analytics: "Visitor Analytics",
  icp: "Ideal Customer Profile",
  lead_generation: "Lead Generation & Prospect Discovery",
  marketing_engagement: "Marketing & Engagement",
  outreach: "Outreach",
  sales_conversion: "Sales Conversion",
  growth_optimization: "Growth Optimization",
};

/** One honest, static sentence per stage — no invented metrics. */
export const STAGE_WHY: Record<JourneyStageKey, string> = {
  business_setup: "Your website and value proposition tell every other stage (and the AI agents) what you actually sell.",
  market_intelligence: "Knowing your competitors shows where you can win and what to say differently.",
  visitor_analytics: "Real visitor and session data shows whether your site is actually attracting an audience.",
  icp: "A clear ideal customer profile is what scoring, campaigns and sales all target.",
  lead_generation: "Discovering and scoring prospects is how you know which ones are worth your time.",
  marketing_engagement: "Campaigns and content are what turn traffic into leads.",
  outreach: "Sequences turn a qualified lead into an actual conversation.",
  sales_conversion: "A tracked pipeline is how leads actually become revenue.",
  growth_optimization: "Experiments and traffic data are how you keep improving once the funnel is live.",
};

/**
 * Real frontend route segment for each stage, relative to the project base
 * path (e.g. `/tenants/:t/projects/:p`). Chosen by reading the actual pages
 * that write the data each stage's signal is computed from (see
 * apps/api/src/lib/journeyStages.ts) — not by taking the backend's `route`
 * hint literally, since it is not a frontend path.
 *
 * `icp` points at the dedicated IcpWorkspacePage (route "icp-workspace") —
 * the real draft/approved/archived lifecycle lives there now, not only in
 * the onboarding wizard.
 *
 * `market_intelligence` points at Market Intelligence's own "Overview" tab
 * (apps/dashboard/src/pages/MarketIntelligencePage.tsx, the default tab when
 * no `?tab=` is given) — NOT at `?tab=growth-intelligence-report`, which this
 * used to link to directly. That report tab is the single worst landing
 * experience for a first-time/no-data project: when nothing has been
 * analyzed yet it stacks "hasn't been analyzed yet" / empty-state cards one
 * after another (crawl coverage, executive summary, business understanding,
 * products, target audience, ICP, competitor intelligence, keyword
 * opportunities, conversion opportunities, SEO findings — nine near-empty
 * cards in a row) exactly as Growth Journey Stage 2's bug report described.
 * The Overview tab already is the compact KPI dashboard with real counts and
 * clear "Add a competitor" / "Analyze your website" actions — the actual
 * Market Intelligence module's own landing page — so Stage 2 now opens that
 * instead. The Growth Intelligence Report tab is still reachable from
 * Overview's own cross-links once there's something to report on.
 *
 * `outreach` has no dedicated outreach/sequences management page yet when
 * this stage was added — apps/api/src/routes/sequences.ts is real and wired,
 * but had no frontend page until FollowUpSequencesPage.tsx shipped this same
 * round (route "follow-ups"); points there now rather than the earlier
 * "priority-queue" placeholder.
 *
 * `lead_generation` points straight at Discovery (route "discovery") now —
 * the guided LeadGenerationWorkflowPage it used to point at was retired
 * (Growth Workspace Consolidation, phase 1: it reused Discovery's exact
 * APIs/data with no unique functionality of its own, per its own header
 * comment and PAGE_GUIDES' "notes" for "discovery" below). Discovery and
 * Priority Queue are both reachable from the Acquisition workspace's tab
 * strip now, so a first-time user isn't left without the next step. There is
 * no standalone Scoring page any more (its rubric CRUD moved into a
 * RubricDrawer reachable from Discovery/Priority Queue, and its per-lead
 * score/fit/explanation moved onto Discovery cards, Priority Queue rows and
 * Lead Detail — see apps/dashboard/src/components/leadScore/).
 */
const STAGE_ROUTE_SEGMENT: Record<JourneyStageKey, string> = {
  business_setup: "onboarding",
  market_intelligence: "market-intelligence",
  visitor_analytics: "site-analytics",
  icp: "icp-workspace",
  lead_generation: "discovery",
  marketing_engagement: "campaigns",
  outreach: "follow-ups",
  sales_conversion: "sales-pipeline",
  // Routes to the Growth Analytics & Optimization overview
  // (GrowthOptimizationOverviewPage), not straight to Growth Experiments --
  // a customer following the journey sees the real analytics rollups first,
  // with Growth Experiments linked from there as one of its features. See
  // that page's own header comment for why a direct "growth-experiments"
  // link was the wrong entry point.
  growth_optimization: "growth-optimization",
};

/** Real frontend path for a stage's CTA, given the project's base path (no trailing slash). */
export function stageRoutePath(stageKey: JourneyStageKey, projectBasePath: string): string {
  const segment = STAGE_ROUTE_SEGMENT[stageKey];
  return `${projectBasePath}/${segment}`;
}

export type JourneyMode = "guided" | "condensed";

/**
 * Guided mode shows the 9-stage stepper whenever there's a real stage still
 * worth acting on (not completed and not dismissed). Condensed mode (the
 * absorbed Command Center) shows once every stage is either completed or the
 * person dismissed it — including the `overallProgressPct === 100` case,
 * which is just the special case where every stage is completed.
 */
export function journeyMode(stages: Pick<JourneyStage, "status" | "dismissed">[]): JourneyMode {
  const hasActionableStage = stages.some((s) => s.status !== "completed" && !s.dismissed);
  return hasActionableStage ? "guided" : "condensed";
}

export type StageDisclosure = "completed" | "current" | "next" | "future";

/**
 * Progressive disclosure for the guided stepper: the current stage and the
 * one after it are expanded by default, completed stages collapse to a
 * summary row, and everything further out is collapsed/greyed.
 */
export function stageDisclosure(stages: JourneyStage[], currentStageKey: JourneyStageKey): Map<JourneyStageKey, StageDisclosure> {
  const currentIndex = stages.findIndex((s) => s.key === currentStageKey);
  const nextIndex = stages.findIndex((s, i) => i > currentIndex && s.status !== "completed" && !s.dismissed);
  const map = new Map<JourneyStageKey, StageDisclosure>();
  stages.forEach((s, i) => {
    if (s.status === "completed") {
      map.set(s.key, "completed");
    } else if (i === currentIndex) {
      map.set(s.key, "current");
    } else if (nextIndex !== -1 && i === nextIndex) {
      map.set(s.key, "next");
    } else {
      map.set(s.key, "future");
    }
  });
  return map;
}

/**
 * Plain-language guide for each stage, shown on the Growth Journey page.
 * `tasks` explain what the person does; `doneWhen` is the exact rule the
 * backend uses to mark the stage complete (apps/api/src/lib/journeyStages.ts)
 * — individual tasks are not tracked, so they are never shown as ticked.
 */
export interface StageGuide {
  description: string;
  tasks: string[];
  doneWhen: string;
  cta: string;
  outcome: string;
}

export const STAGE_GUIDE: Record<JourneyStageKey, StageGuide> = {
  business_setup: {
    description: "Tell DevLauch about your business.",
    tasks: ["Add your business profile", "Add your website", "Choose your industry", "Describe what you offer"],
    doneWhen: "your business profile has a website and a value proposition",
    cta: "Complete Business Setup",
    outcome: "DevLauch understands what you sell and who it's for.",
  },
  market_intelligence: {
    description: "See who you compete with and where you can win.",
    tasks: ["Add the competitors you know", "Review their positioning", "Run a growth analysis of your website"],
    doneWhen: "you track a competitor or have run a growth analysis",
    cta: "Research your market",
    outcome: "A clear picture of your market, competitors and opportunities for differentiation.",
  },
  visitor_analytics: {
    description: "Install tracking so you can see who is actually visiting your website.",
    tasks: ["Install the website tracking widget", "Confirm visits are being recorded"],
    doneWhen: "a tracked visitor session or visitor is recorded",
    cta: "Set up visitor tracking",
    outcome: "Real visitor and session data you can use everywhere else in the funnel.",
  },
  icp: {
    description: "Describe the customers you want most.",
    tasks: ["Pick an industry template or start your own", "Set your primary ideal customer profile"],
    doneWhen: "a primary ideal customer profile is set",
    cta: "Define your ideal customer",
    outcome: "Scoring, campaigns and sales all aim at the same customers.",
  },
  lead_generation: {
    description: "Discover new prospects and see which ones are worth your time.",
    tasks: ["Run prospect discovery", "Set up a scoring rubric", "Score your leads"],
    doneWhen: "a lead has a score, or prospect discovery has found an organization",
    cta: "Find and score leads",
    outcome: "A ranked list of prospects to focus on first.",
  },
  marketing_engagement: {
    description: "Reach your prospects with campaigns, pages and content.",
    tasks: ["Draft a campaign", "Build a landing page", "Plan social or blog content"],
    doneWhen: "a campaign, landing page or content calendar item exists",
    cta: "Start engaging prospects",
    outcome: "Your first outreach is drafted and ready for approval — nothing is sent automatically.",
  },
  outreach: {
    description: "Turn qualified prospects into meaningful business conversations and revenue opportunities.",
    tasks: ["Build an outreach sequence", "Enroll a qualified lead"],
    doneWhen: "an outreach sequence exists, or a lead is enrolled in one",
    cta: "Set up outreach",
    outcome: "Qualified leads move through a tracked, AI-assisted, multi-step outreach sequence — approval-controlled and connected to your CRM and acquisition analytics from first message to meeting or sale.",
  },
  sales_conversion: {
    description: "Track deals and real conversations from first meeting to closed revenue.",
    tasks: ["Add your first deal", "Move it through your pipeline stages", "Review open conversations and CRM tasks"],
    doneWhen: "a deal, chatbot conversation or CRM task exists",
    cta: "Open your sales pipeline",
    outcome: "You can see which leads are turning into revenue, and what's still open.",
  },
  growth_optimization: {
    description: "Measure what works and keep improving it.",
    tasks: ["Start a growth experiment", "Review the Growth Advisor's recommendations"],
    doneWhen: "a growth experiment exists or the Growth Advisor has produced a recommendation",
    cta: "Optimize your growth",
    outcome: "Real experiment and recommendation data to guide your next decisions.",
  },
};

/** The stage after `key` in journey order, or null for the last one. */
export function nextStageKey(key: JourneyStageKey): JourneyStageKey | null {
  const i = JOURNEY_STAGE_KEYS.indexOf(key);
  return i >= 0 && i < JOURNEY_STAGE_KEYS.length - 1 ? JOURNEY_STAGE_KEYS[i + 1]! : null;
}

export type StageState = "completed" | "in_progress" | "current" | "skipped" | "upcoming";

/**
 * Display state for the timeline: real completion first, then skipped
 * (an explicit user choice), then the backend's own real `in_progress`
 * evidence (business_setup/icp/lead_generation only — see
 * apps/api/src/lib/journeyStages.ts), then the backend's current stage,
 * then everything else. `in_progress` is a real, persisted backend status —
 * never derived/guessed client-side.
 */
export function stageState(stage: Pick<JourneyStage, "key" | "status" | "dismissed">, currentStageKey: JourneyStageKey): StageState {
  if (stage.status === "completed") return "completed";
  if (stage.dismissed) return "skipped";
  if (stage.status === "in_progress") return "in_progress";
  if (stage.key === currentStageKey) return "current";
  return "upcoming";
}

/** First name for the welcome line, falling back to the email's local part. */
export function greetingName(fullName: string | null | undefined, email: string | undefined): string {
  const first = fullName?.trim().split(/\s+/)[0];
  if (first) return first;
  const local = email?.split("@")[0];
  return local || "there";
}
