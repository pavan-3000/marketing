// Shapes mirror exactly what apps/api returns — never widened/guessed
// beyond what a route handler actually sends, so the UI never fabricates
// fields that aren't really there.

export interface User {
  id: string;
  email: string;
  fullName: string | null;
  status: string;
}

export interface Membership {
  tenantId: string;
  tenantSlug: string;
  tenantName: string;
  role: string;
  status: string;
}

export interface Tenant {
  id: string;
  slug: string;
  name: string;
  industry: string | null;
  // Client onboarding + white-label branding (packages/db/migrations/
  // 210_add_branding_to_tenants.sql). `subdomain` is a plain requested
  // reference string only — no DNS/TLS/custom-domain is ever provisioned
  // for it anywhere in this codebase; see BrandingPage.tsx.
  goals?: string | null;
  logo_url?: string | null;
  primary_color?: string | null;
  subdomain?: string | null;
  status: string;
  role?: string;
}

export interface OnboardingChecklistItem {
  key: string;
  label: string;
  done: boolean;
}

export interface OnboardingCompleteness {
  checklist: OnboardingChecklistItem[];
  completedCount: number;
  totalCount: number;
}

export interface Project {
  id: string;
  tenant_id: string;
  name: string;
  slug: string;
  description: string | null;
  status: string;
  public_api_key?: string;
  allowed_origins?: string[];
  public_widget_enabled?: boolean;
  created_at: string;
  updated_at?: string;
}

export interface AgentTemplate {
  id: string;
  key: string;
  name: string;
  description: string;
  category: string;
  version: number;
  default_config: Record<string, unknown>;
  is_active: boolean;
  created_at: string;
}

export interface AgentInstance {
  id: string;
  name: string;
  status: string;
  config: Record<string, unknown>;
  schedule: string | null;
  last_run_at: string | null;
  created_at: string;
  agent_key: string;
  agent_version: number;
}

export type ExecutionStatus = "queued" | "running" | "succeeded" | "failed" | "needs_approval";

export interface AgentRunResult {
  executionId: string;
  status: ExecutionStatus;
  result?: unknown;
  error?: { code: string; message: string };
}

export interface ExecutionDetail {
  executionId: string;
  status: ExecutionStatus;
  result?: unknown;
  error?: { code: string; message: string };
  agentInstanceId: string;
  trigger: string;
  input: unknown;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
}

// GET /tenants/:tenantId/projects/:projectId/agent-executions — list shape
// (distinct from ExecutionDetail, which is the single-execution GET).
export interface AgentExecutionSummary {
  id: string;
  status: ExecutionStatus;
  trigger: string;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  agent_instance_id: string;
  agent_instance_name: string;
}

export type LeadSource = "internal" | "public_widget" | "agent" | "import" | "discovery" | "website_tracker";

export interface Lead {
  id: string;
  name: string | null;
  email: string | null;
  company: string | null;
  /** Real link to a first-class companies record (leads.company_id,
   * packages/db/migrations/303_add_company_id_to_leads.sql) — null until a
   * tenant has explicitly linked/promoted this lead to one. Distinct from
   * `company` above (free text typed at capture time). */
  company_id: string | null;
  message: string | null;
  source: LeadSource;
  status: string;
  created_at: string;
}

export type CampaignChannel = "email" | "social" | "content" | "event" | "other";
/** Approval states are set only by human action (campaigns.ts); execution states (queued/running/published/sent/failed/paused/completed) are set only by campaignExecutionStatus.ts, derived from real postiz_social_posts/sequence_enrollments activity — never by mere approval (migration 762). */
export type CampaignStatus =
  | "draft"
  | "pending_approval"
  | "approved"
  | "rejected"
  | "archived"
  | "queued"
  | "running"
  | "published"
  | "sent"
  | "failed"
  | "paused"
  | "completed";
export type CampaignGenerationSource = "manual" | "ai";
/** The 7 real, code-defined audience segments (apps/api/src/lib/audienceSegments.ts's SEGMENT_KEYS) a campaign can optionally target directly. */
export type AudienceSegmentKey =
  | "new_visitors"
  | "engaged_visitors"
  | "new_leads"
  | "high_intent_leads"
  | "returning_prospects"
  | "existing_customers"
  | "inactive_customers";
export type CampaignType =
  | "email_marketing"
  | "social_media"
  | "seo_content"
  | "lead_generation"
  | "competitor_alternative"
  | "product_launch"
  | "customer_reactivation"
  | "event"
  | "partnership"
  | "retargeting"
  | "other";

/** The full AI-generated plan for an `ai`-origin campaign — null for a manually-created one. Every field here must trace to real gathered intelligence or be an explicitly-labeled assumption; never presented as fact beyond what the generator was actually given. */
export interface CampaignStrategy {
  campaignName: string;
  campaignType: CampaignType;
  primaryObjective: string;
  targetIcp: string | null;
  targetAudience: string;
  customerProblem: string;
  proposedSolution: string;
  valueProposition: string;
  competitiveDifferentiation: string | null;
  competitorEvidence: string[];
  recommendedChannels: string[];
  messagingAngle: string;
  contentIdeas: string[];
  cta: string;
  landingPageRecommendation: string | null;
  leadMagnetRecommendation: string | null;
  recommendedTimeline: string | null;
  suggestedBudget: string | null;
  successMetrics: string[];
  risksAndAssumptions: string[];
  whyRecommended: string;
  dataSourcesUsed: string[];
  confidence: "low" | "medium" | "high";
}

export interface Campaign {
  id: string;
  tenant_id: string;
  project_id: string;
  name: string;
  channel: CampaignChannel;
  objective: string | null;
  audience_description: string | null;
  status: CampaignStatus;
  scheduled_at: string | null;
  end_at: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  generation_source: CampaignGenerationSource;
  campaign_type: CampaignType | null;
  target_icp_profile_id: string | null;
  target_audience_segment: AudienceSegmentKey | null;
  external_landing_url: string | null;
  budget: string | number | null;
  spend: string | number | null;
  strategy: CampaignStrategy | null;
  generation_meta: { providerName: string | null; generatedAt: string; regenerated?: boolean } | null;
}

/** Rate metric honesty convention shared across this codebase's analytics modules — never a fabricated 0%/NaN. */
export type RateMetric = { value: number; numerator: number; denominator: number } | { value: "not_available"; reason: string };

/** GET .../campaigns/performance's `summary` — real, project-wide KPIs (see apps/api/src/lib/campaignPerformance.ts for exact definitions). */
export interface CampaignPerformanceSummary {
  totalCampaigns: number;
  activeCampaigns: number;
  totalVisitors: number;
  leadsGenerated: number;
  qualifiedLeads: number;
  conversionRate: RateMetric;
  revenueAttributed: number;
  definitions: {
    activeCampaigns: string;
    campaignLinkedLead: string;
    conversionRate: string;
    revenueAttributed: string;
  };
}

export interface CampaignPerformanceTimeseriesPoint {
  date: string;
  visitors: number;
  leads: number;
  conversions: number;
}

export interface CampaignPerformanceByCampaignRow {
  campaignId: string;
  visitors: number;
  leads: number;
  conversionRate: RateMetric;
}

export interface CampaignPerformanceResponse {
  summary: CampaignPerformanceSummary;
  timeseries: CampaignPerformanceTimeseriesPoint[];
  byCampaign: CampaignPerformanceByCampaignRow[];
}

export interface ChannelStatusEntry {
  channel: "email" | "whatsapp" | "social";
  configured: boolean;
  status: string;
  detail: string | null;
}

export interface CampaignIntelligenceReadiness {
  businessProfileAvailable: boolean;
  websiteAnalysisAvailable: boolean;
  icpAvailable: boolean;
  competitorInfoAvailable: boolean;
  prospectDataAvailable: boolean;
  historicalCampaignDataAvailable: boolean;
}

