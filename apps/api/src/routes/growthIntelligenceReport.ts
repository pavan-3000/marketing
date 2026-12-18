import { Router, type Request } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { requireTenantMembership } from "../middleware/tenant.js";
import { Errors } from "../lib/httpError.js";
import { runOptional, firstCount } from "../lib/pgOptional.js";
import { generateExecutiveSummary, type GrowthIntelligenceFacts } from "../lib/growthIntelligenceSummary.js";
import type { ExtractedKeyword } from "../lib/keywordExtraction.js";
import type { SiteAuditIssue } from "../lib/siteAudit.js";
import type { GrowthPlanIcpSuggestion } from "../lib/growthAnalyzer.js";

/**
 * Growth Intelligence Report: a single read-only aggregation endpoint over
 * data this platform has ALREADY extracted/computed elsewhere (growth
 * analyses, ICP recommendations/profiles, tracked competitors, SEO audits,
 * and the Growth Advisor's own recommendations) — no new extraction logic
 * lives here, only tagging/shaping of real rows for the "Growth Command
 * Center" dashboard view. Every section degrades gracefully and
 * independently (runOptional's SAVEPOINT pattern, same convention as
 * journeyStages.ts): a table that doesn't exist yet in a given environment,
 * or a project with genuinely no data for a section, produces an honest
 * empty/null result for THAT section only — never a 500 for the whole
 * report, and never fabricated placeholder content.
 *
 * Mounted the same project-scoped way as its sibling routers (see app.ts):
 *   /api/v1/tenants/:tenantId/projects/:projectId/growth-intelligence-report
 */
export const growthIntelligenceReportRouter = Router({ mergeParams: true });
growthIntelligenceReportRouter.use(requireAuth, requireTenantMembership);

function paramId(req: Request, name: string): string {
  return z.string().uuid().parse((req.params as Record<string, string>)[name]);
}

async function assertProjectInTenant(req: Request, projectId: string) {
  const r = await req.tenantDb!.query("SELECT 1 FROM projects WHERE id = $1 AND tenant_id = $2", [
    projectId,
    req.tenantId,
  ]);
  if (r.rowCount === 0) throw Errors.notFound("Project not found");
}

interface TaggedItem {
  field: string;
  value: string;
  kind: "fact" | "signal" | "recommendation";
  sourceUrl?: string;
  evidence?: string;
}

interface LatestGrowthAnalysisRow {
  id: string;
  domain: string;
  status: "completed" | "partial" | "failed";
  pages_discovered: number;
  pages_crawled: number;
  crawl_error: string | null;
  sitemap_found: boolean;
  robots_found: boolean;
  extracted_keywords: ExtractedKeyword[];
  products_services: string[];
  value_propositions: string[];
  target_audience_signals: string[];
  recommended_icp: GrowthPlanIcpSuggestion;
  content_gaps: Array<{ competitorName: string; gapKeywords: string[] }>;
  conversion_opportunities: SiteAuditIssue[];
  growth_plan_summary: string;
  started_at: string;
  completed_at: string | null;
  created_at: string;
}

