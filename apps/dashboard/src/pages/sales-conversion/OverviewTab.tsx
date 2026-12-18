import { Button } from "../../ui/Button";
import { EmptyState } from "../../ui/EmptyState";
import { Badge } from "../../components/Badge";
import { StatCard, StatGrid } from "../../components/StatCard";
import { IconTarget, IconUsers, IconZap, IconChart } from "../../components/Icons";
import { AlertTriangle, Building2, CalendarClock, PlusCircle } from "lucide-react";
import type { Deal, DealStage } from "../../api/types";
import { STAGE_LABELS, STAGE_ORDER, formatCurrency, formatDate, isDealStalled } from "./salesConversionShared";
import type { SalesConversionData } from "./useSalesConversionData";
import { BarList, Section } from "../command-center/widgets";
import { PipelineSetupCard } from "./PipelineSetupCard";
import { QualifiedLeadsSection } from "./QualifiedLeadsSection";

/**
 * Section 2 (redesigned dashboard) + Section 11 (empty states / guided
 * workflow). Every stat here is a real read already loaded by
 * useSalesConversionData — nothing is estimated. The PRIMARY action
 * changes based on the project's actual data, per section 11's explicit
 * requirement.
 *
 * Growth Journey Stage 8/9 fix (spec section 1): the zero-deals branch
 * below is a real first-time onboarding experience, not a single generic
 * EmptyState — an honest zero-state (explicit 0s, never a blank chart or a
 * fabricated number), the real persisted pipeline-setup action (section 2,
 * PipelineSetupCard), and the existing "convert a qualified Stage 5
 * prospect" entry point (QualifiedLeadsSection, already wired to POST
 * .../deals) plus a link out to the existing Companies/Contacts workspace
 * for "add a company/contact manually" (section 3) — every entry point
 * reuses an already-real API/page, nothing new invented.
 */
