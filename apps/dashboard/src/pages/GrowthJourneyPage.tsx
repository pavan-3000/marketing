// The Growth Journey: the 9-stage guided onboarding/growth flow that is the
// default landing page for a project (TenantPage.tsx redirects here once it
// resolves which project to show). Two modes:
//
// - Guided mode, while any stage is still actionable: a personal welcome
//   with the one recommended next action, the AI Growth Guide, a 9-stage
//   timeline and a detail panel for the selected stage. Completion comes
//   only from GET .../journey's live status/evidence — opening a stage never
//   marks it done.
// - Condensed mode, once every stage is completed or skipped: a "setup
//   complete" confirmation plus a CTA to the permanent Growth Overview page
//   (GrowthOverviewPage.tsx, at .../growth-overview), which now owns the
//   Growth Command Center widgets.
import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import {
  Activity,
  ArrowRight,
  Building2,
  Check,
  CheckCircle2,
  Circle,
  Compass,
  CornerUpRight,
  Handshake,
  Lightbulb,
  LineChart,
  Loader2,
  Megaphone,
  Send,
  Sparkles,
  Target,
  TrendingUp,
  type LucideIcon,
} from "lucide-react";
import { Layout } from "../components/Layout";
import { useAuth } from "../auth/AuthContext";
import { api } from "../api/client";
import type { GrowthAdvisorRecommendation, JourneyResponse, JourneyStage, JourneyStageKey, Project, Tenant } from "../api/types";
import { Badge, type BadgeTone } from "../ui/Badge";
import { Button } from "../ui/Button";
import { ProgressBar } from "../ui/ProgressBar";
import { Skeleton, SkeletonText } from "../ui/Skeleton";
import { cn } from "../ui/cn";
import { getLastViewedStage, setLastViewedStage } from "../lib/lastViewedStage";
import { dataOf, useSource, type Source } from "./command-center/useSource";
import { InlineError, SectionLink } from "./command-center/widgets";
import {
  STAGE_GUIDE,
  STAGE_LABELS,
  STAGE_WHY,
  greetingName,
  journeyMode,
  nextStageKey,
  stageRoutePath,
  stageState,
  type StageState,
} from "./growth-journey/journeyLogic";

export function GrowthJourneyPage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();
  const { user } = useAuth();
  const ready = Boolean(tenantId && projectId);
  const T = tenantId ? `/tenants/${tenantId}` : "";
  const P = ready ? `${T}/projects/${projectId}` : "";

  const [journey, reloadJourney] = useSource(ready ? () => api.get<JourneyResponse>(`${P}/journey`) : null, [P]);
  const [advisor] = useSource(
    ready ? () => api.get<{ recommendations: GrowthAdvisorRecommendation[] }>(`${P}/growth-advisor/recommendations?status=new`).then((r) => r.recommendations) : null,
    [P],
  );
  const [tenant] = useSource(tenantId ? () => api.get<{ tenant: Tenant }>(T).then((r) => r.tenant) : null, [T]);
  const [project] = useSource(ready ? () => api.get<{ project: Project }>(P).then((r) => r.project) : null, [P]);

  const data = dataOf(journey);
  const names = {
    person: greetingName(user?.fullName, user?.email),
    workspace: dataOf(tenant)?.name ?? null,
    project: dataOf(project)?.name ?? null,
  };

  async function handleDismiss(stageKey: JourneyStageKey) {
    try {
      await api.post(`${P}/journey/${stageKey}/dismiss`);
    } catch {
      // Non-fatal — the reload below will just show it as still pending.
    }
    reloadJourney();
  }

  function handleView(stageKey: JourneyStageKey) {
    // Fire-and-forget: a view record is a nice-to-have, never worth blocking the UI for.
    void api.post(`${P}/journey/${stageKey}/view`).catch(() => {});
  }

  return (
    <Layout crumbs={[{ label: "Workspace", to: T }, { label: "Growth Journey" }]}>
      <div data-ui className="flex flex-col gap-4 font-sans">
        {journey.status === "loading" && !data ? (
          <JourneySkeleton />
        ) : journey.status === "error" ? (
          <InlineError message={journey.message} onRetry={reloadJourney} />
        ) : data ? (
          journeyMode(data.stages) === "guided" ? (
            <GuidedJourney data={data} P={P} names={names} advisor={advisor} onDismiss={handleDismiss} onView={handleView} />
          ) : (
            <CondensedJourney data={data} advisor={dataOf(advisor) ?? []} P={P} names={names} />
          )
        ) : null}
      </div>
    </Layout>
  );
}

