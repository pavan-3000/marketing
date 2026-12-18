import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { Navigate, Route, Routes, useLocation, useNavigate, useParams } from "react-router-dom";
import { useAuth } from "./auth/AuthContext";
import { api, ApiError } from "./api/client";
import type { Tenant } from "./api/types";
import { Button } from "./ui/Button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui/Card";
import { LoginPage, SignupPage } from "./pages/LoginPage";
import { HomePage } from "./pages/HomePage";
import { getLastActiveTenantId, setLastActiveTenantId } from "./lib/lastActiveTenant";
import { TenantPage } from "./pages/TenantPage";
import { ProjectPage } from "./pages/ProjectPage";
import { GrowthJourneyPage } from "./pages/GrowthJourneyPage";
import { GrowthOverviewPage } from "./pages/GrowthOverviewPage";
import { WorkspaceOverviewPage } from "./pages/WorkspaceOverviewPage";
import { ExecutionPage } from "./pages/ExecutionPage";
import { CampaignsPage } from "./pages/CampaignsPage";
import { CampaignDetailPage } from "./pages/CampaignDetailPage";
import { AnalyticsPage } from "./pages/AnalyticsPage";
import { ReportsPage } from "./pages/ReportsPage";
import { UsagePage } from "./pages/UsagePage";
import { PlanUsagePage } from "./pages/PlanUsagePage";
import { BillingPage } from "./pages/BillingPage";
import { AuditLogPage } from "./pages/AuditLogPage";
import { TeamMembersPage } from "./pages/TeamMembersPage";
import { MyProfilePage } from "./pages/MyProfilePage";
import { AboutDevLaunchPage } from "./pages/AboutDevLaunchPage";
import { WhatsNewPage } from "./pages/WhatsNewPage";
import { BrandingPage } from "./pages/BrandingPage";
import { IntegrationsPage } from "./pages/IntegrationsPage";
import { DiscoveryPage } from "./pages/DiscoveryPage";
import { IcpWorkspacePage } from "./pages/IcpWorkspacePage";
import { QualifiedLeadsPage } from "./pages/QualifiedLeadsPage";
import { PriorityQueuePage } from "./pages/PriorityQueuePage";
import { WidgetSettingsPage } from "./pages/WidgetSettingsPage";
import { SendingSetupPage } from "./pages/SendingSetupPage";
import { OnboardingWizardPage } from "./pages/OnboardingWizardPage";
import { MarketIntelligencePage } from "./pages/MarketIntelligencePage";
import { ContentStrategyPage } from "./pages/ContentStrategyPage";
import { SeoAuditPage } from "./pages/SeoAuditPage";
import { LeadIntelligencePage } from "./pages/LeadIntelligencePage";
import { LeadIntelligenceDetailPage } from "./pages/LeadIntelligenceDetailPage";
import { ConversionOptimizationPage } from "./pages/ConversionOptimizationPage";
import { MarketingIntelligencePage } from "./pages/MarketingIntelligencePage";
import { GrowthAssistantPage } from "./pages/GrowthAssistantPage";
import { WorkflowPage } from "./pages/WorkflowPage";
import { LandingPageBuilderPage } from "./pages/LandingPageBuilderPage";
import { ChatbotConfigPage } from "./pages/ChatbotConfigPage";
import { SalesPipelinePage } from "./pages/SalesPipelinePage";
import { DealDetailPage } from "./pages/DealDetailPage";
import { CompaniesPage } from "./pages/CompaniesPage";
import { ChatwootIntegrationPage } from "./pages/ChatwootIntegrationPage";
import { GrowthAnalyticsPage } from "./pages/GrowthAnalyticsPage";
import { GrowthOptimizationOverviewPage } from "./pages/GrowthOptimizationOverviewPage";
import { SiteAnalyticsPage } from "./pages/SiteAnalyticsPage";
import { CrmDashboardPage } from "./pages/CrmDashboardPage";
import { ListmonkIntegrationPage } from "./pages/ListmonkIntegrationPage";
import { LeadDetailPage } from "./pages/LeadDetailPage";
import { PostizIntegrationPage } from "./pages/PostizIntegrationPage";
import { ProspectingCampaignsPage } from "./pages/ProspectingCampaignsPage";
import { GrowthAdvisorPage } from "./pages/GrowthAdvisorPage";
import { AcquisitionWorkspacePage } from "./pages/AcquisitionWorkspacePage";
import { RevenueIntelligencePage } from "./pages/RevenueIntelligencePage";
import { VisitorRevenueAttributionPage } from "./pages/VisitorRevenueAttributionPage";
import { AiAgentCenterPage } from "./pages/AiAgentCenterPage";
import { WorkflowAutomationPage } from "./pages/WorkflowAutomationPage";
import { AdvancedAnalyticsPage } from "./pages/AdvancedAnalyticsPage";
import { GrowthExperimentsPage } from "./pages/GrowthExperimentsPage";
import { FeedbackSurveysPage } from "./pages/FeedbackSurveysPage";
import { CompetitorMonitoringPage } from "./pages/CompetitorMonitoringPage";
import { SocialContentCalendarPage } from "./pages/SocialContentCalendarPage";
import { FollowUpSequencesPage } from "./pages/FollowUpSequencesPage";
import { SequenceDetailPage } from "./pages/SequenceDetailPage";
import { EmailOutreachPage } from "./pages/EmailOutreachPage";