export function OverviewTab({
  tenantId,
  projectId,
  data,
  onCreateDeal,
  onCreateDealForLead,
  onScheduleMeeting,
  onLogActivity,
  onGoToTasks,
  onOpenDeal,
}: {
  tenantId: string | undefined;
  projectId: string | undefined;
  data: SalesConversionData;
  onCreateDeal: () => void;
  onCreateDealForLead: (leadId: string) => void;
  onScheduleMeeting: () => void;
  onLogActivity: () => void;
  onGoToTasks: () => void;
  onOpenDeal: (deal: Deal) => void;
}) {
  const deals = data.deals ?? [];
  const meetings = data.meetings ?? [];
  const tasks = data.tasks ?? [];
  const dashboard = data.crmDashboard;

  const openDeals = deals.filter((d) => d.stage !== "won" && d.stage !== "lost");
  const wonDeals = deals.filter((d) => d.stage === "won");
  const openPipelineValue = openDeals.reduce((sum, d) => sum + (d.value_amount ? Number(d.value_amount) : 0), 0);
  const actualRevenueWon = wonDeals.reduce((sum, d) => sum + (d.value_amount ? Number(d.value_amount) : 0), 0);
  const overdueTasks = tasks.filter((t) => t.status === "open" && t.due_at && new Date(t.due_at) < new Date());
  const stalledDeals = openDeals.filter((d) => isDealStalled(d));

  const stageCounts = new Map<DealStage, { count: number; value: number }>();
  for (const d of deals) {
    const prev = stageCounts.get(d.stage) ?? { count: 0, value: 0 };
    stageCounts.set(d.stage, { count: prev.count + 1, value: prev.value + (d.value_amount ? Number(d.value_amount) : 0) });
  }
  const pipelineRows = STAGE_ORDER.filter((s) => (stageCounts.get(s)?.count ?? 0) > 0).map((s) => {
    const row = stageCounts.get(s)!;
    return { key: s, label: STAGE_LABELS[s], value: row.count, display: `${row.count} deal${row.count === 1 ? "" : "s"}`, sub: formatCurrency(row.value) };
  });

  if (data.deals !== null && deals.length === 0) {
    // Honest zero-state (spec section 1): real counts, explicitly 0 — never
    // a blank chart and never an estimated/fabricated revenue number.
    const conversationCount = meetings.length + tasks.length;
    return (
      <div className="flex flex-col gap-4">
        <div>
          <h2 className="font-heading text-title font-semibold text-foreground">
            Turn your first prospect into your first customer.
          </h2>
          <p className="mt-1 max-w-2xl text-body-sm text-muted-foreground">
            Set up your sales pipeline, bring in your first prospects and track opportunities from first contact to
            closed revenue.
          </p>
        </div>

        <StatGrid>
          <StatCard
            icon={<IconTarget />}
            label="Open deals"
            value={0}
            hint="Normal for a brand-new business — nothing here is estimated."
          />
          <StatCard
            icon={<IconUsers />}
            label="Conversations"
            value={conversationCount}
            hint="Meetings booked and CRM tasks created so far."
          />
          <StatCard icon={<IconZap />} label="Revenue" value={formatCurrency(0)} hint="No deals have closed yet." />
        </StatGrid>

        <PipelineSetupCard
          tenantId={tenantId}
          projectId={projectId}
          pipelineSetup={data.pipelineSetup}
          onActivated={() => data.reload()}
        />

        <QualifiedLeadsSection tenantId={tenantId} projectId={projectId} data={data} onCreateDealForLead={onCreateDealForLead} />

        <EmptyState
          title="Bring in your first prospect"
          description={
            <ol className="m-0 flex list-decimal flex-col gap-1 pl-4 text-left">
              <li>Select a qualified lead above, or add a company/contact manually</li>
              <li>Create a deal</li>
              <li>Schedule a meeting or log an interaction</li>
              <li>Follow up and move the deal forward</li>
              <li>Mark it won or lost</li>
            </ol>
          }
          icon={<IconTarget width={22} height={22} />}
          action={
            <>
              <Button onClick={onCreateDeal}>
                <PlusCircle className="size-4" aria-hidden="true" /> Create your first deal
              </Button>
              {tenantId && projectId ? (
                <Button variant="secondary" asChild>
                  <a href={`/tenants/${tenantId}/projects/${projectId}/companies`}>
                    <Building2 className="size-4" aria-hidden="true" /> Add a company or contact
                  </a>
                </Button>
              ) : null}
            </>
          }
        />
      </div>
    );
  }

  // Section 11: the primary action changes with real data — overdue tasks
  // and stalled deals surface first since they need attention now, before
  // the generic "create a deal" / "schedule a meeting" defaults.
  let primaryAction = <Button onClick={onCreateDeal}>Create deal</Button>;
  if (overdueTasks.length > 0) {
    primaryAction = (
      <Button onClick={onGoToTasks} variant="danger">
        Review {overdueTasks.length} overdue task{overdueTasks.length === 1 ? "" : "s"}
      </Button>
    );
  } else if (openDeals.length > 0 && meetings.length === 0) {
    primaryAction = <Button onClick={onScheduleMeeting}>Schedule a meeting</Button>;
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2">{primaryAction}</div>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={onCreateDeal}>
            Create deal
          </Button>
          <Button variant="secondary" onClick={onScheduleMeeting}>
            Schedule meeting
          </Button>
          <Button variant="secondary" onClick={onLogActivity}>
            Add sales activity
          </Button>
          <Button variant="secondary" onClick={onGoToTasks}>
            View tasks
          </Button>
        </div>
      </div>

      <StatGrid>
        <StatCard icon={<IconTarget />} label="Open deals" value={openDeals.length} />
        <StatCard icon={<IconChart />} label="Open pipeline value" value={formatCurrency(openPipelineValue)} />
        <StatCard icon={<IconZap />} label="Won deals" value={wonDeals.length} />
        <StatCard icon={<IconZap />} label="Actual revenue won" value={formatCurrency(actualRevenueWon)} />
        <StatCard icon={<IconUsers />} label="Meetings booked" value={meetings.length} />
        <StatCard
          icon={<AlertTriangle width={16} height={16} />}
          label="Overdue follow-ups"
          value={overdueTasks.length}
        />
        <StatCard
          icon={<CalendarClock width={16} height={16} />}
          label="Deals at risk"
          value={stalledDeals.length}
          hint={`Stalled ${7}+ days in the same stage`}
        />
        {dashboard ? (
          <StatCard
            icon={<IconUsers />}
            label="Lead-to-customer conversion"
            value={
              dashboard.leadToCustomerConversion.rate === null
                ? "—"
                : `${Math.round(dashboard.leadToCustomerConversion.rate * 1000) / 10}%`
            }
            hint={`${dashboard.leadToCustomerConversion.totalCustomers} of ${dashboard.leadToCustomerConversion.totalLeads} leads`}
          />
        ) : null}
      </StatGrid>

      <Section title="Deal pipeline distribution" description="Open and closed deals by stage.">
        {pipelineRows.length > 0 ? (
          <BarList rows={pipelineRows} />
        ) : (
          <EmptyState title="No deals yet" description="Deals will appear here once you add them to the pipeline." icon={<IconTarget width={20} height={20} />} />
        )}
      </Section>

      {stalledDeals.length > 0 ? (
        <Section title="Deals at risk" description="Each deal below has sat in its current stage for 7+ days with no stage change.">
          <ul className="flex flex-col gap-2">
            {stalledDeals.map((d) => (
              <li key={d.id} className="flex flex-wrap items-center gap-2 rounded-control bg-surface-muted px-3 py-2.5 text-body-sm">
                <Button variant="link" size="sm" onClick={() => onOpenDeal(d)}>
                  {d.name ?? "Untitled deal"}
                </Button>
                <Badge tone="warn">{STAGE_LABELS[d.stage]}</Badge>
                <span className="text-muted-foreground">since {formatDate(d.stage_changed_at)}</span>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}

      {overdueTasks.length > 0 ? (
        <Section title="Overdue follow-ups" description="Tasks past their due date.">
          <ul className="flex flex-col gap-2">
            {overdueTasks.map((t) => (
              <li key={t.id} className="flex items-center justify-between gap-3 rounded-control bg-surface-muted px-3 py-2.5 text-body-sm">
                <span className="text-foreground">{t.title}</span>
                <span className="text-muted-foreground">due {formatDate(t.due_at)}</span>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
    </div>
  );
}
