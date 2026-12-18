import type pg from "pg";

/**
 * campaignIntelligence.ts — "AI Campaign Generator" Phase 2 (business
 * intelligence gathering). Composes real, already-existing data sources
 * (project_profiles, growth_analyses, icp_profiles, competitors +
 * competitor_snapshots + competitor_changes, keywordOpportunities.ts,
 * leads + lead_scores + discovered_organizations, campaign_attribution,
 * revenueIntelligence/growthRevenueAnalytics) into one summary a campaign
 * generator (or the dashboard's readiness panel) can use — no new table, no
 * duplicated aggregation endpoint elsewhere. Every field here is read
 * directly from real rows; a missing data source is reported as
 * unavailable (readiness flags), never backfilled with an invented value.
 */

export interface CampaignIntelligenceReadiness {
  businessProfileAvailable: boolean;
  websiteAnalysisAvailable: boolean;
  icpAvailable: boolean;
  competitorInfoAvailable: boolean;
  prospectDataAvailable: boolean;
  historicalCampaignDataAvailable: boolean;
}

export interface CampaignIcpSummary {
  id: string;
  name: string;
  segment: string | null;
  description: string | null;
  painPoints: string[];
  channels: string[];
  isPrimary: boolean;
}

export interface CampaignCompetitorSummary {
  id: string;
  name: string;
  domain: string;
  analyzed: boolean;
  topKeywords: string[];
  recentChangeCount: number;
  pricingSignals: string[];
}

export interface CampaignHistoricalCampaignSummary {
  id: string;
  name: string;
  status: string;
  memberCount: number;
  replyCount: number;
  bouncedCount: number;
}

export interface CampaignIntelligence {
  readiness: CampaignIntelligenceReadiness;
  profile: {
    companyName: string | null;
    industry: string | null;
    websiteUrl: string | null;
    valueProposition: string | null;
    targetMarkets: string[];
  } | null;
  websiteAnalysis: {
    domain: string | null;
    productsServices: string[];
    valuePropositions: string[];
    targetAudienceSignals: string[];
    analyzedAt: string;
  } | null;
  icpProfiles: CampaignIcpSummary[];
  competitors: {
    trackedCount: number;
    analyzedCount: number;
    items: CampaignCompetitorSummary[];
  };
  keywordOpportunities: {
    hasOwnSiteData: boolean;
    hasCompetitorData: boolean;
    topTerms: string[];
  };
  prospects: {
    totalLeads: number;
    scoredLeads: number;
    avgLeadScore: number | null;
    highScoringLeadCount: number;
    discoveredOrganizationCount: number;
  };
  historicalCampaigns: {
    totalCampaigns: number;
    byStatus: Record<string, number>;
    recent: CampaignHistoricalCampaignSummary[];
    totalRevenueWon: number | null;
    totalDealsWon: number;
  };
}