interface Names {
  person: string;
  workspace: string | null;
  project: string | null;
}

function JourneySkeleton() {
  return (
    <>
      <div className="grid gap-4 lg:grid-cols-3">
        <Skeleton className="h-52 rounded-card lg:col-span-2" />
        <Skeleton className="h-52 rounded-card" />
      </div>
      <Skeleton className="h-24 rounded-card" />
      <SkeletonText lines={5} />
    </>
  );
}

/* ================================================================== */
/* Guided mode                                                        */

/** The backend's evidence text, verbatim, with a capital first letter. */
function sentence(text: string): string {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

const STATE_BADGE: Record<StageState, { tone: BadgeTone; label: string }> = {
  completed: { tone: "success", label: "Done" },
  in_progress: { tone: "info", label: "In progress" },
  current: { tone: "brand", label: "Current stage" },
  skipped: { tone: "outline", label: "Skipped" },
  upcoming: { tone: "neutral", label: "Upcoming" },
};

/** One simple, relevant icon per stage — a visual anchor on each 3x3 card, never a decoration standing in for real status (the color/badge/chip handle that). */
const STAGE_ICONS: Record<JourneyStageKey, LucideIcon> = {
  business_setup: Building2,
  market_intelligence: TrendingUp,
  visitor_analytics: Activity,
  icp: Target,
  lead_generation: Compass,
  marketing_engagement: Megaphone,
  outreach: Send,
  sales_conversion: Handshake,
  growth_optimization: LineChart,
};

function GuidedJourney({
  data,
  P,
  names,
  advisor,
  onDismiss,
  onView,
}: {
  data: JourneyResponse;
  P: string;
  names: Names;
  advisor: Source<GrowthAdvisorRecommendation[]>;
  onDismiss: (stageKey: JourneyStageKey) => void;
  onView: (stageKey: JourneyStageKey) => void;
}) {
  // Restore whichever stage this project was last looking at (e.g. Stage 5's
  // lead-generation workspace) rather than always defaulting back to the
  // server's currentStage — see lastViewedStage.ts: without this, leaving
  // Stage 5 for its own page (discovery, scoring, ...) and coming back
  // remounted this component and silently jumped the selection back to an
  // earlier incomplete stage, which looked like the journey had reset.
  const [selected, setSelectedState] = useState<JourneyStageKey>(() => {
    const stored = getLastViewedStage(P);
    return data.stages.some((s) => s.key === stored) ? (stored as JourneyStageKey) : data.currentStage;
  });
  const setSelected = (key: JourneyStageKey) => {
    setSelectedState(key);
    setLastViewedStage(P, key);
  };
  const viewed = useRef<Set<JourneyStageKey>>(new Set());

  // Keep the selection on a real stage if the journey reloads (e.g. after "Skip for now").
  useEffect(() => {
    if (!data.stages.some((s) => s.key === selected)) setSelected(data.currentStage);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, selected]);

  useEffect(() => {
    if (viewed.current.has(selected)) return;
    viewed.current.add(selected);
    onView(selected);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);

  const completedCount = data.stages.filter((s) => s.status === "completed").length;
  const currentIndex = Math.max(0, data.stages.findIndex((s) => s.key === data.currentStage));
  const firstVisit = completedCount === 0 && data.stages.every((s) => !s.lastViewedAt && !s.dismissed);
  const selectedStage = data.stages.find((s) => s.key === selected) ?? data.stages[currentIndex]!;

  return (
    <>
      <div className="grid gap-4 lg:grid-cols-3">
        <WelcomeCard
          className="lg:col-span-2"
          names={names}
          firstVisit={firstVisit}
          currentKey={data.currentStage}
          currentIndex={currentIndex}
          total={data.stages.length}
          completedCount={completedCount}
          pct={data.overallProgressPct}
          P={P}
        />
        <GrowthGuideCard advisor={advisor} currentKey={data.currentStage} P={P} />
      </div>

      <JourneyProgressSummary data={data} />

      <JourneyTimeline stages={data.stages} currentKey={data.currentStage} selected={selected} onSelect={setSelected} P={P} />

      <StageDetail
        stage={selectedStage}
        index={data.stages.indexOf(selectedStage)}
        state={stageState(selectedStage, data.currentStage)}
        P={P}
        onDismiss={() => onDismiss(selectedStage.key)}
        onSelect={setSelected}
      />
    </>
  );
}

function WelcomeCard({
  className,
  names,
  firstVisit,
  currentKey,
  currentIndex,
  total,
  completedCount,
  pct,
  P,
}: {
  className?: string;
  names: Names;
  firstVisit: boolean;
  currentKey: JourneyStageKey;
  currentIndex: number;
  total: number;
  completedCount: number;
  pct: number;
  P: string;
}) {
  const guide = STAGE_GUIDE[currentKey];
  const context = [names.workspace, names.project].filter(Boolean).join(" · ");
  return (
    <section className={cn("relative overflow-hidden rounded-card bg-sidebar p-5 text-sidebar-text shadow-card sm:p-6", className)}>
      <div aria-hidden="true" className="pointer-events-none absolute -top-24 -right-16 size-64 rounded-full bg-primary/20 blur-3xl" />
      <div className="relative flex flex-col gap-4">
        <div>
          {context ? <p className="text-caption font-medium tracking-wide text-sidebar-muted uppercase">{context}</p> : null}
          <h1 className="mt-1 font-heading text-page-title font-semibold text-sidebar-text">
            {firstVisit ? `Welcome to DevLauch, ${names.person}` : `Welcome back, ${names.person}`}
          </h1>
          <p className="mt-1 text-body-sm text-sidebar-muted">
            {firstVisit
              ? "Nine guided stages take you from understanding your business to growing revenue. Start with the first one below."
              : `You're on stage ${currentIndex + 1} of ${total}: ${STAGE_LABELS[currentKey]}.`}
          </p>
        </div>

        <div>
          <div className="flex items-baseline justify-between text-body-sm">
            <span className="font-medium text-sidebar-text">
              {completedCount} of {total} stages complete
            </span>
            <span className="text-sidebar-muted tabular-nums">{pct}%</span>
          </div>
          <div
            className="mt-1.5 h-2 overflow-hidden rounded-full bg-sidebar-hover"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct}
            aria-label="Growth Journey progress"
          >
            <div className="h-full rounded-full bg-primary transition-[width] duration-500" style={{ width: `${pct}%` }} />
          </div>
        </div>

        <div className="flex flex-col gap-3 rounded-control border border-sidebar-border bg-sidebar-hover/60 p-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <p className="flex items-center gap-1.5 text-caption font-semibold tracking-wide text-primary uppercase">
              <Target className="size-3.5" aria-hidden="true" /> Recommended next step
            </p>
            <p className="mt-1 text-body font-medium text-sidebar-text">{guide.description}</p>
            <p className="mt-0.5 text-body-sm text-sidebar-muted">Expected result: {guide.outcome}</p>
          </div>
          <Button asChild className="sm:shrink-0">
            <Link to={stageRoutePath(currentKey, P)} className="no-underline">
              {guide.cta}
              <ArrowRight aria-hidden="true" />
            </Link>
          </Button>
        </div>
      </div>
    </section>
  );
}

function GrowthGuideCard({
  advisor,
  currentKey,
  P,
}: {
  advisor: Source<GrowthAdvisorRecommendation[]>;
  currentKey: JourneyStageKey;
  P: string;
}) {
  const recs = (dataOf(advisor) ?? []).slice(0, 2);
  return (
    <section className="flex flex-col rounded-card border border-border bg-surface p-5 shadow-card">
      <div className="flex items-center gap-2">
        <span className="grid size-8 place-items-center rounded-control bg-primary-soft text-primary-text">
          <Lightbulb className="size-4" aria-hidden="true" />
        </span>
        <h2 className="font-heading text-title-sm font-semibold text-foreground">Growth Guide</h2>
      </div>

      <div className="mt-3 flex flex-1 flex-col gap-3">
        {advisor.status === "loading" && recs.length === 0 ? (
          <SkeletonText lines={3} />
        ) : recs.length > 0 ? (
          recs.map((r) => (
            <div key={r.id} className="rounded-control bg-surface-sunken px-3 py-2.5">
              <p className="text-body-sm font-medium text-foreground">{r.title}</p>
              <p className="mt-0.5 line-clamp-2 text-caption text-muted-foreground">{r.description}</p>
            </div>
          ))
        ) : (
          <div className="rounded-control bg-surface-sunken px-3 py-2.5">
            <p className="text-body-sm font-medium text-foreground">Focus on {STAGE_LABELS[currentKey]} next</p>
            <p className="mt-0.5 text-caption text-muted-foreground">{STAGE_WHY[currentKey]}</p>
          </div>
        )}
      </div>

      <div className="mt-3 flex items-center justify-between gap-2 border-t border-border pt-3">
        <p className="text-caption text-subtle-foreground">Rule-based suggestions only — nothing runs without you.</p>
        <SectionLink to={`${P}/growth-advisor`}>Open advisor</SectionLink>
      </div>
    </section>
  );
}

/**
 * Per-state visual treatment for a compact stage card. Kept as one lookup so
 * the card, its number/icon chip and its status label always agree — never
 * three independently-maintained color decisions for the same state.
 */
const STAGE_CARD_STYLE: Record<StageState, { card: string; chip: string; label: string }> = {
  completed: {
    card: "border-success/30 bg-success-bg/60 hover:bg-success-bg",
    chip: "bg-success text-white",
    label: "text-success-fg",
  },
  // Blue for "in progress" — same family as `current`'s "blue for current
  // focus" per the visual spec, distinguished by its own spinner icon
  // (STAGE_ICON below) rather than a different hue, since both really do
  // mean "this is real, active, unfinished work."
  in_progress: {
    card: "border-info/40 bg-info-bg/50 hover:bg-info-bg",
    chip: "bg-info text-white",
    label: "text-info-fg",
  },
  current: {
    card: "border-primary/40 bg-primary-soft/50 hover:bg-primary-soft",
    chip: "border-2 border-primary bg-surface text-primary-text",
    label: "text-primary-text",
  },
  skipped: {
    card: "border-dashed border-border-strong bg-surface-sunken hover:bg-surface-sunken/70",
    chip: "border border-border-strong bg-surface text-subtle-foreground",
    label: "text-subtle-foreground",
  },
  upcoming: {
    card: "border-border bg-surface hover:bg-surface-sunken",
    chip: "border border-border bg-surface text-muted-foreground",
    label: "text-muted-foreground",
  },
};

/**
 * Compact overall-progress section (spec section 4): real completed/
 * in-progress/not-started counts straight from the backend's own
 * `completedCount`/`inProgressCount`/`notStartedCount` (GET .../journey),
 * never recomputed/estimated client-side, plus the same real
 * `overallProgressPct` the backend computes from the 9 real stage states.
 */
function JourneyProgressSummary({ data }: { data: JourneyResponse }) {
  return (
    <section data-ui className="rounded-card border border-border bg-surface p-4 shadow-card sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p data-testid="stage-progress-summary" className="text-body-sm font-medium text-foreground">
          {data.completedCount} of {data.stages.length} stages completed
        </p>
        <div className="flex items-center gap-3 text-caption text-muted-foreground">
          <span className="flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-success" aria-hidden="true" />
            {data.completedCount} completed
          </span>
          <span className="flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-info" aria-hidden="true" />
            {data.inProgressCount} in progress
          </span>
          <span className="flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-border-strong" aria-hidden="true" />
            {data.notStartedCount} not started
          </span>
        </div>
      </div>
      <div className="mt-3">
        <ProgressBar value={data.overallProgressPct} label="Overall journey completion" valueLabel={`${data.overallProgressPct}%`} tone="brand" />
      </div>
    </section>
  );
}

/**
 * The nine-stage visual Growth Journey: a connected grid of stage cards —
 * desktop 3 columns (a literal 3x3), tablet 2 columns, mobile a single
 * vertical column — with a subtle connecting line between cards in the same
 * row to communicate the journey's sequence. "Current stage" (data.currentStage,
 * aria-current) and "selected/opened stage" (the detail panel below) are
 * deliberately different pieces of state — a card can be the current stage,
 * the selected one, both, or neither, and each gets its own visual treatment
 * so they're never confused with each other. Every status shown (Done/In
 * progress/Current stage/Skipped/Upcoming) comes straight from the real,
 * live-computed backend signal (`stage.status`) or this user's own real
 * dismiss action (`stage.dismissed`) — never a frontend guess.
 */
function JourneyTimeline({
  stages,
  currentKey,
  selected,
  onSelect,
  P,
}: {
  stages: JourneyStage[];
  currentKey: JourneyStageKey;
  selected: JourneyStageKey;
  onSelect: (key: JourneyStageKey) => void;
  P: string;
}) {
  return (
    <nav aria-label="Growth Journey stages" className="rounded-card border border-border bg-surface p-3 shadow-card sm:p-4">
      <h2 className="mb-3 px-0.5 text-body-sm font-semibold text-foreground">Journey stages</h2>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {stages.map((stage, i) => {
          const state = stageState(stage, currentKey);
          const isCurrent = stage.key === currentKey;
          const isSelected = stage.key === selected;
          const style = STAGE_CARD_STYLE[state];
          const Icon = STAGE_ICONS[stage.key];
          // Connects this card to the next one in the same row — desktop
          // (3-col) only, and only within a row (no connector after the
          // 3rd/6th/9th card, which wraps to the next row).
          const hasRowConnector = (i + 1) % 3 !== 0 && i < stages.length - 1;
          return (
            <div key={stage.key} className="relative">
              <button
                type="button"
                data-testid={`stage-card-${stage.key}`}
                data-selected={isSelected || undefined}
                onClick={() => onSelect(stage.key)}
                aria-current={isCurrent ? "step" : undefined}
                aria-pressed={isSelected}
                className={cn(
                  "focus-ring relative flex w-full flex-col items-start gap-2 rounded-control border p-3.5 text-left transition-colors",
                  style.card,
                  isSelected && "ring-2 ring-foreground/60 ring-offset-1 ring-offset-surface",
                )}
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span className={cn("grid size-7 shrink-0 place-items-center rounded-full text-[11px] font-semibold", style.chip)}>
                    {state === "completed" ? (
                      <Check className="size-3.5" strokeWidth={3} aria-hidden="true" />
                    ) : state === "in_progress" ? (
                      <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                    ) : state === "skipped" ? (
                      <CornerUpRight className="size-3.5" aria-hidden="true" />
                    ) : (
                      i + 1
                    )}
                  </span>
                  <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                </div>
                <span className="text-body-sm leading-tight font-semibold text-foreground">{STAGE_LABELS[stage.key]}</span>
                <span className="line-clamp-2 text-caption leading-tight text-muted-foreground">{STAGE_GUIDE[stage.key].description}</span>
                <span className={cn("text-[10px] font-semibold tracking-wide uppercase", style.label)}>{STATE_BADGE[state].label}</span>
              </button>
              <Link
                to={stageRoutePath(stage.key, P)}
                onClick={(e) => e.stopPropagation()}
                aria-label={`Open ${STAGE_LABELS[stage.key]}`}
                data-testid={`stage-card-open-${stage.key}`}
                className="focus-ring absolute top-3 right-3 z-10 grid size-6 place-items-center rounded-full bg-surface/80 text-muted-foreground no-underline hover:text-foreground"
              >
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </Link>
              {hasRowConnector ? (
                <span
                  aria-hidden="true"
                  className="absolute top-1/2 -right-[18px] z-0 hidden h-px w-[14px] -translate-y-1/2 bg-border-strong lg:block"
                />
              ) : null}
            </div>
          );
        })}
      </div>
    </nav>
  );
}

function StageDetail({
  stage,
  index,
  state,
  P,
  onDismiss,
  onSelect,
}: {
  stage: JourneyStage;
  index: number;
  state: StageState;
  P: string;
  onDismiss: () => void;
  onSelect: (key: JourneyStageKey) => void;
}) {
  const guide = STAGE_GUIDE[stage.key];
  const next = nextStageKey(stage.key);
  const badge = STATE_BADGE[state];
  const isCompleted = state === "completed";
  const isSkipped = state === "skipped";
  const ctaLabel = isCompleted
    ? `Review ${STAGE_LABELS[stage.key]}`
    : isSkipped
      ? `Revisit ${STAGE_LABELS[stage.key]}`
      : guide.cta;
  const leftHeading = isCompleted ? "What this included" : isSkipped ? "What this stage involves" : "What you'll do";

  return (
    <section aria-labelledby="stage-detail-title" data-testid="stage-detail" data-state={state} className="rounded-card border border-border bg-surface p-5 shadow-card sm:p-6">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-caption font-semibold tracking-wide text-subtle-foreground uppercase">Stage {index + 1}</p>
        <Badge tone={badge.tone}>{badge.label}</Badge>
        {state === "current" ? (
          <span className="flex items-center gap-1 text-caption font-medium text-primary-text">
            <Target className="size-3" aria-hidden="true" /> Work on this next
          </span>
        ) : null}
      </div>
      <h2 id="stage-detail-title" className="mt-1 font-heading text-title font-semibold text-foreground">
        {STAGE_LABELS[stage.key]}
      </h2>
      <p className="mt-1 text-body text-muted-foreground">{guide.description}</p>

      <div className="mt-5 grid gap-5 md:grid-cols-2">
        <div className="flex flex-col gap-4">
          <div>
            <h3 className="text-body-sm font-semibold text-foreground">{leftHeading}</h3>
            <ul className="mt-2 flex flex-col gap-1.5">
              {guide.tasks.map((task) => (
                <li key={task} className="flex items-start gap-2 text-body-sm text-foreground">
                  {isCompleted ? (
                    <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-success" aria-hidden="true" />
                  ) : (
                    <Circle className={cn("mt-1 size-3 shrink-0", isSkipped ? "text-subtle-foreground" : "text-primary-text")} aria-hidden="true" />
                  )}
                  <span className={isSkipped ? "text-muted-foreground" : undefined}>{task}</span>
                </li>
              ))}
            </ul>
          </div>
          <div>
            <h3 className="text-body-sm font-semibold text-foreground">Why it matters</h3>
            <p className="mt-1 text-body-sm text-muted-foreground">{STAGE_WHY[stage.key]}</p>
          </div>
        </div>

        <div className="flex flex-col gap-3">
          <div
            data-testid="stage-status-box"
            className={cn("rounded-control px-4 py-3", isCompleted ? "bg-success-bg" : isSkipped ? "bg-surface-sunken" : "bg-surface-sunken")}
          >
            <p className="flex items-center gap-1.5 text-caption font-semibold tracking-wide text-subtle-foreground uppercase">
              {isCompleted ? <CheckCircle2 className="size-3.5 text-success" aria-hidden="true" /> : null}
              {isCompleted ? "Completion evidence" : isSkipped ? "Skipped" : "Where you are"}
            </p>
            <p className={cn("mt-1 text-body-sm", isCompleted ? "text-success-fg" : "text-foreground")}>
              {isSkipped ? "You skipped this stage for now — nothing here was lost." : sentence(stage.evidence)}
            </p>
            {!isCompleted && !isSkipped ? (
              <p className="mt-2 text-caption text-muted-foreground">Marked done automatically when {guide.doneWhen}.</p>
            ) : null}
          </div>
          <div className="rounded-control border border-border px-4 py-3">
            <p className="text-caption font-semibold tracking-wide text-subtle-foreground uppercase">Expected result</p>
            <p className="mt-1 text-body-sm text-foreground">{guide.outcome}</p>
          </div>
        </div>
      </div>

      <div className="mt-5 flex flex-wrap items-center gap-2 border-t border-border pt-4">
        <Button asChild variant={isCompleted ? "secondary" : "primary"}>
          <Link to={stageRoutePath(stage.key, P)} className="no-underline">
            {ctaLabel}
          </Link>
        </Button>
        {state === "current" || state === "upcoming" ? (
          <Button variant="ghost" onClick={onDismiss}>
            Skip for now
          </Button>
        ) : null}
        {next ? (
          <Button variant="link" className="ml-auto" onClick={() => onSelect(next)}>
            Next: {STAGE_LABELS[next]}
            <ArrowRight aria-hidden="true" />
          </Button>
        ) : null}
      </div>
    </section>
  );
}

/* ================================================================== */
/* Condensed mode                                                     */

function CondensedJourney({
  data,
  advisor,
  P,
  names,
}: {
  data: JourneyResponse;
  advisor: GrowthAdvisorRecommendation[];
  P: string;
  names: Names;
}) {
  const nextActionRec = advisor.find((r) => r.rule_key === "incomplete_journey_stage") ?? null;

  return (
    <>
      <div>
        <h1 className="font-heading text-page-title font-semibold text-foreground">Welcome back, {names.person}</h1>
        {names.workspace || names.project ? (
          <p className="mt-0.5 text-body-sm text-muted-foreground">{[names.workspace, names.project].filter(Boolean).join(" · ")}</p>
        ) : null}
      </div>
      <section data-ui className="rounded-card border border-border bg-surface px-5 py-4 shadow-card">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="flex items-center gap-1.5 font-heading text-title-sm font-semibold text-foreground">
              <Sparkles className="size-4 text-primary-text" aria-hidden="true" /> Growth Journey
            </p>
            <p className="mt-0.5 text-body-sm text-muted-foreground">
              {nextActionRec ? nextActionRec.description : "You're all set — every Growth Journey stage is complete or dismissed."}
            </p>
          </div>
          <SectionLink to={`${P}/growth-advisor`}>{nextActionRec ? "View in Growth Advisor" : "Growth Advisor"}</SectionLink>
        </div>
        <div className="mt-3">
          <ProgressBar value={data.overallProgressPct} label="Journey progress" valueLabel={`${data.overallProgressPct}%`} tone="brand" />
        </div>
      </section>

      <section data-ui className="rounded-card border border-border bg-surface p-5 shadow-card sm:p-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3">
            <span className="grid size-10 shrink-0 place-items-center rounded-full bg-success-bg text-success-fg">
              <CheckCircle2 className="size-5" aria-hidden="true" />
            </span>
            <div>
              <h2 className="font-heading text-title-sm font-semibold text-foreground">Your Growth Journey setup is complete</h2>
              <p className="mt-0.5 text-body-sm text-muted-foreground">
                Every stage is done or dismissed. Live metrics, pipeline and recent activity now live on Growth Overview.
              </p>
            </div>
          </div>
          <Button asChild className="sm:shrink-0">
            <Link to={`${P}/growth-overview`} className="no-underline">
              Open Growth Overview
              <ArrowRight aria-hidden="true" />
            </Link>
          </Button>
        </div>
      </section>
    </>
  );
}
