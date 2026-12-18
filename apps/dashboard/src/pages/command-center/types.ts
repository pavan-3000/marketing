// Response shapes of the existing GET endpoints the Command Center reads
// (see apps/api/src/lib/siteAnalytics.ts, growthRevenueAnalytics.ts,
// crmDashboard.ts, visitorRevenueAttribution.ts, routes/workflows.ts).

export interface SiteAnalytics {
  periodDays: number;
  uniqueVisitors: number;
  sessions: number;
  pageviews: number;
  bounceRate: number | null;
}

export interface GrowthAnalytics {
  periodDays: number;
  websiteTraffic: { totalLeads: number };
  leadQualification: { totalLeads: number; qualifiedCount: number };
  meetingsBooked?: { totalInPeriod: number };
}

export interface CrmDashboard {
  periodDays: number;
  pipelineByStage: { stage: string; dealCount: number; totalValue: number }[];
  dealsThisPeriod: { won: { count: number; totalValue: number }; lost: { count: number; totalValue: number } };
  upcomingMeetings: { id: string; leadId: string; type: string; scheduledAt: string }[];
  overdueFollowUpTasks: { id: string; leadId: string; taskType: string; title: string; dueAt: string }[];
}

export type NotAvailable = { value: "not_available"; reason: string };
export interface AttributionChannel {
  channelSource: string;
  channelMedium: string | null;
  channelCampaignOrLandingPage: string;
  visitorCount: number;
  leadCount: number;
  qualifiedLeadCount: number;
  customersWon: number;
  revenue: number;
  spend: number | null;
  cac: { value: number } | NotAvailable | Record<string, unknown>;
}
export interface VisitorAttribution {
  channels: AttributionChannel[];
  totals: { visitorCount: number; leadCount: number; revenue: number; recordedSpend: number };
  degraded: boolean;
  degradedNote?: string;
  unattributedLeadCount: number;
}

export interface WonCustomer {
  lead_id: string;
  name: string | null;
  company: string | null;
  won_deal_value: string | null;
  won_at: string;
}

export interface DealRow {
  id: string;
  stage: string;
  value_amount: string | null;
  stage_changed_at: string;
}

export interface WorkflowRunRow {
  id: string;
  status: "running" | "awaiting_approval" | "completed" | "failed";
  current_stage: string;
  created_at: string;
  updated_at: string;
}

export interface AgentExecutionRow {
  id: string;
  status: string;
  trigger: string;
  agent_instance_name: string;
  created_at: string;
  finished_at: string | null;
  output?: unknown;
}