// Design-system reference page; loaded on demand so it never weighs on real pages.
const ComponentsShowcasePage = lazy(() => import("./pages/dev/ComponentsShowcasePage"));
// Sidebar Playwright-test harness (see e2e/sidebar.spec.ts); same pattern as
// ComponentsShowcasePage above — dev-only, not linked from app chrome.
const SidebarHarnessPage = lazy(() => import("./pages/dev/SidebarHarnessPage"));

function RequireAuth({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) return <div className="page-loading">Loading...</div>;
  if (!user) return <Navigate to="/login" replace />;
  return <>{children}</>;
}

// "/" is the public home page for signed-out visitors, and a smart
// redirect for signed-in ones: straight into their organization's
// dashboard (never a list page — each account owns at most one
// organization, see docs/DECISIONS.md), or — for a brand-new signup with
// zero memberships — straight into project setup (see
// AutoProvisionWorkspace below). A new signup is never shown an
// intermediate "name your workspace" screen first: the workspace is
// provisioned silently with a sensible default name (renameable any time
// from Settings/Branding & Profile), so the FIRST thing a new user sees
// after signing up is the actual project setup wizard, not an empty
// dashboard or a form asking them to name something they haven't seen yet.
function RootRoute() {
  const { user, loading, memberships } = useAuth();
  if (loading) return <div className="page-loading">Loading...</div>;
  if (!user) return <HomePage />;
  if (memberships.length === 0) return <AutoProvisionWorkspace />;

  const lastActiveId = getLastActiveTenantId();
  const target =
    memberships.find((m) => m.tenantId === lastActiveId) ??
    memberships.find((m) => m.role === "owner") ??
    memberships[0];
  return <Navigate to={`/tenants/${target.tenantId}`} replace />;
}

interface CreateTenantResponse {
  tenant: Tenant;
  project: { id: string };
}

/** A sensible, non-empty default workspace name — fully renameable later
 * from Settings/Branding & Profile; never shown to the user as a form
 * field to fill in before they've seen anything else in the product. */
function defaultWorkspaceName(user: { fullName: string | null; email: string }): string {
  const base = user.fullName?.trim() || user.email.split("@")[0]?.trim() || "My";
  return `${base}'s Workspace`;
}

/**
 * Rendered only for a brand-new, authenticated user with zero memberships
 * (each account may only ever create/own one organization, see
 * docs/DECISIONS.md and routes/tenants.ts's POST / handler). Silently
 * provisions that one workspace (+ its default project, both already
 * created server-side by the same POST /tenants call as before) using a
 * sensible default name — never asks the user to type a workspace name
 * before they've seen anything else in the product — then lands them
 * straight in project setup (the onboarding wizard), not the empty
 * dashboard. The workspace name is just a starting point: fully
 * renameable any time from Settings/Branding & Profile, same as it always
 * was.
 */
function AutoProvisionWorkspace() {
  const { user, refreshMembershipsList } = useAuth();
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  const startedRef = useRef(false);

  useEffect(() => {
    if (!user || startedRef.current) return;
    startedRef.current = true;
    (async () => {
      try {
        const res = await api.post<CreateTenantResponse>("/tenants", { name: defaultWorkspaceName(user) });
        setLastActiveTenantId(res.tenant.id);
        await refreshMembershipsList();
        navigate(`/tenants/${res.tenant.id}/projects/${res.project.id}/onboarding`, { replace: true });
      } catch (err) {
        startedRef.current = false;
        setError(err instanceof ApiError ? err.message : "Could not set up your workspace. Please try again.");
      }
    })();
  }, [user, refreshMembershipsList, navigate]);

  if (error) {
    return (
      <div className="page-loading" style={{ display: "flex", justifyContent: "center" }}>
        <Card className="w-full max-w-md text-left" data-ui>
          <CardHeader>
            <CardTitle>Setting up your workspace</CardTitle>
            <CardDescription>{error}</CardDescription>
          </CardHeader>
          <CardContent>
            <Button onClick={() => setError(null)} className="w-full">
              Try again
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  return <div className="page-loading">Setting up your workspace...</div>;
}

// Growth Analyzer and Competitor Intelligence were merged into one unified
// Market Intelligence workspace (see MarketIntelligencePage.tsx). These two
// routes are kept so old deep links/bookmarks keep working — they redirect
// into the relevant tab of the unified page instead of 404ing or rendering
// a removed page.
function GrowthAnalyzerRedirect() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();
  const location = useLocation();
  return (
    <Navigate
      to={`/tenants/${tenantId}/projects/${projectId}/market-intelligence?tab=website-analysis${location.search ? `&${location.search.slice(1)}` : ""}`}
      replace
    />
  );
}

function CompetitorIntelligenceRedirect() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();
  const location = useLocation();
  return (
    <Navigate
      to={`/tenants/${tenantId}/projects/${projectId}/market-intelligence?tab=competitors${location.search ? `&${location.search.slice(1)}` : ""}`}
      replace
    />
  );
}

