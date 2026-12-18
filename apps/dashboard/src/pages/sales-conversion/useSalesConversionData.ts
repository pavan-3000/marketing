import { useCallback, useEffect, useMemo, useState } from "react";
import { api, ApiError } from "../../api/client";
import type { Campaign, Company, Contact, CrmTask, Deal, Lead, Meeting, PipelineSetup, Project } from "../../api/types";

export interface WorkspaceMember {
  user_id: string;
  role: string;
  status: string;
  email: string;
  full_name: string | null;
}

// CRM Dashboard's own real aggregate (apps/api/src/lib/crmDashboard.ts) —
// same shape CrmDashboardPage.tsx already declares locally for this exact
// endpoint. Redeclared here rather than imported from that page (pages
// don't export their local types) — both copies must describe the same
// real GET .../crm-dashboard response, so if that response shape ever
// changes, both call sites need the same fix regardless of which file
// "owns" the type.
export interface CrmDashboardFollowUpTaskItem {
  id: string;
  leadId: string;
  leadName: string | null;
  taskType: string;
  title: string;
  dueAt: string;
}
export interface CrmDashboardMeetingItem {
  id: string;
  leadId: string;
  leadName: string | null;
  type: string;
  scheduledAt: string;
}
export interface CrmDashboard {
  periodDays: number;
  pipelineByStage: { stage: string; dealCount: number; totalValue: number }[];
  dealsThisPeriod: {
    won: { count: number; totalValue: number };
    lost: { count: number; totalValue: number };
  };
  upcomingMeetings: CrmDashboardMeetingItem[];
  overdueFollowUpTasks: CrmDashboardFollowUpTaskItem[];
  leadToCustomerConversion: { totalLeads: number; totalCustomers: number; rate: number | null };
  salesConversion: { winRate: number | null; wonDeals: number; lostDeals: number };
}

/**
 * Centralizes every real GET this workspace's tabs need, loaded once and
 * shared — so switching tabs (Overview / Pipeline / Meetings / Tasks /
 * Revenue) never re-fetches the same project's deals/meetings/tasks
 * redundantly. Every list below is a direct read from an existing,
 * already-mounted endpoint (apps/api/src/routes/deals.ts, meetings.ts,
 * crmTasks.ts, companies.ts, contacts.ts, campaigns.ts, leads.ts,
 * crmDashboard.ts) — nothing new is computed client-side beyond plain
 * id -> record lookup maps.
 */
export function useSalesConversionData(tenantId: string | undefined, projectId: string | undefined) {
  const [project, setProject] = useState<Project | null>(null);
  const [deals, setDeals] = useState<Deal[] | null>(null);
  const [meetings, setMeetings] = useState<Meeting[] | null>(null);
  const [tasks, setTasks] = useState<CrmTask[] | null>(null);
  const [companies, setCompanies] = useState<Company[] | null>(null);
  const [contacts, setContacts] = useState<Contact[] | null>(null);
  const [leads, setLeads] = useState<Lead[] | null>(null);
  const [campaigns, setCampaigns] = useState<Campaign[] | null>(null);
  const [members, setMembers] = useState<WorkspaceMember[] | null>(null);
  const [crmDashboard, setCrmDashboard] = useState<CrmDashboard | null>(null);
  const [pipelineSetup, setPipelineSetup] = useState<PipelineSetup | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    if (!tenantId || !projectId) return;
    setLoading(true);
    try {
      const base = `/tenants/${tenantId}/projects/${projectId}`;
      const [
        projectRes,
        dealsRes,
        meetingsRes,
        tasksRes,
        companiesRes,
        contactsRes,
        leadsRes,
        campaignsRes,
        dashboardRes,
        membersRes,
        pipelineSetupRes,
      ] = await Promise.all([
        api.get<{ project: Project }>(base),
        api.get<{ deals: Deal[] }>(`${base}/deals`),
        api.get<{ meetings: Meeting[] }>(`${base}/meetings`),
        api.get<{ tasks: CrmTask[] }>(`${base}/crm-tasks`),
        api.get<{ companies: Company[] }>(`${base}/companies`),
        api.get<{ contacts: Contact[] }>(`${base}/contacts`),
        api.get<{ leads: Lead[] }>(`${base}/leads`),
        api.get<{ campaigns: Campaign[] }>(`${base}/campaigns`),
        api.get<{ crmDashboard: CrmDashboard }>(`${base}/crm-dashboard`),
        api.get<{ memberships: WorkspaceMember[] }>(`/tenants/${tenantId}/memberships`),
        api.get<PipelineSetup>(`${base}/deals/pipeline-setup`),
      ]);
      setProject(projectRes.project);
      setDeals(dealsRes.deals);
      setMeetings(meetingsRes.meetings);
      setTasks(tasksRes.tasks);
      setCompanies(companiesRes.companies);
      setContacts(contactsRes.contacts);
      setLeads(leadsRes.leads);
      setCampaigns(campaignsRes.campaigns);
      setCrmDashboard(dashboardRes.crmDashboard);
      setMembers(membersRes.memberships.filter((m) => m.status === "active"));
      setPipelineSetup(pipelineSetupRes);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Could not load the Sales Conversion workspace.");
    } finally {
      setLoading(false);
    }
  }, [tenantId, projectId]);

  useEffect(() => {
    load();
  }, [load]);

  const companyById = useMemo(() => new Map((companies ?? []).map((c) => [c.id, c])), [companies]);
  const contactById = useMemo(() => new Map((contacts ?? []).map((c) => [c.id, c])), [contacts]);
  const leadById = useMemo(() => new Map((leads ?? []).map((l) => [l.id, l])), [leads]);
  const campaignById = useMemo(() => new Map((campaigns ?? []).map((c) => [c.id, c])), [campaigns]);
  const memberById = useMemo(() => new Map((members ?? []).map((m) => [m.user_id, m])), [members]);

  return {
    project,
    deals,
    meetings,
    tasks,
    companies,
    contacts,
    leads,
    campaigns,
    members,
    crmDashboard,
    pipelineSetup,
    companyById,
    contactById,
    leadById,
    campaignById,
    memberById,
    loadError,
    loading,
    reload: load,
  };
}

export type SalesConversionData = ReturnType<typeof useSalesConversionData>;
