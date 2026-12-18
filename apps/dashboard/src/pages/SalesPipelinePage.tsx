import { useCallback, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "../ui/Tabs";
import { PageHeader, moduleCrumbs } from "../components/page/PageHeader";
import { Layout } from "../components/Layout";
import { WorkspaceTabs } from "../components/page/WorkspaceTabs";
import { salesTabs } from "./sales/salesTabs";
import { ErrorBanner } from "../components/ErrorBanner";
import type { Deal } from "../api/types";
import { useSalesConversionData } from "./sales-conversion/useSalesConversionData";
import { OverviewTab } from "./sales-conversion/OverviewTab";
import { PipelineTab } from "./sales-conversion/PipelineTab";
import { MeetingsTab } from "./sales-conversion/MeetingsTab";
import { TasksTab } from "./sales-conversion/TasksTab";
import { RevenueTab } from "./sales-conversion/RevenueTab";
import { CreateDealDialog } from "./sales-conversion/CreateDealDialog";
import { MarkWonDialog, MarkLostDialog } from "./sales-conversion/DealOutcomeDialogs";
import { ScheduleMeetingDialog, LogActivityDialog } from "./sales-conversion/ActionDialogs";

// Growth Journey Stage 9 ("Sales Conversion"): the terminal workspace of
// the whole journey — lead -> deal -> meeting -> follow-up -> won/lost ->
// revenue, all connected. Replaces the previous passive Kanban-only page
// (same file/route/export name, so App.tsx and navConfig.ts need no
// changes) with a tabbed workspace built entirely from existing, real CRM
// endpoints — see each tab component's own header comment for exactly
// which endpoint backs it and which spec section it covers.
export function SalesPipelinePage() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const deepLinkLeadId = searchParams.get("leadId");

  const data = useSalesConversionData(tenantId, projectId);

  const [tab, setTab] = useState(searchParams.get("tab") ?? "overview");
  const [createDealOpen, setCreateDealOpen] = useState(Boolean(deepLinkLeadId));
  const [createDealLeadId, setCreateDealLeadId] = useState<string | null>(deepLinkLeadId);
  const [scheduleMeetingOpen, setScheduleMeetingOpen] = useState(false);
  const [logActivityOpen, setLogActivityOpen] = useState(false);
  const [wonDeal, setWonDeal] = useState<Deal | null>(null);
  const [lostDeal, setLostDeal] = useState<Deal | null>(null);
  const [meetingDealId, setMeetingDealId] = useState<string | null>(null);
  const [meetingLeadId, setMeetingLeadId] = useState<string | null>(null);

  const openDealDetail = useCallback(
    (deal: Deal) => navigate(`/tenants/${tenantId}/projects/${projectId}/deals/${deal.id}`),
    [navigate, tenantId, projectId],
  );

  return (
    <Layout
      crumbs={moduleCrumbs(tenantId, projectId, "pipeline")}
      projectName={data.project?.name}
      secondaryNav={<WorkspaceTabs items={salesTabs(tenantId, projectId)} activeId="pipeline" />}
    >
      <ErrorBanner message={data.loadError} />

      <PageHeader guideId="pipeline" tenantId={tenantId} projectId={projectId} />

      {data.loadError ? null : data.deals === null ? (
        <section className="panel">
          <p className="muted">Loading...</p>
        </section>
      ) : (
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList>
            <TabsTrigger value="overview">Overview</TabsTrigger>
            <TabsTrigger value="pipeline">Pipeline</TabsTrigger>
            <TabsTrigger value="meetings">Meetings</TabsTrigger>
            <TabsTrigger value="tasks">Tasks</TabsTrigger>
            <TabsTrigger value="revenue">Revenue &amp; Reporting</TabsTrigger>
          </TabsList>

          <TabsContent value="overview">
            <OverviewTab
              tenantId={tenantId}
              projectId={projectId}
              data={data}
              onCreateDeal={() => {
                setCreateDealLeadId(null);
                setCreateDealOpen(true);
              }}
              onCreateDealForLead={(leadId) => {
                setCreateDealLeadId(leadId);
                setCreateDealOpen(true);
              }}
              onScheduleMeeting={() => {
                setMeetingLeadId(null);
                setMeetingDealId(null);
                setScheduleMeetingOpen(true);
              }}
              onLogActivity={() => setLogActivityOpen(true)}
              onGoToTasks={() => setTab("tasks")}
              onOpenDeal={openDealDetail}
            />
          </TabsContent>

          <TabsContent value="pipeline">
            <PipelineTab
              tenantId={tenantId}
              projectId={projectId}
              data={data}
              onOpenDeal={openDealDetail}
              onMarkWon={setWonDeal}
              onMarkLost={setLostDeal}
              onCreateDealForLead={(leadId) => {
                setCreateDealLeadId(leadId);
                setCreateDealOpen(true);
              }}
            />
          </TabsContent>

          <TabsContent value="meetings">
            <MeetingsTab
              tenantId={tenantId}
              projectId={projectId}
              data={data}
              onScheduleMeeting={() => {
                setMeetingLeadId(null);
                setMeetingDealId(null);
                setScheduleMeetingOpen(true);
              }}
            />
          </TabsContent>

          <TabsContent value="tasks">
            <TasksTab tenantId={tenantId} projectId={projectId} data={data} onLogActivity={() => setLogActivityOpen(true)} />
          </TabsContent>

          <TabsContent value="revenue">
            <RevenueTab tenantId={tenantId} projectId={projectId} data={data} />
          </TabsContent>
        </Tabs>
      )}

      <CreateDealDialog
        tenantId={tenantId}
        projectId={projectId}
        open={createDealOpen}
        onOpenChange={(o) => {
          setCreateDealOpen(o);
          if (!o) setCreateDealLeadId(null);
        }}
        data={data}
        initialLeadId={createDealLeadId}
        onCreated={() => data.reload()}
      />
      <ScheduleMeetingDialog
        tenantId={tenantId}
        projectId={projectId}
        open={scheduleMeetingOpen}
        onOpenChange={setScheduleMeetingOpen}
        leads={data.leads ?? []}
        deals={data.deals ?? []}
        initialLeadId={meetingLeadId}
        initialDealId={meetingDealId}
        onCreated={() => data.reload()}
      />
      <LogActivityDialog
        tenantId={tenantId}
        projectId={projectId}
        open={logActivityOpen}
        onOpenChange={setLogActivityOpen}
        leads={data.leads ?? []}
        onCreated={() => data.reload()}
      />
      <MarkWonDialog
        tenantId={tenantId}
        projectId={projectId}
        deal={wonDeal}
        open={wonDeal !== null}
        onOpenChange={(o) => {
          if (!o) setWonDeal(null);
        }}
        onUpdated={() => {
          setWonDeal(null);
          data.reload();
        }}
      />
      <MarkLostDialog
        tenantId={tenantId}
        projectId={projectId}
        deal={lostDeal}
        open={lostDeal !== null}
        onOpenChange={(o) => {
          if (!o) setLostDeal(null);
        }}
        onUpdated={() => {
          setLostDeal(null);
          data.reload();
        }}
      />
    </Layout>
  );
}