// The standalone Growth Intelligence Report page was folded into
// MarketIntelligencePage.tsx as its own tab (see docs/DECISIONS.md) — this
// route is kept, redirect-only, so old deep links/bookmarks keep working
// instead of 404ing.
function GrowthIntelligenceReportRedirect() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();
  const location = useLocation();
  return (
    <Navigate
      to={`/tenants/${tenantId}/projects/${projectId}/market-intelligence?tab=growth-intelligence-report${location.search ? `&${location.search.slice(1)}` : ""}`}
      replace
    />
  );
}

// Lead Generation Workflow was retired (Growth Workspace Consolidation,
// phase 1, see docs/WORKSPACE_CONSOLIDATION.md): its own code comments
// already documented it as reusing Discovery's exact APIs and data, not a
// distinct feature. Its "Discover prospects" step and deep-link prefill
// (?industry=&geography=&openForm=1) already live on Discovery — this route
// is kept, redirect-only, so old deep links/bookmarks keep working.
function LeadGenerationWorkflowRedirect() {
  const { tenantId, projectId } = useParams<{ tenantId: string; projectId: string }>();
  const location = useLocation();
  return (
    <Navigate
      to={`/tenants/${tenantId}/projects/${projectId}/discovery${location.search}`}
      replace
    />
  );
}