export interface CampaignIntelligence {
  readiness: CampaignIntelligenceReadiness;
  profile: { companyName: string | null; industry: string | null; websiteUrl: string | null; valueProposition: string | null; targetMarkets: string[] } | null;
  websiteAnalysis: { domain: string | null; productsServices: string[]; valuePropositions: string[]; targetAudienceSignals: string[]; analyzedAt: string } | null;
  icpProfiles: Array<{ id: string; name: string; segment: string | null; description: string | null; painPoints: string[]; channels: string[]; isPrimary: boolean }>;
  competitors: {
    trackedCount: number;
    analyzedCount: number;
    items: Array<{ id: string; name: string; domain: string; analyzed: boolean; topKeywords: string[]; recentChangeCount: number; pricingSignals: string[] }>;
  };
  keywordOpportunities: { hasOwnSiteData: boolean; hasCompetitorData: boolean; topTerms: string[] };
  prospects: { totalLeads: number; scoredLeads: number; avgLeadScore: number | null; highScoringLeadCount: number; discoveredOrganizationCount: number };
  historicalCampaigns: {
    totalCampaigns: number;
    byStatus: Record<string, number>;
    recent: Array<{ id: string; name: string; status: string; memberCount: number; replyCount: number; bouncedCount: number }>;
    totalRevenueWon: number | null;
    totalDealsWon: number;
  };
}

export type CampaignGenerationStatus = "ok" | "not_configured" | "budget_exceeded" | "error";

export interface CampaignGenerationResponse {
  status: CampaignGenerationStatus;
  message: string | null;
  providerName: string | null;
  /** The real model id the provider reported, from actual response metadata — null when generation never reached a successful provider response. */
  modelUsed?: string | null;
  /** The quantity (1-3) that was requested. */
  requestedQuantity?: number;
  /** The real count generated — may be less than requestedQuantity; never claim the full count if fewer were actually returned. */
  actualQuantity?: number;
  /** Real token usage the provider reported, or null when usage details are unavailable (never fabricated). */
  usage?: { inputTokens: number; outputTokens: number } | null;
  campaigns: Campaign[];
}

export interface Notification {
  id: string;
  type: string;
  title: string;
  body: string;
  link_url: string | null;
  read_at: string | null;
  created_at: string;
}

// GET /tenants/:tenantId/memberships — the tenant's real member roster
// (apps/api/src/routes/memberships.ts). `role` matches the server's ROLES
// list (apps/api/src/middleware/rbac.ts) — mirrored client-side in
// TeamMembersPage.tsx, same convention as salesConversionShared.ts mirroring
// the backend's DEAL_STAGES.
export interface TeamMember {
  id: string;
  user_id: string;
  role: string;
  status: "active" | "invited" | "revoked";
  created_at: string;
  email: string;
  full_name: string | null;
}