/** GET /growth-intelligence-report */
growthIntelligenceReportRouter.get("/", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const tenantDb = req.tenantDb!;
    const tenantId = req.tenantId as string;

    // ---------------------------------------------------------------------
    // Latest growth_analyses row (260_create_growth_analyses.sql) — the
    // deterministic crawl+extract source for crawlCoverage,
    // businessUnderstanding, productsServices, targetAudience,
    // keywordOpportunities and conversionOpportunities below.
    const latestAnalysisResult = await runOptional<LatestGrowthAnalysisRow>(
      tenantDb,
      `SELECT id, domain, status, pages_discovered, pages_crawled, crawl_error, sitemap_found, robots_found,
              extracted_keywords, products_services, value_propositions, target_audience_signals,
              recommended_icp, content_gaps, conversion_opportunities, growth_plan_summary,
              started_at, completed_at, created_at
       FROM growth_analyses
       WHERE tenant_id = $1 AND project_id = $2
       ORDER BY created_at DESC LIMIT 1`,
      [tenantId, projectId],
      "growth_analyses",
    );
    const analysisCountResult = await runOptional<{ count: number }>(
      tenantDb,
      `SELECT count(*)::int AS count FROM growth_analyses WHERE tenant_id = $1 AND project_id = $2`,
      [tenantId, projectId],
      "growth_analyses",
    );
    const latestAnalysis = latestAnalysisResult.degraded ? null : (latestAnalysisResult.rows[0] ?? null);
    const analysisCount = analysisCountResult.degraded ? 0 : firstCount(analysisCountResult);

    const crawlCoverage = latestAnalysis
      ? {
          pagesDiscovered: latestAnalysis.pages_discovered,
          pagesCrawled: latestAnalysis.pages_crawled,
          pagesFailed: Math.max(latestAnalysis.pages_discovered - latestAnalysis.pages_crawled, 0),
          sitemapFound: latestAnalysis.sitemap_found,
          robotsFound: latestAnalysis.robots_found,
          status: latestAnalysis.status,
          crawlError: latestAnalysis.crawl_error,
          lastRunAt: latestAnalysis.completed_at ?? latestAnalysis.started_at,
        }
      : {
          pagesDiscovered: 0,
          pagesCrawled: 0,
          pagesFailed: 0,
          sitemapFound: false,
          robotsFound: false,
          status: "not_analyzed" as const,
          crawlError: null,
          lastRunAt: null,
        };

    const businessUnderstanding: TaggedItem[] = [];
    const productsServices: TaggedItem[] = [];
    const targetAudience: TaggedItem[] = [];
    const keywordOpportunities: TaggedItem[] = [];
    const conversionOpportunities: TaggedItem[] = [];

    if (latestAnalysis) {
      for (const valueProp of latestAnalysis.value_propositions ?? []) {
        businessUnderstanding.push({ field: "value_proposition", value: valueProp, kind: "fact", sourceUrl: latestAnalysis.domain });
      }
      if (latestAnalysis.recommended_icp) {
        businessUnderstanding.push({
          field: "recommended_icp_rationale",
          value: latestAnalysis.recommended_icp.rationale,
          kind: "recommendation",
        });
      }
      for (const term of latestAnalysis.products_services ?? []) {
        productsServices.push({ field: "product_service_term", value: term, kind: "fact", sourceUrl: latestAnalysis.domain });
      }
      for (const signal of latestAnalysis.target_audience_signals ?? []) {
        targetAudience.push({ field: "audience_signal", value: signal, kind: "signal", sourceUrl: latestAnalysis.domain });
      }
      for (const gap of latestAnalysis.content_gaps ?? []) {
        for (const keyword of gap.gapKeywords) {
          keywordOpportunities.push({
            field: "keyword_gap",
            value: keyword,
            kind: "recommendation",
            evidence: `Appears in ${gap.competitorName}'s crawled content but not in ${latestAnalysis.domain}'s`,
          });
        }
      }
      for (const issue of latestAnalysis.conversion_opportunities ?? []) {
        conversionOpportunities.push({
          field: issue.issueType ?? "technical_issue",
          value: issue.detail,
          kind: "recommendation",
          sourceUrl: issue.url,
          evidence: `severity: ${issue.severity}`,
        });
      }
    }

    // ---------------------------------------------------------------------
    // ICP recommendations (growth_recommendations, recommendation_type =
    // 'icp') + accepted icp_profiles — 007_create_icp_profiles.sql,
    // 261_create_growth_recommendations.sql.
    const icpRecommendationsResult = await runOptional<{
      id: string;
      growth_analysis_id: string;
      detail: GrowthPlanIcpSuggestion;
      accepted: boolean;
      dismissed_at: string | null;
    }>(
      tenantDb,
      `SELECT gr.id, gr.growth_analysis_id, gr.detail, gr.accepted, gr.dismissed_at
       FROM growth_recommendations gr
       WHERE gr.tenant_id = $1 AND gr.project_id = $2 AND gr.recommendation_type = 'icp'
       ORDER BY gr.created_at DESC`,
      [tenantId, projectId],
      "growth_recommendations",
    );
    const recommendedIcps = icpRecommendationsResult.degraded
      ? []
      : icpRecommendationsResult.rows.map((row) => ({
          recommendationId: row.id,
          growthAnalysisId: row.growth_analysis_id,
          industries: row.detail?.industries ?? [],
          geographies: row.detail?.geographies ?? [],
          segments: row.detail?.segments ?? [],
          rationale: row.detail?.rationale ?? "",
          status: (row.accepted ? "accepted" : row.dismissed_at ? "dismissed" : "pending") as
            | "pending"
            | "accepted"
            | "dismissed",
        }));
    const pendingIcpRecommendations = recommendedIcps.filter((r) => r.status === "pending").length;

    const icpProfilesCountResult = await runOptional<{ count: number }>(
      tenantDb,
      `SELECT count(*)::int AS count FROM icp_profiles WHERE tenant_id = $1 AND project_id = $2`,
      [tenantId, projectId],
      "icp_profiles",
    );
    const acceptedIcpProfiles = icpProfilesCountResult.degraded ? 0 : firstCount(icpProfilesCountResult);

    // ---------------------------------------------------------------------
    // Competitor intelligence — competitors + latest competitor_snapshots
    // (096/097_create_competitors(_snapshots).sql).
    const competitorsResult = await runOptional<{
      id: string;
      name: string;
      domain: string;
      crawled_at: string | null;
      extracted_keywords: ExtractedKeyword[] | null;
    }>(
      tenantDb,
      `SELECT c.id, c.name, c.domain, s.crawled_at, s.extracted_keywords
       FROM competitors c
       LEFT JOIN LATERAL (
         SELECT crawled_at, extracted_keywords FROM competitor_snapshots
         WHERE competitor_id = c.id AND tenant_id = c.tenant_id
         ORDER BY crawled_at DESC LIMIT 1
       ) s ON true
       WHERE c.tenant_id = $1 AND c.project_id = $2 AND c.is_active = true
       ORDER BY c.created_at ASC`,
      [tenantId, projectId],
      "competitors",
    );
    const competitorIntelligence = competitorsResult.degraded
      ? []
      : competitorsResult.rows.map((row) => ({
          competitorId: row.id,
          name: row.name,
          domain: row.domain,
          lastCrawledAt: row.crawled_at,
          keywordsTracked: row.extracted_keywords?.length ?? 0,
        }));

    // ---------------------------------------------------------------------
    // SEO findings — seo_audits + seo_audit_issues
    // (076/077_create_seo_audits(_issues).sql), the one real, independent
    // SEO audit table this schema has.
    const seoAuditResult = await runOptional<{
      id: string;
      domain: string;
      audited_at: string;
      broken_links_count: number;
      missing_meta_count: number;
    }>(
      tenantDb,
      `SELECT id, domain, audited_at, broken_links_count, missing_meta_count
       FROM seo_audits WHERE tenant_id = $1 AND project_id = $2
       ORDER BY audited_at DESC LIMIT 1`,
      [tenantId, projectId],
      "seo_audits",
    );
    const latestSeoAudit = seoAuditResult.degraded ? null : (seoAuditResult.rows[0] ?? null);
    let seoFindings: TaggedItem[] | { notAnalyzedYet: true } = { notAnalyzedYet: true };
    let seoHighSeverityIssues = 0;
    if (latestSeoAudit) {
      const seoIssuesResult = await runOptional<{ issue_type: string; url: string; detail: string; severity: string }>(
        tenantDb,
        `SELECT issue_type, url, detail, severity FROM seo_audit_issues WHERE tenant_id = $1 AND audit_id = $2 ORDER BY severity DESC`,
        [tenantId, latestSeoAudit.id],
        "seo_audit_issues",
      );
      const issues = seoIssuesResult.degraded ? [] : seoIssuesResult.rows;
      seoHighSeverityIssues = issues.filter((i) => i.severity === "high").length;
      seoFindings = issues.map((issue) => ({
        field: issue.issue_type,
        value: issue.detail,
        kind: "recommendation" as const,
        sourceUrl: issue.url,
        evidence: `severity: ${issue.severity}`,
      }));
    }

    // ---------------------------------------------------------------------
    // Recommended actions — growth_recommendations non-ICP rows (content
    // gaps / conversion opportunities / competitor opportunities) first;
    // if this project has genuinely never produced any of those, fall back
    // to the Growth Advisor's own already-computed, still-open
    // recommendations (growth_advisor_recommendations, status IN ('new',
    // 'acknowledged')) — never re-running the rules from a GET.
    const nonIcpRecommendationsResult = await runOptional<{
      id: string;
      recommendation_type: string;
      title: string;
      detail: Record<string, unknown>;
      created_at: string;
    }>(
      tenantDb,
      `SELECT id, recommendation_type, title, detail, created_at
       FROM growth_recommendations
       WHERE tenant_id = $1 AND project_id = $2 AND recommendation_type != 'icp'
       ORDER BY created_at DESC LIMIT 50`,
      [tenantId, projectId],
      "growth_recommendations",
    );
    let recommendedActions: Array<{
      id: string;
      source: "growth_analyzer" | "growth_advisor";
      type: string;
      title: string;
      detail: unknown;
    }> = [];
    if (!nonIcpRecommendationsResult.degraded && nonIcpRecommendationsResult.rows.length > 0) {
      recommendedActions = nonIcpRecommendationsResult.rows.map((row) => ({
        id: row.id,
        source: "growth_analyzer",
        type: row.recommendation_type,
        title: row.title,
        detail: row.detail,
      }));
    } else {
      const advisorResult = await runOptional<{
        id: string;
        rule_key: string;
        severity: string;
        title: string;
        description: string;
      }>(
        tenantDb,
        `SELECT id, rule_key, severity, title, description
         FROM growth_advisor_recommendations
         WHERE tenant_id = $1 AND project_id = $2 AND status IN ('new', 'acknowledged')
         ORDER BY created_at DESC LIMIT 50`,
        [tenantId, projectId],
        "growth_advisor_recommendations",
      );
      recommendedActions = advisorResult.degraded
        ? []
        : advisorResult.rows.map((row) => ({
            id: row.id,
            source: "growth_advisor",
            type: row.rule_key,
            title: row.title,
            detail: { severity: row.severity, description: row.description },
          }));
    }

    // ---------------------------------------------------------------------
    // Market research + growth opportunities (new Market Research Engine
    // tables, 739_create_market_research_and_growth_opportunities.sql) —
    // counts only here (for the Overview KPI strip); full records are
    // fetched from their own endpoints by the Market Overview / Growth
    // Opportunities tabs, same "count here, cross-link to the real tab"
    // convention already used for ICPs/competitors/keywords above.
    const researchCountResult = await runOptional<{ count: number }>(
      tenantDb,
      `SELECT count(DISTINCT research_type)::int AS count FROM market_research_findings WHERE tenant_id = $1 AND project_id = $2`,
      [tenantId, projectId],
      "market_research_findings",
    );
    const researchTypesCompleted = researchCountResult.degraded ? 0 : firstCount(researchCountResult);

    const opportunitiesCountResult = await runOptional<{ count: number }>(
      tenantDb,
      `SELECT count(*)::int AS count FROM growth_opportunities WHERE tenant_id = $1 AND project_id = $2 AND status = 'pending'`,
      [tenantId, projectId],
      "growth_opportunities",
    );
    const pendingGrowthOpportunities = opportunitiesCountResult.degraded ? 0 : firstCount(opportunitiesCountResult);

    // ---------------------------------------------------------------------
    // Executive summary: assembled strictly from the real facts above.
    const facts: GrowthIntelligenceFacts = {
      domain: latestAnalysis?.domain ?? null,
      analysisCount,
      pagesCrawled: latestAnalysis?.pages_crawled ?? 0,
      productsServicesCount: productsServices.length,
      valuePropositionsCount: businessUnderstanding.filter((b) => b.field === "value_proposition").length,
      targetAudienceSignalsCount: targetAudience.length,
      recommendedIcpIndustries: latestAnalysis?.recommended_icp?.industries ?? [],
      recommendedIcpSegments: latestAnalysis?.recommended_icp?.segments ?? [],
      pendingIcpRecommendations,
      acceptedIcpProfiles,
      competitorsTracked: competitorIntelligence.length,
      keywordOpportunitiesCount: keywordOpportunities.length,
      conversionOpportunitiesCount: conversionOpportunities.length,
      highSeverityConversionOpportunities: conversionOpportunities.filter((c) => c.evidence === "severity: high").length,
      seoHighSeverityIssues,
      recommendedActionsCount: recommendedActions.length,
    };
    const executiveSummary = await generateExecutiveSummary(facts, { tenantDb, tenantId, projectId });

    res.json({
      executiveSummary,
      crawlCoverage,
      businessUnderstanding,
      productsServices,
      targetAudience,
      recommendedIcps,
      competitorIntelligence,
      keywordOpportunities,
      seoFindings,
      conversionOpportunities,
      recommendedActions,
      researchTypesCompleted,
      pendingGrowthOpportunities,
    });
  } catch (err) {
    next(err);
  }
});
