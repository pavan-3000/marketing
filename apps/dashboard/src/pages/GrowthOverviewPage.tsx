// Growth Overview: the permanent, always-available landing page for a
// project's live metrics — the former "Growth Command Center" (originally
// TenantPage's inline content, briefly absorbed into Growth Journey's
// "condensed mode"). Growth Journey is now setup-only and always
// revisitable (see GrowthJourneyPage.tsx); this page is where you land once
// there's nothing left to set up, and you can always get back to it from
// the nav. Its own content is just a small "Growth Journey status" strip
// (reusing the same GET .../journey data Growth Journey uses) plus the
// Command Center widgets, mounted verbatim.
import { ArrowRight, Sparkles } from "lucide-react";
import { Link, useParams } from "react-router-dom";
import { Layout } from "../components/Layout";
import { api } from "../api/client";
import type { JourneyResponse } from "../api/types";
import { ProgressBar } from "../ui/ProgressBar";
import { SkeletonText } from "../ui/Skeleton";
import { CommandCenterPanel } from "./command-center/CommandCenterPanel";
import { dataOf, useSource } from "./command-center/useSource";
import { InlineError, SectionLink } from "./command-center/widgets";
import { journeyMode, STAGE_LABELS } from "./growth-journey/journeyLogic";

export function GrowthOverviewPage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();
  const ready = Boolean(tenantId && projectId);
  const T = tenantId ? `/tenants/${tenantId}` : "";
  const P = ready ? `${T}/projects/${projectId}` : "";

  const [journey, reloadJourney] = useSource(ready ? () => api.get<JourneyResponse>(`${P}/journey`) : null, [P]);

  return (
    <Layout crumbs={[{ label: "Workspace", to: T }, { label: "Growth Overview" }]}>
      <div data-ui className="flex flex-col gap-4 font-sans">
        <div>
          <h1 className="font-heading text-page-title font-semibold text-foreground">Growth Overview</h1>
          <p className="mt-0.5 text-body-sm text-muted-foreground">
            Your project's live metrics — pipeline, funnel, Growth Advisor and recent activity.
          </p>
        </div>

        <JourneyStatusStrip journey={journey} onRetry={reloadJourney} P={P} />

        {tenantId && projectId ? <CommandCenterPanel tenantId={tenantId} projectId={projectId} /> : null}
      </div>
    </Layout>
  );
}

function JourneyStatusStrip({
  journey,
  onRetry,
  P,
}: {
  journey: ReturnType<typeof useSource<JourneyResponse>>[0];
  onRetry: () => void;
  P: string;
}) {
  const data = dataOf(journey);

  return (
    <section data-ui className="rounded-card border border-border bg-surface px-5 py-4 shadow-card">
      {journey.status === "loading" && !data ? (
        <SkeletonText lines={2} />
      ) : journey.status === "error" ? (
        <InlineError message={journey.message} onRetry={onRetry} />
      ) : data ? (
        journeyMode(data.stages) === "condensed" ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="flex items-center gap-1.5 text-body-sm font-medium text-foreground">
              <Sparkles className="size-4 text-primary-text" aria-hidden="true" /> Setup complete — every Growth Journey
              stage is complete or dismissed.
            </p>
            <SectionLink to={`${P}/growth-journey`}>Revisit Growth Journey</SectionLink>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="flex items-center gap-1.5 font-heading text-title-sm font-semibold text-foreground">
                  <Sparkles className="size-4 text-primary-text" aria-hidden="true" /> Growth Journey
                </p>
                <p className="mt-0.5 text-body-sm text-muted-foreground">
                  Next up: {STAGE_LABELS[data.currentStage]}
                </p>
              </div>
              <Link
                to={`${P}/growth-journey`}
                className="focus-ring inline-flex items-center gap-1 rounded-[4px] text-body-sm font-medium whitespace-nowrap text-primary-text no-underline hover:underline"
              >
                Continue Journey
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </Link>
            </div>
            <ProgressBar value={data.overallProgressPct} label="Journey progress" valueLabel={`${data.overallProgressPct}%`} tone="brand" />
          </div>
        )
      ) : null}
    </section>
  );
}