// GET /tenants/:tenantId/audit-events
export interface AuditEvent {
  id: string;
  actor_type: "user" | "agent" | "system";
  actor_user_id: string | null;
  actor_agent_instance_id: string | null;
  action: string;
  entity_type: string;
  entity_id: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface CampaignMember {
  id: string;
  status: string;
  created_at: string;
  lead_id: string;
  name: string | null;
  email: string | null;
  company: string | null;
  source: LeadSource;
}

export interface StatusCount {
  status: string;
  count: number;
}

export interface LeadsPerDay {
  day: string;
  count: number;
}

// GET /tenants/:tenantId/projects/:projectId/analytics/overview — every
// field here is a real SQL aggregate, never an estimated/fabricated value.
export interface AnalyticsOverview {
  leads: {
    total: number;
    byStatus: StatusCount[];
    perDay: LeadsPerDay[];
  };
  campaigns: {
    byStatus: StatusCount[];
  };
  agentExecutions: {
    byStatus: StatusCount[];
  };
}

export type UsageEventType = "agent_run" | "api_request" | "lead_captured" | "ai_tokens";

export interface UsageSummaryEntry {
  count: number;
  quantity: number;
}

export interface UsagePerDay {
  day: string;
  eventType: UsageEventType;
  quantity: number;
}

// GET /tenants/:tenantId/usage/overview — every field is a real SQL
// aggregate over usage_events (packages/db migrations 230/231), never
// estimated. ai_tokens is honestly empty today: no agent executor in this
// codebase reports a real token count yet (see apps/api/src/routes/usage.ts's
// doc comment) — it is never backfilled with a guessed number.
export interface UsageOverview {
  summary: Record<UsageEventType, UsageSummaryEntry>;
  perDay: UsagePerDay[];
}

// The full registry (apps/api/src/routes/integrations.ts PROVIDERS, 16
// entries) — kept in sync with that file's own provider key list, never
// hardcoded shorter than it. 'google' is Google Search/Custom Search
// (category "discovery"); 'google_ads' is a separate provider id/category
// ("ads") — the two are never merged into one "Google" entry, since the
// backend tracks and connects them independently.
export type IntegrationProvider =
  | "twenty"
  | "mautic"
  | "postiz"
  | "listmonk"
  | "posthog"
  | "formbricks"
  | "chatwoot"
  | "hunter"
  | "clearbit"
  | "google_ads"
  | "meta_ads"
  | "whatsapp_business"
  | "apollo"
  | "google"
  | "people_data_labs"
  | "abstract_api";
export type IntegrationStatus = "not_connected" | "pending_setup" | "connected" | "error";

// GET /tenants/:tenantId/projects/:projectId/integrations — a registry
// entry. `real: true` means this provider's connect/health-check goes
// through a real per-tenant encrypted-credential path (see
// apps/api/src/routes/integrations.ts's REAL_PROVIDERS); it does NOT by
// itself mean a real health-check client module exists yet for every one
// of those providers (confirmed by inspection: clearbit/google_ads/
// meta_ads/whatsapp_business are `real: true` — their connect genuinely
// encrypts and stores a tenant's credential — but have no
// apps/api/src/lib/<provider>Client.ts yet, so POST .../health-check
// always honestly answers "integration_not_yet_implemented" for them,
// same as a registry-only provider. Never assume healthy from `real`
// alone — only `status === "connected"` (set by a real passing
// health-check) means that).
export interface IntegrationEntry {
  provider: IntegrationProvider;
  label: string;
  category: string;
  status: IntegrationStatus;
  scopes: string[];
  config: Record<string, unknown>;
  hasSecret: boolean;
  real: boolean;
  updatedAt: string | null;
}

// Lead discovery: see apps/api/src/routes/discovery.ts. 'public_directory'
// (OpenStreetMap via the free Overpass API), 'licensed_api' (Apollo/Google/
// Tavily/Exa/SerpApi/Serper — see config.provider) and 'self_hosted_search'
// (a self-hosted SearXNG instance, migration 738 — kept distinct from
// 'licensed_api' since it is operator-controlled free infrastructure, not a
// paid/licensed third-party API) are approved to actually run today;
// 'website_crawl'/'csv_upload' exist in the DB's CHECK constraint for a
// future phase but the API rejects creating a source with them.
export type DiscoveryConnectorType =
  | "public_directory"
  | "website_crawl"
  | "csv_upload"
  | "licensed_api"
  | "self_hosted_search";

/** discovery_sources.health_status — see
 * packages/db/migrations/722_add_discovery_source_health.sql. Updated by
 * lib/discoveryRun.ts's recordDiscoverySourceHealth() after every real
 * waterfall attempt; 'unknown' until this source has ever actually run. */
export type DiscoverySourceHealthStatus = "unknown" | "healthy" | "degraded";

export interface DiscoverySource {
  id: string;
  name: string;
  enabled: boolean;
  config: { industry?: string; geography?: string; limit?: number } & Record<string, unknown>;
  /** Customer-facing abstraction of connector_type/config.provider (e.g.
   * "Public web research", "Business directories") — never a fabricated
   * label, always derived server-side from the real connector. Present for
   * every caller. */
  category: string;
  /** Sprint 1.5 RBAC response shaping (routes/discovery.ts): a non-admin
   * caller's GET /discovery-sources response genuinely omits
   * connector_type/config.provider/health_status/consecutive_failures/
   * last_health_checked_at — not merely hidden client-side — and gets this
   * simple signal instead. Admin callers (owner/admin) get BOTH this field
   * and the full diagnostics fields below. */
  availability?: "available" | "unavailable";
  // Admin-only diagnostics (present only for owner/admin — see
  // shapeDiscoverySourceForCaller in routes/discovery.ts). Never assume
  // these exist in ordinary customer-facing UI.
  tenant_id?: string;
  project_id?: string;
  connector_type?: DiscoveryConnectorType;
  rate_limit_per_minute?: number;
  terms_note?: string | null;
  health_status?: DiscoverySourceHealthStatus;
  consecutive_failures?: number;
  last_health_checked_at?: string | null;
  created_at?: string;
  updated_at?: string;
}

export type ContactChannel = "role_based" | "named_person" | "contact_form" | "phone";
export type VerificationStatus = "verified" | "unverified" | "role_based" | "risky" | "invalid";
// How a discovered_organizations/discovered_contacts row's data was
// obtained — see packages/db/migrations/268_add_prospect_discovery_fields.sql.
export type SourceConfidence = "verified" | "inferred" | "unconfirmed";

/** B2B (company-affiliated) vs B2C (individual consumer, no organization) —
 * see packages/db/migrations/725_add_prospect_type_b2b_b2c.sql. Foundation
 * only: a 'b2c' DiscoveredContact has organization_id = null. */
export type ProspectType = "b2b" | "b2c";

export interface DiscoveredContact {
  id: string;
  organization_id: string | null;
  project_id: string;
  name: string | null;
  role_title: string | null;
  email: string | null;
  phone: string | null;
  contact_channel: ContactChannel;
  verification_status: VerificationStatus;
  source_confidence: SourceConfidence;
  prospect_type: ProspectType;
  created_at: string;
}

export type DiscoveredOrganizationStatus = "new" | "researched" | "duplicate" | "archived" | "rejected" | "needs_review";

/** Tri-state official-website classification — see Phase 1 of the
 * Discovery Quality workstream, packages/db/migrations/723_add_website_classification_to_discovered_organizations.sql.
 * 'unavailable' means no domain is on record at all (e.g. only ever
 * surfaced via a directory/social/article URL with no independently
 * corroborated official site) — never conflated with 'unverified' (a
 * domain exists but hasn't been confirmed to represent this organization
 * yet). */
export type WebsiteStatus = "verified" | "unverified" | "unavailable";
export type SourceUrlClassification =
  | "official_website"
  | "directory_listing"
  | "social_profile"
  | "article_listicle"
  | "search_result"
  | "document_file"
  | "unknown";

export interface DiscoveredOrganization {
  id: string;
  tenant_id: string;
  project_id: string;
  discovery_source_id: string | null;
  name: string;
  domain: string | null;
  source_url: string;
  discovered_at: string;
  status: DiscoveredOrganizationStatus;
  source_confidence: SourceConfidence;
  prospect_type: ProspectType;
  website_status: WebsiteStatus;
  website_source_classification: SourceUrlClassification | null;
  /** Why a candidate was set to status 'rejected' or 'needs_review' — null
   * for every other status. Never a fabricated reason: set only by the
   * same deterministic URL classifier that decided the status. */
  rejection_reason: string | null;
  /** The real lead_scores.total_score for the lead this organization was
   * promoted to, or null when not yet promoted/scored — never a
   * fabricated number. See GET .../discovered-organizations in
   * apps/api/src/routes/discovery.ts. */
  lead_score: number | null;
  /** The promoted lead's id, or null — present whenever lead_score is, so a card can link straight to the Lead Detail page. */
  lead_id: string | null;
  /** The same lead_scores row's why_summary/next_research_note/criteria_evidence/computed_at — all null together exactly when lead_score is null. See apps/dashboard/src/components/leadScore/ScoreExplanation.tsx. */
  lead_score_why_summary: string | null;
  lead_score_next_research_note: string | null;
  lead_score_criteria_evidence: Record<string, import("../lib/leadScore").CriterionScore> | null;
  lead_score_computed_at: string | null;
  contacts: DiscoveredContact[];
}

export interface DiscoveryRunResult {
  organizationsFound: number;
  organizationsCreated: number;
  organizationsDuplicate: number;
  contactsCreated: number;
  contactsDuplicate: number;
  organizations: DiscoveredOrganization[];
}

export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired";

export interface Approval {
  id: string;
  status: ApprovalStatus;
  requested_by: string | null;
  reviewed_by: string | null;
  reason: string | null;
  decision_notes: string | null;
  requested_at: string;
  reviewed_at: string | null;
}

export type PlanName = "free" | "starter" | "growth" | "enterprise";

export interface PlanLimits {
  maxProjects: number | null;
  maxAgentRunsPerDay: number | null;
  maxTeamMembers: number | null;
  maxDiscoverySources: number | null;
}

export type QuotaResource = "projects" | "agentRunsPerDay" | "teamMembers" | "discoverySources";

export interface QuotaUsageEntry {
  current: number;
  limit: number | null;
}

export interface PlanUsageResponse {
  plan: PlanName;
  limits: PlanLimits;
  usage: Record<QuotaResource, QuotaUsageEntry>;
}

// Milestone 4 (P3): real SaaS billing (see apps/api/src/routes/billing.ts).
// No real Razorpay/Stripe keys exist in this environment — these types
// describe the real (possibly not_configured) responses that route
// returns; BillingPage.tsx never fabricates a value for any of these.
export type BillingProviderName = "razorpay" | "stripe" | "not_configured";

export type BillingSubscriptionStatus = "trialing" | "active" | "past_due" | "canceled" | "incomplete";

export interface BillingSubscription {
  provider: "razorpay" | "stripe";
  provider_subscription_id: string;
  plan_id: PlanName;
  status: BillingSubscriptionStatus;
  current_period_end: string | null;
  created_at: string;
  updated_at: string;
}

export interface BillingOverageEvent {
  id: string;
  resource: QuotaResource;
  plan: PlanName;
  limitAtTime: number;
  usageAtTime: number;
  recordedAt: string;
}

export interface BillingStatusResponse {
  activeProvider: BillingProviderName;
  providerConfigured: boolean;
  subscription: BillingSubscription | null;
  unbilledOverageEvents: BillingOverageEvent[];
}

export interface BillingInvoice {
  id: string;
  provider: "razorpay" | "stripe";
  provider_invoice_id: string;
  amount: number;
  currency: string;
  status: "paid" | "open" | "failed" | "void";
  issued_at: string;
  paid_at: string | null;
}

export type ReportStatus = "queued" | "running" | "succeeded" | "failed";

export interface GeneratedReport {
  id: string;
  schedule_id: string | null;
  status: ReportStatus;
  period_start: string;
  period_end: string;
  file_bytes: number | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface GenerateReportResult {
  reportId: string;
  status: ReportStatus;
}

// GET/POST/PATCH .../report-schedules. recipients is stored only — this
// environment has no real SMTP/email-provider configured, so nothing is
// ever actually emailed; a due+enabled schedule just produces a real,
// downloadable generated_reports row (see apps/worker/src/reports/scheduleLoop.ts).
export type ReportFrequency = "weekly" | "monthly";

export interface ReportSchedule {
  id: string;
  tenant_id: string;
  project_id: string;
  frequency: ReportFrequency;
  recipients: string[];
  enabled: boolean;
  last_generated_at: string | null;
  created_at: string;
  updated_at: string;
}

// Growth Journey Stage 9 ("Sales Conversion" workspace): the real sales
// pipeline (packages/db/migrations/278_create_deals.sql,
// 700_expand_deal_pipeline_stages.sql,
// 714_add_sales_conversion_workspace_fields_to_deals.sql). Mirrors
// apps/api/src/routes/deals.ts's DEAL_COLUMNS exactly — every field here is
// a real column, never a derived/estimated one.
export type DealStage =
  | "new_lead"
  | "contacted"
  | "interested"
  | "qualified"
  | "meeting_scheduled"
  | "proposal_sent"
  | "negotiation"
  | "won"
  | "lost";

export interface Deal {
  id: string;
  tenant_id: string;
  project_id: string;
  lead_id: string;
  stage: DealStage;
  name: string | null;
  currency: string;
  description: string | null;
  product_service: string | null;
  company_id: string | null;
  contact_id: string | null;
  source_campaign_id: string | null;
  value_amount: string | null;
  expected_close_date: string | null;
  owner_user_id: string | null;
  created_by: string | null;
  lost_reason: string | null;
  won_reason: string | null;
  stage_changed_at: string;
  created_at: string;
  updated_at: string;
}

// GET/POST .../deals/pipeline-setup(/activate) (packages/db/migrations/
// 730_create_sales_pipeline_setup.sql) — the real, persisted "this project
// reviewed/activated its sales pipeline" fact, separate from any deal
// existing. `activated: false` + `activeStageKeys` still returning the
// honest default set is the brand-new-workspace state.
export interface PipelineSetup {
  activated: boolean;
  activatedAt: string | null;
  activatedBy: string | null;
  activeStageKeys: DealStage[];
  defaultStageKeys: DealStage[];
}

// GET .../deals/:dealId/health (apps/api/src/routes/dealHealth.ts ->
// apps/api/src/lib/dealHealth.ts) — a deterministic 0-100 score plus the
// real, human-readable reasons behind it. Never fabricated.
export interface DealHealth {
  dealId: string;
  score: number;
  why: string[];
}

export type MeetingType = "call" | "demo";
export type MeetingStatus = "scheduled" | "completed" | "no_show" | "rescheduled" | "cancelled";
export type BookingProvider = "manual" | "calendly";

export interface Meeting {
  id: string;
  tenant_id: string;
  project_id: string;
  lead_id: string;
  deal_id: string | null;
  type: MeetingType;
  scheduled_at: string;
  status: MeetingStatus;
  outcome_notes: string | null;
  next_step: string | null;
  booking_provider: BookingProvider;
  external_event_id: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export type CrmTaskType = "call" | "linkedin_message" | "follow_up" | "review_reply" | "other";
export type CrmTaskStatus = "open" | "completed" | "skipped";

export interface CrmTask {
  id: string;
  tenant_id: string;
  project_id: string;
  lead_id: string | null;
  task_type: CrmTaskType;
  title: string;
  instructions: string | null;
  status: CrmTaskStatus;
  due_at: string | null;
  assigned_user_id: string | null;
  sequence_enrollment_id: string | null;
  created_at: string;
  updated_at: string;
}

// GET .../priority-queue — qualified/scored leads, the real source list for
// "convert a qualified lead into a deal" (apps/api/src/routes/
// priorityQueue.ts). totalScore/whySummary are null for a lead that hasn't
// been scored yet — never a fabricated number.
export interface PriorityQueueLead {
  id: string;
  name: string | null;
  email: string | null;
  company: string | null;
  status: string;
  source: LeadSource;
  createdAt: string;
  sourceConfidence: SourceConfidence | null;
  score: {
    totalScore: number;
    whySummary: string | null;
    nextResearchNote: string | null;
    computedAt: string | null;
  } | null;
}

export interface PriorityQueueResponse {
  leads: PriorityQueueLead[];
  page: number;
  pageSize: number;
  total: number;
}

// CRM module: first-class companies/contacts (packages/db/migrations
// 302_create_companies.sql / 307_create_contacts.sql), distinct from
// leads.company (free text) and leads themselves.
export interface Company {
  id: string;
  tenant_id: string;
  project_id: string;
  name: string;
  domain: string | null;
  industry: string | null;
  size_range: string | null;
  notes: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface Contact {
  id: string;
  tenant_id: string;
  project_id: string;
  company_id: string | null;
  lead_id: string | null;
  name: string;
  email: string | null;
  phone: string | null;
  title: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

// POST /tenants/:tenantId/projects/:projectId/integrations/:provider/connect
export interface IntegrationConnectResponse {
  integration: {
    id: string;
    provider: IntegrationProvider;
    status: IntegrationStatus;
    scopes: string[];
    config: Record<string, unknown>;
    created_at: string;
    updated_at: string;
  };
  note: string;
}

// POST /tenants/:tenantId/projects/:projectId/integrations/:provider/health-check
// `status` is "integration_not_yet_implemented" when no
// apps/api/src/lib/<provider>Client.ts with a checkHealth export exists yet
// in this environment (true today for twenty/mautic/posthog/formbricks —
// registry-only — AND for clearbit/google_ads/meta_ads/whatsapp_business,
// which do accept a real encrypted connection but have no health-check
// client module yet) — an honest "not built" response, never a fabricated
// success. A provider's own checkHealth can itself also return
// "not_configured" (e.g. no secret stored yet) as its live result, though
// the integrations.ts route persists that the same way as "error" on the
// stored `integrations.status` row — this richer, real-time value only
// ever appears in this one-off health-check response, never invented by
// the UI (see apps/api/src/routes/integrations.ts).
export interface IntegrationHealthCheckResponse {
  provider: IntegrationProvider;
  status: IntegrationStatus | "integration_not_yet_implemented" | "not_configured";
  detail?: string;
  note?: string;
}

export type ProspectingCampaignStatus = "draft" | "running" | "paused" | "completed";

export interface ProspectingCampaign {
  id: string;
  tenant_id: string;
  project_id: string;
  name: string;
  goal: string | null;
  icp_profile_id: string | null;
  status: ProspectingCampaignStatus;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProspectingCampaignSource {
  id: string;
  discovery_source_id: string;
  priority: number;
  name: string;
  connector_type: DiscoveryConnectorType;
  enabled: boolean;
}

export interface ProspectingCampaignResultsSummary {
  organizationsFound: number;
  contactsFound: number;
  leadsCreated: number;
  leadsQualified: number;
}

// Campaign-level discovery analytics — GET .../prospecting-campaigns/:id/analytics.
// A finer-grained breakdown than ProspectingCampaignResultsSummary's flat
// totals above: real status/verification-status distributions plus a
// lead_scores distribution for this campaign's promoted leads. Every number
// is a genuine SQL aggregate from apps/api/src/routes/prospectingCampaigns.ts.
export interface ProspectingCampaignAnalyticsStatusCount {
  status: string;
  count: number;
}

export interface ProspectingCampaignAnalyticsScoreBucket {
  bucket: string;
  count: number;
}

export interface ProspectingCampaignAnalytics {
  prospectingCampaign: ProspectingCampaign;
  organizations: {
    total: number;
    byStatus: ProspectingCampaignAnalyticsStatusCount[];
  };
  contacts: {
    total: number;
    byVerificationStatus: ProspectingCampaignAnalyticsStatusCount[];
  };
  leads: {
    promotedCount: number;
    scoredCount: number;
    averageScore: number | null;
    minScore: number | null;
    maxScore: number | null;
    scoreDistribution: ProspectingCampaignAnalyticsScoreBucket[];
  };
}

// DevLaunch's own internal customer-acquisition workspace (not a client
// tenant feature) — see apps/api/src/routes/publicGrowth.ts /
// internalGrowth.ts, packages/db/migrations 421-427.

export interface GrowthAuditRequest {
  id: string;
  domain: string;
  email: string;
  lead_id: string | null;
  growth_analysis_id: string | null;
  report_id: string | null;
  status: "completed" | "partial" | "failed";
  created_at: string;
  growth_plan_summary: string | null;
  report_status: string | null;
}

export interface DemoRequest {
  id: string;
  name: string;
  email: string;
  company: string | null;
  message: string | null;
  lead_id: string | null;
  created_at: string;
}

export type TrialSignupStatus = "trial_started" | "trial_active" | "converted" | "churned";

export interface TrialSignup {
  id: string;
  tenant_id: string;
  project_id: string;
  lead_id: string | null;
  company_name: string | null;
  contact_email: string;
  source: "growth_audit" | "demo_request" | "manual";
  status: TrialSignupStatus;
  notes: string | null;
  started_at: string;
  converted_at: string | null;
  converted_by: string | null;
  churned_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface AcquisitionCost {
  id: string;
  tenant_id: string;
  project_id: string;
  channel: string;
  period_start: string;
  period_end: string;
  amount_cents: number;
  notes: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface CacResult {
  periodStart: string;
  periodEnd: string;
  totalCostCents: number;
  convertedCount: number;
  cacCents: number | null;
  reason: "insufficient_data" | null;
}

// AI Growth Advisor (apps/api/src/lib/growthAdvisor.ts /
// apps/api/src/routes/growthAdvisor.ts). Distinct from, and not to be
// confused with, GrowthAnalysis/its own `growth_recommendations` above —
// this is a different feature, backed by a separate
// `growth_advisor_recommendations` table (see
// packages/db/migrations/432_create_growth_advisor_recommendations.sql).
// 'actioned' is kept only for backward compatibility with rows written
// before 710_extend_growth_advisor_recommendations.sql — new writes use
// 'in_progress' (action prepared/approved, not yet verified) and
// 'completed' (action executed AND verified), so a recommendation is never
// shown as done before it actually is.
export type GrowthAdvisorRecommendationStatus =
  | "new"
  | "acknowledged"
  | "dismissed"
  | "actioned"
  | "in_progress"
  | "completed";
export type GrowthAdvisorSeverity = "low" | "medium" | "high";

export interface GrowthAdvisorExpectedImpact {
  metric: string;
  direction: "increase" | "decrease";
  estimate: string;
  basis: string;
}

export interface GrowthAdvisorRecommendation {
  id: string;
  tenant_id: string;
  project_id: string;
  rule_key: string;
  severity: GrowthAdvisorSeverity;
  title: string;
  description: string;
  evidence: Record<string, unknown>;
  status: GrowthAdvisorRecommendationStatus;
  suggested_action: Record<string, unknown> | null;
  // JourneyStageKey is declared further below (Growth Journey section) —
  // reused here rather than a redundant parallel type, so this always
  // reflects the real, current set of journey stages.
  related_growth_stage: JourneyStageKey | null;
  /** 0..1 heuristic, present only when the rule's own sample size supports one — never fabricated. */
  confidence: number | null;
  expected_impact: GrowthAdvisorExpectedImpact | null;
  /** Set only once the underlying action has actually been executed and verified — see routes/approvals.ts. */
  outcome: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
  /** Derived server-side from rule_key (apps/api/src/lib/growthAdvisor.ts's getBusinessArea) — never stored, never guessed per-row. */
  area: GrowthAdvisorArea | null;
}

export type GrowthAdvisorArea =
  | "prospecting"
  | "marketing_campaigns"
  | "landing_pages"
  | "seo_website"
  | "sales_pipeline"
  | "growth_setup"
  | "outreach";

export interface GrowthAdvisorRun {
  id: string;
  startedAt: string;
  finishedAt: string;
  rulesEvaluated: number;
  rulesSucceeded: number;
  recommendationsOpen: number;
  failedRules: { key: string; label: string; area: GrowthAdvisorArea; error: string }[];
}

export interface GrowthAdvisorBusinessArea {
  area: GrowthAdvisorArea;
  label: string;
  link: string;
  evaluated: boolean;
  openRecommendationCount: number;
  highestSeverity: GrowthAdvisorSeverity | null;
}

export interface GrowthAdvisorOverview {
  totalRecommendations: number;
  highPriorityOpen: number;
  inProgress: number;
  completed: number;
  lastRun: Omit<GrowthAdvisorRun, "failedRules"> & { rulesFailed: number } | null;
  businessAreas: GrowthAdvisorBusinessArea[];
}

export interface GrowthAdvisorAction {
  id: string;
  tenant_id: string;
  project_id: string;
  recommendation_id: string;
  action_type: "auto_assign_leads";
  payload: { leadIds: string[] };
  status: "pending_approval" | "approved" | "rejected";
  created_at: string;
}

export interface GrowthAdvisorPreparedApproval {
  id: string;
  growth_advisor_action_id: string;
  status: string;
  requested_by: string | null;
  requested_at: string;
}

// Lead Intelligence (apps/api/src/routes/leadIntelligenceOverview.ts +
// leadIntelligence.ts). A "company" here is always a real `leads` row —
// every field is either a direct column or a real join, never fabricated.
// `leadId` is an opaque identifier used only for API calls/routing, never
// shown to the customer.

export type IcpFitClassification = "strong" | "potential" | "weak" | "poor";

export interface LeadIntelligenceOverview {
  totalCompaniesAnalyzed: number;
  strongIcpMatches: number;
  companiesWithBuyingSignals: number;
  decisionMakersIdentified: number;
}

export interface LeadIntelligenceCompanySummary {
  leadId: string;
  name: string;
  domain: string | null;
  email: string | null;
  source: string;
  status: string;
  /** From the originating discovery source's real search config — not a verified firmographic field. */
  industry: string | null;
  geography: string | null;
  discoveredAt: string;
  rubricScore: number | null;
  bestIcpMatch: { score: number; classification: IcpFitClassification | null; icpProfileName: string } | null;
  buyingSignalCount: number;
  contactCount: number;
  lastAnalyzedAt: string | null;
  sourceConfidence: "verified" | "inferred" | "unconfirmed" | null;
}

export interface LeadIntelligenceCompanyListResponse {
  companies: LeadIntelligenceCompanySummary[];
  page: number;
  pageSize: number;
  total: number;
}

export interface LeadIntelligenceDiscoveredContact {
  id: string;
  name: string | null;
  role_title: string | null;
  email: string | null;
  phone: string | null;
  contact_channel: "role_based" | "named_person" | "contact_form" | "phone";
  verification_status: "verified" | "unverified" | "role_based" | "risky" | "invalid";
  source_url: string | null;
  created_at: string;
}

export interface LeadIntelligenceCrmContact {
  id: string;
  name: string;
  title: string | null;
  email: string | null;
  phone: string | null;
  created_at: string;
}

export interface LeadIntelligenceCompanyDetail {
  lead: {
    id: string;
    name: string | null;
    email: string | null;
    company: string | null;
    source: string;
    status: string;
    createdAt: string;
  };
  organization: {
    id: string;
    name: string;
    domain: string | null;
    sourceUrl: string;
    discoveredAt: string;
    status: string;
    rawMetadata: Record<string, unknown>;
    discoverySource: { connectorType: string; name: string; industry: string | null; geography: string | null } | null;
  } | null;
  contacts: {
    discovered: LeadIntelligenceDiscoveredContact[];
    crm: LeadIntelligenceCrmContact[];
  };
}

// Growth Journey (apps/api/src/routes/journey.ts / lib/journeyStages.ts). The
// 9-stage guided onboarding/growth flow. `evidence` is a real, human-readable
// string computed live from this project's own data — render it verbatim,
// never invent a replacement. `route` is a backend hint, not a confirmed
// frontend path — see pages/growth-journey/journeyLogic.ts for the real
// frontend route each stage key maps to.
export type JourneyStageKey =
  | "business_setup"
  | "market_intelligence"
  | "visitor_analytics"
  | "icp"
  | "lead_generation"
  | "marketing_engagement"
  | "outreach"
  | "sales_conversion"
  | "growth_optimization";

// "in_progress" is real, persisted backend evidence (see
// apps/api/src/lib/journeyStages.ts) for business_setup/icp/lead_generation
// only — every other stage's signal is still the same honest binary
// not_started/completed distinction it always was (no genuine partial
// evidence exists for those yet, so none is invented).
export type JourneyStageStatus = "not_started" | "in_progress" | "completed";

export interface JourneyStage {
  key: JourneyStageKey;
  status: JourneyStageStatus;
  evidence: string;
  dismissed: boolean;
  lastViewedAt: string | null;
  route: string;
}

export interface JourneyResponse {
  stages: JourneyStage[];
  currentStage: JourneyStageKey;
  overallProgressPct: number;
  completedCount: number;
  inProgressCount: number;
  notStartedCount: number;
}

// GET /tenants/:tenantId/projects/:projectId/growth-intelligence-report
// (apps/api/src/routes/growthIntelligenceReport.ts). A single read-only
// aggregation over data already extracted elsewhere (growth analyses, ICP
// recommendations, competitors, SEO audits, Growth Advisor). Every section
// degrades independently server-side — a missing table/zero data is an
// honest empty array/null for THAT section, never a page-level error.
export type GrowthIntelligenceTaggedKind = "fact" | "signal" | "recommendation";

export interface GrowthIntelligenceTaggedItem {
  field: string;
  value: string;
  kind: GrowthIntelligenceTaggedKind;
  sourceUrl?: string;
  evidence?: string;
}

export interface GrowthIntelligenceCrawlCoverage {
  pagesDiscovered: number;
  pagesCrawled: number;
  pagesFailed: number;
  sitemapFound: boolean;
  robotsFound: boolean;
  /** "not_analyzed" when no growth_analyses row exists yet for this project. */
  status: "not_analyzed" | "completed" | "partial" | "failed" | string;
  crawlError: string | null;
  lastRunAt: string | null;
}

export interface GrowthIntelligenceRecommendedIcp {
  recommendationId: string;
  growthAnalysisId: string;
  industries: string[];
  geographies: string[];
  segments: string[];
  rationale: string;
  status: "pending" | "accepted" | "dismissed";
}

export interface GrowthIntelligenceCompetitor {
  competitorId: string;
  name: string;
  domain: string;
  lastCrawledAt: string | null;
  keywordsTracked: number;
}

export interface GrowthIntelligenceRecommendedAction {
  id: string;
  source: "growth_analyzer" | "growth_advisor";
  type: string;
  title: string;
  /** Free-form jsonb from growth_recommendations.detail, or { severity, description } for a growth_advisor row — never a flat string. */
  detail: unknown;
}

export interface GrowthIntelligenceReport {
  executiveSummary: { text: string; source: "ai_generated" | "deterministic_fallback" };
  crawlCoverage: GrowthIntelligenceCrawlCoverage;
  businessUnderstanding: GrowthIntelligenceTaggedItem[];
  productsServices: GrowthIntelligenceTaggedItem[];
  targetAudience: GrowthIntelligenceTaggedItem[];
  recommendedIcps: GrowthIntelligenceRecommendedIcp[];
  competitorIntelligence: GrowthIntelligenceCompetitor[];
  keywordOpportunities: GrowthIntelligenceTaggedItem[];
  seoFindings: GrowthIntelligenceTaggedItem[] | { notAnalyzedYet: true };
  conversionOpportunities: GrowthIntelligenceTaggedItem[];
  recommendedActions: GrowthIntelligenceRecommendedAction[];
  researchTypesCompleted: number;
  pendingGrowthOpportunities: number;
}

// ---------------------------------------------------------------------------
// Market Research Engine (apps/api/src/routes/marketResearch.ts,
// migration 739_create_market_research_and_growth_opportunities.sql).
// ---------------------------------------------------------------------------

export type MarketResearchType =
  | "industry_overview"
  | "industry_segments"
  | "market_trends"
  | "customer_problems"
  | "buyer_behavior"
  | "emerging_opportunities"
  | "competitive_landscape"
  | "market_positioning"
  | "geographic_markets"
  | "industry_terminology"
  | "regulatory";

export interface MarketResearchFinding {
  id: string;
  research_type: MarketResearchType;
  query: string;
  title: string | null;
  summary: string;
  source: string;
  source_url: string | null;
  confidence: string | null;
  created_at: string;
  updated_at: string;
}

export interface MarketResearchListResponse {
  findings: MarketResearchFinding[];
  providerStatuses: Array<{ provider: string; status: string }>;
}

export interface MarketResearchRunResponse {
  domain: string | null;
  queriesRun: Array<{ researchType: MarketResearchType; query: string }>;
  findingsUpserted: number;
  queryAttempts: Array<{ researchType: string; query: string; attempts: Array<{ provider: string; outcome: string; message?: string }>; resultCount: number }>;
}

// ---------------------------------------------------------------------------
// Growth Opportunities (apps/api/src/routes/growthOpportunities.ts).
// ---------------------------------------------------------------------------

export type GrowthOpportunityCategory =
  | "underserved_segment"
  | "geographic_expansion"
  | "product_positioning"
  | "competitor_weakness"
  | "keyword_gap"
  | "content_gap"
  | "conversion_improvement"
  | "new_use_case"
  | "partnership"
  | "pricing_packaging";

export type GrowthOpportunityStatus = "pending" | "accepted" | "dismissed" | "completed";

export interface GrowthOpportunity {
  id: string;
  title: string;
  description: string;
  category: GrowthOpportunityCategory;
  evidence: string;
  source_references: Array<{ type: string; label: string; url?: string | null }>;
  confidence: string | null;
  estimated_impact: "low" | "medium" | "high" | null;
  effort: "low" | "medium" | "high" | null;
  priority: "low" | "medium" | "high";
  recommended_action: string;
  status: GrowthOpportunityStatus;
  created_at: string;
  updated_at: string;
}

// GET /tenants/:tenantId/projects/:projectId/growth-analyses (list) and
// GET .../growth-analyses/:id (detail) — apps/api/src/routes/growthAnalyzer.ts.
// The growth-intelligence-report response's recommendedIcps items carry only
// a recommendationId, not the growth_analysis_id that owns them (a project
// can have several growth_analyses runs, each with its own 'icp'
// recommendation row) — accept-icp/dismiss-icp are mounted per-analysis
// (POST .../growth-analyses/:growthAnalysisId/accept-icp), so the frontend
// resolves the owning analysis id by searching these two GETs instead of
// guessing. Only the fields actually used here are modeled.
export interface GrowthAnalysisListItem {
  id: string;
  created_at: string;
}

export interface GrowthAnalysisRecommendationRow {
  id: string;
  growth_analysis_id: string;
  recommendation_type: string;
}

export interface GrowthAnalysisDetail {
  analysis: { id: string };
  recommendations: GrowthAnalysisRecommendationRow[];
}

// GET .../deals/:dealId/outreach (apps/api/src/routes/dealOutreach.ts) — Deal
// Detail "Outreach" tab data source. Every field mirrors a real, persisted
// row (sequence_enrollments, sequences, campaigns, message_drafts,
// message_draft_variants, approvals, lead_replies, crm_tasks); there is no
// persisted "message actually sent" log in this schema (see that route's
// header comment), so neither this type nor the UI that renders it ever
// claims a message was "sent" — only prepared/approved/rejected.
export interface DealOutreachSequence {
  enrollmentId: string;
  sequenceId: string;
  sequenceName: string;
  sequenceStatus: string;
  enrollmentStatus: string;
  currentStepOrder: number;
  totalSteps: number;
  enrolledAt: string;
  stoppedAt: string | null;
  campaignId: string | null;
  campaignName: string | null;
  lastActivityAt: string;
}

export type DealOutreachTimelineEventType =
  | "enrolled"
  | "message_prepared"
  | "message_approved"
  | "message_rejected"
  | "task_created"
  | "reply_received"
  | "enrollment_stopped"
  | "enrollment_completed";

export interface DealOutreachTimelineEvent {
  type: DealOutreachTimelineEventType;
  timestamp: string;
  summary: string;
  detail: string | null;
  channel: string | null;
  sourceId: string;
}

export interface DealOutreachReply {
  id: string;
  channel: string;
  classification: string;
  classificationConfidence: string;
  receivedAt: string;
  rawContent: string;
  draftResponseId: string | null;
}

export interface DealOutreachSummary {
  sequenceCount: number;
  activeSequenceCount: number;
  messagesPreparedCount: number;
  messagesApprovedCount: number;
  repliesReceivedCount: number;
  latestCommunicationAt: string | null;
}

export interface DealOutreach {
  available: boolean;
  reason?: string;
  leadId: string | null;
  summary: DealOutreachSummary | null;
  sequences: DealOutreachSequence[];
  timeline: DealOutreachTimelineEvent[];
  replies: DealOutreachReply[];
}

// ---------------------------------------------------------------------------
// Stage 4 — ICP workspace (apps/api/src/routes/icpProfiles.ts,
// packages/db/migrations/717_add_icp_approval_workflow.sql). Real
// draft/approved/archived lifecycle — status transitions only via the
// explicit /approve and /archive routes; PATCH reverts an 'approved' profile
// back to 'draft' (see that route's own doc comment).
// ---------------------------------------------------------------------------
export type IcpProfileStatus = "draft" | "approved" | "archived";

export interface IcpProfile {
  id: string;
  tenant_id: string;
  project_id: string;
  name: string;
  segment: string | null;
  description: string | null;
  pain_points: string[];
  channels: string[];
  firmographics: Record<string, unknown>;
  is_primary: boolean;
  status: IcpProfileStatus;
  approved_at: string | null;
  approved_by: string | null;
  archived_at: string | null;
  decision_maker_titles: string[];
  buying_signals: string[];
  exclusions: string[];
  created_at: string;
  updated_at?: string;
  /** AI-Powered ICP Generator (packages/db/migrations/
   * 721_add_icp_generation_fields.sql). 'manual' is the default for every
   * profile created before this migration and every hand-typed one since. */
  generation_method?: "manual" | "growth_analyzer" | "ai_generated";
  generation_context?: { provider: string | null; model: string | null; generatedAt: string; contextSummary: string } | null;
  generation_rationale?: string | null;
}

export type IcpGenerationStatus = "ok" | "not_configured" | "budget_exceeded" | "error";

export interface IcpGenerationResponse {
  status: IcpGenerationStatus;
  message: string | null;
  icpProfiles: IcpProfile[];
  providerName?: string | null;
  requestedQuantity?: number;
  actualQuantity?: number;
  /** ICP Strategy & Management redesign: keyed by the newly-created
   * icp_profiles.id, only present for a candidate that overlapped an
   * existing (or sibling-in-this-batch) profile — see
   * apps/api/src/routes/icpProfiles.ts's POST /generate. */
  overlapWarnings?: Record<string, IcpOverlapResult[]>;
}

export interface IcpRegenerationResponse {
  status: IcpGenerationStatus;
  message: string | null;
  icpProfile: IcpProfile | null;
}

// ---------------------------------------------------------------------------
// ICP Strategy & Management redesign — overlap/duplicate detection (apps/api/
// src/lib/icpOverlapDetection.ts) and AI gap analysis (icpGapAnalysis.ts).
// Mirrors those modules' exported shapes exactly; nothing fabricated here.
// ---------------------------------------------------------------------------
export type IcpOverlapClassification = "duplicate" | "overlapping" | "distinct";

export interface IcpOverlapDimension {
  dimension: "name" | "segment_description" | "industry" | "geography" | "company_size" | "decision_maker_titles" | "pain_points" | "buying_signals";
  score: number;
  weight: number;
  matchedTerms: string[];
  applicable: boolean;
}

export interface IcpOverlapResult {
  otherProfileId: string | null;
  otherProfileName: string;
  overlapScore: number;
  classification: IcpOverlapClassification;
  dimensions: IcpOverlapDimension[];
  reason: string;
}

export interface IcpCheckOverlapResponse {
  overlaps: IcpOverlapResult[];
  highestClassification: IcpOverlapClassification;
}

export type IcpRecommendationType = "improve_existing" | "create_new" | "merge_or_archive";

export interface IcpRecommendation {
  type: IcpRecommendationType;
  title: string;
  reasoning: string;
  relatedIcpProfileIds: string[];
  evidence: string[];
}

export interface IcpOverlapPairFact extends IcpOverlapResult {
  candidateProfileId: string;
  candidateProfileName: string;
}

export interface IcpGapAnalysisResponse {
  status: IcpGenerationStatus;
  source: "ai_generated" | "deterministic_fallback";
  message: string | null;
  recommendations: IcpRecommendation[];
  overlapPairs: IcpOverlapPairFact[];
}

export interface IcpConversionPerformance {
  icpProfileId: string;
  icpProfileName: string;
  matchedLeads: number;
  qualifiedLeads: number;
  dealsCount: number;
  dealsWon: number;
  dealsLost: number;
  wonValue: number;
  conversionRatePct: number | null;
  signal: string;
}

export interface IcpDiscoveryPerformance {
  icpProfileId: string;
  icpProfileName: string;
  prospectsDiscovered: number;
  prospectsVerified: number;
  prospectsQualified: number;
}

export interface IcpRefinementResponse {
  icpProfilePerformance: IcpConversionPerformance[];
  discoveryPerformance: IcpDiscoveryPerformance[];
  summary: string;
}

// ---------------------------------------------------------------------------
// Stage 5 — weekly discovery automation
// (apps/api/src/routes/discoveryAutomation.ts,
// packages/db/migrations/719_create_weekly_discovery_automation.sql).
// ---------------------------------------------------------------------------
export interface DiscoveryAutomationSettings {
  id?: string;
  tenant_id?: string;
  project_id: string;
  enabled: boolean;
  icp_profile_id: string | null;
  weekly_target: number;
  schedule_day_of_week: number;
  schedule_hour_utc: number;
  timezone: string;
  /** false when this project has never saved settings yet — this is an
   * honest default shape the route returns, never a fabricated saved row. */
  configured: boolean;
  created_at?: string;
  updated_at?: string;
}

export type WeeklyDiscoveryRunStatus = "pending" | "running" | "completed" | "failed" | "partial";

export interface WeeklyDiscoveryRun {
  id: string;
  tenant_id: string;
  project_id: string;
  icp_profile_id: string | null;
  week_start_date: string;
  status: WeeklyDiscoveryRunStatus;
  organizations_discovered: number;
  organizations_qualified: number;
  error_message: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

/** GET .../discovery-automation/overview response — every number is a real
 * COUNT(*), never an estimate. See discoveryAutomation.ts. */
export interface DiscoveryAutomationOverview {
  companiesDiscovered: number;
  companiesVerified: number;
  companiesPendingVerification: number;
  companiesNeedingReview: number;
  decisionMakersIdentified: number;
  contactsVerified: number;
  qualifiedLeads: number;
  disqualifiedLeads: number;
  promotedLeads: number;
  lastRun: WeeklyDiscoveryRun | null;
  providerHealth: {
    apollo: "configured" | "not_configured";
    hunter: "configured" | "not_configured";
    crawl4ai: "configured" | "not_configured";
  };
}

// ---------------------------------------------------------------------------
// Prospect Discovery AI Strategy (discovery_strategies,
// 735_create_discovery_strategies.sql, apps/api/src/lib/
// discoveryStrategyGenerator.ts). Replaces manual industry/geography entry
// with an AI-prepared (or deterministic-fallback) targeting configuration
// grounded in the project's saved business profile and ONE approved ICP.
// ---------------------------------------------------------------------------

export type DiscoveryStrategySource = "ai_generated" | "deterministic_fallback";
export type DiscoveryStrategyStatus = "draft" | "accepted";

export interface DiscoveryStrategyRecommendedSource {
  category: "public_directory" | "tavily" | "apollo";
  reason: string;
}

export interface DiscoveryStrategy {
  id: string;
  icpProfileId: string;
  status: DiscoveryStrategyStatus;
  source: DiscoveryStrategySource;
  targetCompanyTypes: string[];
  industry: string | null;
  subIndustry: string | null;
  geography: string | null;
  companyCharacteristics: string[];
  companySize: string | null;
  decisionMakerTitles: string[];
  searchKeywords: string[];
  recommendedSources: DiscoveryStrategyRecommendedSource[];
  exclusions: string[];
  icpFitCriteria: string | null;
  rationale: string | null;
  contextSummary: string | null;
  customerEdited: boolean;
  generatedAt: string;
  acceptedAt: string | null;
  acceptedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DiscoveryStrategyGetResponse {
  strategy: DiscoveryStrategy | null;
  icpProfileId: string | null;
}

export interface DiscoveryStrategyGenerateResponse {
  strategy: DiscoveryStrategy;
  icpProfileId: string;
  regenerated: boolean;
  status?: "ok" | "not_configured" | "budget_exceeded" | "error";
  message?: string | null;
}

export interface DiscoveryStrategyAcceptResponse {
  strategy: DiscoveryStrategy;
  sourceSetup: {
    icpProfileId: string;
    icpName: string;
    outcomes: Array<{
      category: string;
      name: string;
      status: "created" | "already_configured" | "unavailable";
      reason?: string;
      discoverySourceId?: string;
    }>;
  };
}

// ---------------------------------------------------------------------------
// Live Discovery Progress Center (apps/api/src/lib/discoveryRunProgress.ts,
// GET .../discovery-automation/runs/:runId/progress). Every field here is
// derived from real, persisted pipeline_stage_executions rows — see that
// lib file's own honesty contract doc comment for why stage status is a
// deliberate, documented approximation rather than a precise "stage N of 5"
// reading (the real pipeline processes one organization at a time, fully,
// before starting the next).
// ---------------------------------------------------------------------------

export type DiscoveryRunStatus = "pending" | "running" | "completed" | "failed" | "partial" | "cancelled";

export type DiscoveryUiStageId =
  | "discovering_organizations"
  | "verifying_companies"
  | "identifying_decision_makers"
  | "verifying_contacts"
  | "qualifying_leads";

export type DiscoveryUiStageStatus = "waiting" | "running" | "completed" | "failed" | "skipped";

export interface DiscoveryUiStageSummary {
  id: DiscoveryUiStageId;
  label: string;
  status: DiscoveryUiStageStatus;
  succeeded: number;
  failed: number;
  skipped: number;
  startedAt: string | null;
  completedAt: string | null;
}

export interface DiscoveryRunCounters {
  organizationsDiscovered: number;
  companiesVerified: number;
  decisionMakersIdentified: number;
  contactsVerified: number;
  qualifiedLeads: number;
  disqualified: number;
  /** Phase 8 addition — organizations whose most recent company_verification
   * stage landed in needs_review (distinct from companiesVerified). */
  companiesNeedingReview: number;
  /** Phase 8 addition — organizations whose best-classified decision-maker
   * candidate is specifically "decision_maker" (distinct from the broader,
   * binary decisionMakersIdentified). */
  relevantDecisionMakers: number;
}

export interface DiscoverySourceActivity {
  sourceName: string;
  connectorType: string | null;
  status: "succeeded" | "failed" | "skipped";
  outcome: string | null;
  durationMs: number | null;
  errorMessage: string | null;
  errorCategory: string | null;
  startedAt: string;
  completedAt: string;
}

export interface DiscoveryActivityFeedEvent {
  message: string;
  stage: string;
  status: "succeeded" | "failed" | "skipped";
  timestamp: string;
}

export interface DiscoveryRunProgressResponse {
  run: {
    id: string;
    status: DiscoveryRunStatus;
    icpProfileId: string | null;
    icpProfileName: string | null;
    weekStartDate: string;
    organizationsDiscovered: number;
    organizationsQualified: number;
    errorMessage: string | null;
    startedAt: string | null;
    updatedAt: string;
    completedAt: string | null;
    lastHeartbeatAt: string | null;
  };
  stale: boolean;
  currentStage: DiscoveryUiStageId | null;
  stages: DiscoveryUiStageSummary[];
  counters: DiscoveryRunCounters;
  sources: DiscoverySourceActivity[];
  activity: DiscoveryActivityFeedEvent[];
}

// ---------------------------------------------------------------------------
// Stage 5 — Qualified Lead Queue (apps/api/src/lib/leadQualification.ts,
// apps/api/src/routes/qualifiedLeads.ts,
// packages/db/migrations/718_create_qualified_leads.sql). The backend's
// strict 3-requirement AND gate is the only source of truth — the frontend
// never re-derives `status`/the three booleans itself.
// ---------------------------------------------------------------------------
export type QualifiedLeadStatus = "pending" | "qualified" | "disqualified" | "promoted";

export interface QualifiedLead {
  id: string;
  tenant_id: string;
  project_id: string;
  organization_id: string;
  icp_profile_id: string | null;
  status: QualifiedLeadStatus;
  company_verified: boolean;
  company_reason: string;
  decision_maker_found: boolean;
  decision_maker_reason: string;
  contact_usable: boolean;
  contact_reason: string;
  evidence: {
    organizationName?: string;
    domain?: string | null;
    decisionMakerProvider?: string | null;
    decisionMakerCandidateCount?: number;
    discoveredContactCount?: number;
  } & Record<string, unknown>;
  evaluated_at: string;
  promoted_lead_id: string | null;
  promoted_at: string | null;
  created_at: string;
  updated_at: string;
  /** Joined in by GET .../qualified-leads — the discovered_organizations row's own name/domain, never recomputed. */
  organization_name: string;
  organization_domain: string | null;
}

export interface CompanyIcpScore {
  id: string;
  organization_id: string;
  icp_profile_id: string;
  icp_profile_name: string;
  score: string | number;
  matched_criteria: unknown[];
  unmatched_criteria: unknown[];
  unknown_criteria: unknown[];
  rejection_reasons: unknown[];
  evidence: Record<string, unknown>;
  rule_version: string;
  computed_at: string;
}

export interface CompanyVerification {
  id: string;
  organization_id: string;
  status: "verified" | "unverified" | "needs_review" | "not_configured";
  pages_crawled: unknown[];
  pages_skipped: unknown[];
  extracted_description: string | null;
  extracted_evidence: Record<string, unknown>;
  reason: string;
  verified_at: string;
}

export interface PipelineStageExecution {
  id: string;
  organization_id: string | null;
  weekly_discovery_run_id: string | null;
  stage:
    | "discovery"
    | "company_verification"
    | "icp_matching"
    | "decision_maker_discovery"
    | "contact_enrichment"
    | "contact_verification"
    | "qualification";
  status: "succeeded" | "failed" | "skipped";
  detail: Record<string, unknown>;
  error_message: string | null;
  started_at: string;
  completed_at: string;
}

interface DecisionMakerCacheDetail {
  status: "found" | "not_configured" | "no_result";
  provider: string | null;
  contacts: Array<{
    name: string;
    title: string | null;
    email: string | null;
    phone: string | null;
    sourceConfidence: "verified" | "inferred" | "unconfirmed";
  }>;
}

/** GET .../qualified-leads/:organizationId/detail response — every section
 * reads an existing real table, nothing computed/fabricated for display. */
/** One of the four independent, evidence-backed scoring dimensions (Phase 2
 * of the Discovery Quality workstream) — never a replacement for the
 * existing combined CompanyIcpScore, and never consulted by qualification
 * (see apps/api/src/lib/explainableScoring.ts's doc comment). `score: null`
 * + `status: "not_evaluated"` means this dimension has genuinely never been
 * scored (e.g. no buying-intent scan has run yet) — distinct from an
 * evaluated score of 0. */
export interface ScoreDimension {
  score: number | null;
  status: "evaluated" | "not_evaluated";
  reasons: { criterion: string; detail: string }[];
}

export interface LeadScoringDimensions {
  id: string;
  organization_id: string;
  icp_profile_id: string | null;
  icp_fit_score: number | null;
  icp_fit_status: "evaluated" | "not_evaluated";
  icp_fit_evidence: { criterion: string; detail: string }[];
  contact_relevance_score: number | null;
  contact_relevance_status: "evaluated" | "not_evaluated";
  contact_relevance_evidence: { criterion: string; detail: string }[];
  data_confidence_score: number | null;
  data_confidence_status: "evaluated" | "not_evaluated";
  data_confidence_evidence: { criterion: string; detail: string }[];
  buying_intent_score: number | null;
  buying_intent_status: "evaluated" | "not_evaluated";
  buying_intent_evidence: { criterion: string; detail: string }[];
  rule_version: string;
  computed_at: string;
}

export interface QualifiedLeadDetail {
  organization: DiscoveredOrganization & Record<string, unknown>;
  qualification: QualifiedLead | null;
  icpScores: CompanyIcpScore[];
  verifications: CompanyVerification[];
  latestVerification: CompanyVerification | null;
  decisionMakers: DecisionMakerCacheDetail | null;
  contacts: DiscoveredContact[];
  stageHistory: PipelineStageExecution[];
  explainableScores: LeadScoringDimensions | null;
}