export function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/signup" element={<SignupPage />} />
      <Route path="/" element={<RootRoute />} />
      <Route
        path="/dev/components"
        element={
          <Suspense fallback={<div className="page-loading">Loading...</div>}>
            <ComponentsShowcasePage />
          </Suspense>
        }
      />
      <Route
        path="/dev/sidebar-harness"
        element={
          <Suspense fallback={<div className="page-loading">Loading...</div>}>
            <SidebarHarnessPage />
          </Suspense>
        }
      />
      <Route
        path="/tenants/:tenantId"
        element={
          <RequireAuth>
            <TenantPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId"
        element={
          <RequireAuth>
            <ProjectPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/growth-journey"
        element={
          <RequireAuth>
            <GrowthJourneyPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/growth-overview"
        element={
          <RequireAuth>
            <GrowthOverviewPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/growth-intelligence-report"
        element={
          <RequireAuth>
            <GrowthIntelligenceReportRedirect />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/acquisition"
        element={
          <RequireAuth>
            <WorkspaceOverviewPage area="acquisition" />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/marketing"
        element={
          <RequireAuth>
            <WorkspaceOverviewPage area="marketing" />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/engagement"
        element={
          <RequireAuth>
            <WorkspaceOverviewPage area="engagement" />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/sales-crm"
        element={
          <RequireAuth>
            <WorkspaceOverviewPage area="sales" />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/usage"
        element={
          <RequireAuth>
            <UsagePage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/billing"
        element={
          <RequireAuth>
            <BillingPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/plan-usage"
        element={
          <RequireAuth>
            <PlanUsagePage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/audit-log"
        element={
          <RequireAuth>
            <AuditLogPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/team"
        element={
          <RequireAuth>
            <TeamMembersPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/my-profile"
        element={
          <RequireAuth>
            <MyProfilePage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/about"
        element={
          <RequireAuth>
            <AboutDevLaunchPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/whats-new"
        element={
          <RequireAuth>
            <WhatsNewPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/branding"
        element={
          <RequireAuth>
            <BrandingPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/campaigns"
        element={
          <RequireAuth>
            <CampaignsPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/campaigns/:campaignId"
        element={
          <RequireAuth>
            <CampaignDetailPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/analytics"
        element={
          <RequireAuth>
            <AnalyticsPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/reports"
        element={
          <RequireAuth>
            <ReportsPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/integrations"
        element={
          <RequireAuth>
            <IntegrationsPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/discovery"
        element={
          <RequireAuth>
            <DiscoveryPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/icp-workspace"
        element={
          <RequireAuth>
            <IcpWorkspacePage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/qualified-leads"
        element={
          <RequireAuth>
            <QualifiedLeadsPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/prospecting-campaigns"
        element={
          <RequireAuth>
            <ProspectingCampaignsPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/priority-queue"
        element={
          <RequireAuth>
            <PriorityQueuePage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/lead-generation"
        element={
          <RequireAuth>
            <LeadGenerationWorkflowRedirect />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/widget-settings"
        element={
          <RequireAuth>
            <WidgetSettingsPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/sending-setup"
        element={
          <RequireAuth>
            <SendingSetupPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/follow-ups"
        element={
          <RequireAuth>
            <FollowUpSequencesPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/follow-ups/:sequenceId"
        element={
          <RequireAuth>
            <SequenceDetailPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/email-outreach"
        element={
          <RequireAuth>
            <EmailOutreachPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/onboarding"
        element={
          <RequireAuth>
            <OnboardingWizardPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/competitor-intelligence"
        element={
          <RequireAuth>
            <CompetitorIntelligenceRedirect />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/market-intelligence"
        element={
          <RequireAuth>
            <MarketIntelligencePage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/content-strategy"
        element={
          <RequireAuth>
            <ContentStrategyPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/seo"
        element={
          <RequireAuth>
            <SeoAuditPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/lead-intelligence"
        element={
          <RequireAuth>
            <LeadIntelligencePage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/lead-intelligence/:leadId"
        element={
          <RequireAuth>
            <LeadIntelligenceDetailPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/conversion-optimization"
        element={
          <RequireAuth>
            <ConversionOptimizationPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/marketing-intelligence"
        element={
          <RequireAuth>
            <MarketingIntelligencePage />
          </RequireAuth>
        }
      />
      {/* AI Growth Assistant: the unified workspace merging Ask DevLauch +
          AI Agent Center (see GrowthAssistantPage.tsx). The old
          /marketing-intelligence and /agents routes above/below are kept
          working unchanged for compatibility (deep links, bookmarks). */}
      <Route
        path="/tenants/:tenantId/projects/:projectId/growth-assistant"
        element={
          <RequireAuth>
            <GrowthAssistantPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/workflows"
        element={
          <RequireAuth>
            <WorkflowPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/growth-analyzer"
        element={
          <RequireAuth>
            <GrowthAnalyzerRedirect />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/landing-pages"
        element={
          <RequireAuth>
            <LandingPageBuilderPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/chatbot"
        element={
          <RequireAuth>
            <ChatbotConfigPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/sales-pipeline"
        element={
          <RequireAuth>
            <SalesPipelinePage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/deals/:dealId"
        element={
          <RequireAuth>
            <DealDetailPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/companies"
        element={
          <RequireAuth>
            <CompaniesPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/leads/:leadId"
        element={
          <RequireAuth>
            <LeadDetailPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/integrations/chatwoot"
        element={
          <RequireAuth>
            <ChatwootIntegrationPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/growth-analytics"
        element={
          <RequireAuth>
            <GrowthAnalyticsPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/growth-optimization"
        element={
          <RequireAuth>
            <GrowthOptimizationOverviewPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/site-analytics"
        element={
          <RequireAuth>
            <SiteAnalyticsPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/crm-dashboard"
        element={
          <RequireAuth>
            <CrmDashboardPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/integrations/listmonk"
        element={
          <RequireAuth>
            <ListmonkIntegrationPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/integrations/postiz"
        element={
          <RequireAuth>
            <PostizIntegrationPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/growth-advisor"
        element={
          <RequireAuth>
            <GrowthAdvisorPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/internal-growth"
        element={
          <RequireAuth>
            <AcquisitionWorkspacePage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/revenue-intelligence"
        element={
          <RequireAuth>
            <RevenueIntelligencePage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/visitor-attribution"
        element={
          <RequireAuth>
            <VisitorRevenueAttributionPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/agents"
        element={
          <RequireAuth>
            <AiAgentCenterPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/workflow-automation"
        element={
          <RequireAuth>
            <WorkflowAutomationPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/advanced-analytics"
        element={
          <RequireAuth>
            <AdvancedAnalyticsPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/growth-experiments"
        element={
          <RequireAuth>
            <GrowthExperimentsPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/feedback-surveys"
        element={
          <RequireAuth>
            <FeedbackSurveysPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/competitor-monitoring"
        element={
          <RequireAuth>
            <CompetitorMonitoringPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/projects/:projectId/social-content-calendar"
        element={
          <RequireAuth>
            <SocialContentCalendarPage />
          </RequireAuth>
        }
      />
      <Route
        path="/tenants/:tenantId/executions/:executionId"
        element={
          <RequireAuth>
            <ExecutionPage />
          </RequireAuth>
        }
      />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