export async function gatherCampaignIntelligence(
  client: pg.PoolClient,
  tenantId: string,
  projectId: string,
): Promise<CampaignIntelligence> {
  const [
    profileResult,
    analysisResult,
    icpResult,
    competitorsResult,
    keywordOppsOwnResult,
    leadsAggResult,
    discoveredOrgResult,
    campaignsResult,
    revenueResult,
  ] = await Promise.all([
    client.query(
      `SELECT company_name, industry, website_url, value_proposition, target_markets
       FROM project_profiles WHERE tenant_id = $1 AND project_id = $2`,
      [tenantId, projectId],
    ),
    client.query(
      `SELECT domain, products_services, value_propositions, target_audience_signals, created_at
       FROM growth_analyses WHERE tenant_id = $1 AND project_id = $2 AND status <> 'failed'
       ORDER BY created_at DESC LIMIT 1`,
      [tenantId, projectId],
    ),
    client.query(
      `SELECT id, name, segment, description, pain_points, channels, is_primary
       FROM icp_profiles WHERE tenant_id = $1 AND project_id = $2 ORDER BY is_primary DESC, created_at ASC`,
      [tenantId, projectId],
    ),
    client.query(
      `SELECT c.id, c.name, c.domain, (s.crawled_at IS NOT NULL) AS analyzed, s.extracted_keywords,
              (SELECT count(*) FROM competitor_changes cc
                WHERE cc.competitor_id = c.id AND cc.tenant_id = c.tenant_id
                  AND cc.detected_at >= now() - interval '30 days') AS recent_change_count,
              s.pages
       FROM competitors c
       LEFT JOIN LATERAL (
         SELECT crawled_at, extracted_keywords, pages FROM competitor_snapshots
         WHERE competitor_id = c.id AND tenant_id = c.tenant_id
         ORDER BY crawled_at DESC LIMIT 1
       ) s ON true
       WHERE c.tenant_id = $1 AND c.project_id = $2 AND c.is_active = true
       ORDER BY c.created_at ASC LIMIT 10`,
      [tenantId, projectId],
    ),
    client.query(
      `SELECT extracted_keywords FROM growth_analyses
       WHERE tenant_id = $1 AND project_id = $2 AND status <> 'failed'
       ORDER BY created_at DESC LIMIT 1`,
      [tenantId, projectId],
    ),
    client.query(
      `SELECT
         (SELECT count(*) FROM leads WHERE tenant_id = $1 AND project_id = $2) AS total_leads,
         (SELECT count(*) FROM lead_scores ls JOIN leads l ON l.id = ls.lead_id
           WHERE ls.tenant_id = $1 AND l.project_id = $2) AS scored_leads,
         (SELECT avg(ls.total_score) FROM lead_scores ls JOIN leads l ON l.id = ls.lead_id
           WHERE ls.tenant_id = $1 AND l.project_id = $2) AS avg_lead_score,
         (SELECT count(*) FROM lead_scores ls JOIN leads l ON l.id = ls.lead_id
           WHERE ls.tenant_id = $1 AND l.project_id = $2 AND ls.total_score >= 70) AS high_scoring_lead_count`,
      [tenantId, projectId],
    ),
    client.query(
      `SELECT count(*) AS total FROM discovered_organizations WHERE tenant_id = $1 AND project_id = $2`,
      [tenantId, projectId],
    ),
    client.query(
      `SELECT id, name, status FROM campaigns
       WHERE tenant_id = $1 AND project_id = $2 ORDER BY created_at DESC LIMIT 10`,
      [tenantId, projectId],
    ),
    client.query(
      `SELECT count(*) FILTER (WHERE stage = 'won') AS deals_won,
              COALESCE(sum(value_amount) FILTER (WHERE stage = 'won'), 0) AS total_revenue
       FROM deals WHERE tenant_id = $1 AND project_id = $2`,
      [tenantId, projectId],
    ),
  ]);

  const profileRow = profileResult.rows[0] ?? null;
  const analysisRow = analysisResult.rows[0] ?? null;
  const icpRows = icpResult.rows as Array<{
    id: string;
    name: string;
    segment: string | null;
    description: string | null;
    pain_points: string[] | null;
    channels: string[] | null;
    is_primary: boolean;
  }>;

  const competitorRows = competitorsResult.rows as Array<{
    id: string;
    name: string;
    domain: string;
    analyzed: boolean;
    extracted_keywords: { keyword: string }[] | null;
    recent_change_count: string;
    pages: { extractedText?: string }[] | null;
  }>;

  const ownKeywords: { keyword: string }[] = keywordOppsOwnResult.rows[0]?.extracted_keywords ?? [];

  const leadsAgg = leadsAggResult.rows[0] as {
    total_leads: string;
    scored_leads: string;
    avg_lead_score: string | null;
    high_scoring_lead_count: string;
  };

  // Attribution rollup per recent campaign, reusing the existing view
  // (276_create_campaign_attribution.sql) rather than a new aggregation —
  // only campaigns with at least one real campaign_members row are
  // meaningful "historical performance" signal.
  const campaignIds: string[] = (campaignsResult.rows as Array<{ id: string }>).map((r) => r.id);
  let attributionRows: Array<{
    campaign_id: string;
    member_count: string;
    reply_count: string;
    bounced_count: string;
  }> = [];
  if (campaignIds.length > 0) {
    const attrResult = await client.query(
      `SELECT campaign_id, member_count, reply_count, bounced_count
       FROM campaign_attribution WHERE campaign_id = ANY($1::uuid[])`,
      [campaignIds],
    );
    attributionRows = attrResult.rows;
  }
  const attrByCampaignId = new Map(attributionRows.map((r) => [r.campaign_id, r]));

  const byStatus: Record<string, number> = {};
  for (const row of campaignsResult.rows as Array<{ status: string }>) {
    byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
  }

  const revenueRow = revenueResult.rows[0] as { deals_won: string; total_revenue: string };
  const totalDealsWon = Number(revenueRow?.deals_won ?? 0);

  const prospectDataAvailable =
    Number(leadsAgg.total_leads) > 0 || Number(discoveredOrgResult.rows[0]?.total ?? 0) > 0;

  return {
    readiness: {
      businessProfileAvailable: !!profileRow && (!!profileRow.value_proposition || !!profileRow.company_name),
      websiteAnalysisAvailable: !!analysisRow,
      icpAvailable: icpRows.length > 0,
      competitorInfoAvailable: competitorRows.length > 0,
      prospectDataAvailable,
      historicalCampaignDataAvailable: campaignIds.length > 0,
    },
    profile: profileRow
      ? {
          companyName: profileRow.company_name ?? null,
          industry: profileRow.industry ?? null,
          websiteUrl: profileRow.website_url ?? null,
          valueProposition: profileRow.value_proposition ?? null,
          targetMarkets: profileRow.target_markets ?? [],
        }
      : null,
    websiteAnalysis: analysisRow
      ? {
          domain: analysisRow.domain ?? null,
          productsServices: analysisRow.products_services ?? [],
          valuePropositions: analysisRow.value_propositions ?? [],
          targetAudienceSignals: analysisRow.target_audience_signals ?? [],
          analyzedAt: analysisRow.created_at,
        }
      : null,
    icpProfiles: icpRows.map((r) => ({
      id: r.id,
      name: r.name,
      segment: r.segment,
      description: r.description,
      painPoints: r.pain_points ?? [],
      channels: r.channels ?? [],
      isPrimary: r.is_primary,
    })),
    competitors: {
      trackedCount: competitorRows.length,
      analyzedCount: competitorRows.filter((r) => r.analyzed).length,
      items: competitorRows.map((r) => ({
        id: r.id,
        name: r.name,
        domain: r.domain,
        analyzed: r.analyzed,
        topKeywords: (r.extracted_keywords ?? []).slice(0, 8).map((k) => k.keyword),
        recentChangeCount: Number(r.recent_change_count ?? 0),
        // Real, verbatim pricing/plan sentences only — never a fabricated
        // number. A lightweight substring scan (same intent as
        // positioningInsights.ts) kept local here to avoid a cross-cutting
        // import for a "first few sentences mentioning price" summary.
        pricingSignals: (r.pages ?? [])
          .flatMap((p) => (p.extractedText ?? "").split(/(?<=[.!?])\s+/))
          .filter((sentence) => /\$\d|pricing|per month|\/mo\b/i.test(sentence))
          .slice(0, 3),
      })),
    },
    keywordOpportunities: {
      hasOwnSiteData: ownKeywords.length > 0,
      hasCompetitorData: competitorRows.some((r) => (r.extracted_keywords?.length ?? 0) > 0),
      topTerms: ownKeywords.slice(0, 10).map((k) => k.keyword),
    },
    prospects: {
      totalLeads: Number(leadsAgg.total_leads),
      scoredLeads: Number(leadsAgg.scored_leads),
      avgLeadScore: leadsAgg.avg_lead_score !== null ? Math.round(Number(leadsAgg.avg_lead_score)) : null,
      highScoringLeadCount: Number(leadsAgg.high_scoring_lead_count),
      discoveredOrganizationCount: Number(discoveredOrgResult.rows[0]?.total ?? 0),
    },
    historicalCampaigns: {
      totalCampaigns: campaignIds.length,
      byStatus,
      recent: (campaignsResult.rows as Array<{ id: string; name: string; status: string }>).map((r) => {
        const attr = attrByCampaignId.get(r.id);
        return {
          id: r.id,
          name: r.name,
          status: r.status,
          memberCount: Number(attr?.member_count ?? 0),
          replyCount: Number(attr?.reply_count ?? 0),
          bouncedCount: Number(attr?.bounced_count ?? 0),
        };
      }),
      totalRevenueWon: totalDealsWon > 0 ? Number(revenueRow.total_revenue) : null,
      totalDealsWon,
    },
  };
}
