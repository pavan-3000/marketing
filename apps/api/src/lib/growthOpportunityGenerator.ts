import type { SiteAuditIssue } from "./siteAudit.js";

/**
 * Growth Opportunity Engine (spec section 7): turns data this platform has
 * ALREADY computed elsewhere (growth_analyses.content_gaps,
 * growth_analyses.conversion_opportunities, market_research_findings) into
 * the spec's 10-field opportunity record. No new extraction happens here —
 * this is a deterministic mapping/prioritization layer only, so every
 * opportunity's evidence traces back to a real, already-persisted fact.
 *
 * Deduplication: each opportunity gets a stable `dedupeKey` computed from
 * its real source data (e.g. the competitor name, or the issue type + url) —
 * callers upsert on (project_id, dedupe_key), so re-running this generator
 * after a fresh analysis/research run updates existing rows' evidence
 * instead of creating duplicates every time (spec: "do not generate
 * duplicate recommendations on every analysis run").
 */

export type OpportunityCategory =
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

export interface GrowthOpportunityDraft {
  dedupeKey: string;
  title: string;
  description: string;
  category: OpportunityCategory;
  evidence: string;
  sourceReferences: Array<{ type: string; label: string; url?: string | null }>;
  confidence: number | null;
  estimatedImpact: "low" | "medium" | "high" | null;
  effort: "low" | "medium" | "high" | null;
  priority: "low" | "medium" | "high";
  recommendedAction: string;
}

export interface ContentGapInput {
  competitorName: string;
  gapKeywords: string[];
}

export interface MarketResearchFindingInput {
  researchType: string;
  query: string;
  title: string | null;
  summary: string;
  sourceUrl: string | null;
}

/** priority = max(impact, severity-of-effort-adjusted) — a simple, explainable rule: high impact + low/medium effort escalates priority; low impact never reaches high priority regardless of effort. */
function priorityFrom(impact: "low" | "medium" | "high", effort: "low" | "medium" | "high"): "low" | "medium" | "high" {
  if (impact === "high" && effort !== "high") return "high";
  if (impact === "low") return "low";
  return "medium";
}

export function fromContentGaps(gaps: ContentGapInput[]): GrowthOpportunityDraft[] {
  return gaps
    .filter((g) => g.gapKeywords.length > 0)
    .map((g) => {
      const impact: "low" | "medium" | "high" = g.gapKeywords.length >= 6 ? "high" : g.gapKeywords.length >= 3 ? "medium" : "low";
      const effort: "low" | "medium" | "high" = "low";
      return {
        dedupeKey: `keyword_gap:${g.competitorName}`,
        title: `Close the keyword gap with ${g.competitorName}`,
        description: `${g.competitorName}'s crawled content covers ${g.gapKeywords.length} term(s) that don't appear on this site yet.`,
        category: "keyword_gap" as const,
        evidence: g.gapKeywords.join(", "),
        sourceReferences: [{ type: "competitor", label: g.competitorName }],
        confidence: null,
        estimatedImpact: impact,
        effort,
        priority: priorityFrom(impact, effort),
        recommendedAction: `Create or update content targeting: ${g.gapKeywords.slice(0, 5).join(", ")}${g.gapKeywords.length > 5 ? ", …" : ""}.`,
      };
    });
}

export function fromConversionOpportunities(issues: SiteAuditIssue[]): GrowthOpportunityDraft[] {
  return issues
    .filter((i) => i.severity === "high" || i.severity === "medium")
    .map((issue) => {
      const impact: "low" | "medium" | "high" = issue.severity === "high" ? "high" : "medium";
      const effort: "low" | "medium" | "high" = "low";
      return {
        dedupeKey: `conversion_improvement:${issue.issueType}:${issue.url}`,
        title: `Fix a ${issue.severity}-severity conversion issue on ${issue.url}`,
        description: issue.detail,
        category: "conversion_improvement" as const,
        evidence: `${issue.issueType} — severity: ${issue.severity}`,
        sourceReferences: [{ type: "page", label: issue.url, url: issue.url }],
        confidence: null,
        estimatedImpact: impact,
        effort,
        priority: priorityFrom(impact, effort),
        recommendedAction: `Resolve this ${issue.issueType.replace(/_/g, " ")} finding on ${issue.url}.`,
      };
    });
}

/** Market-research-derived opportunities — currently limited to the two research_types with a direct, honest mapping to an opportunity category; other research_types inform the UI's Market Overview section directly rather than being force-mapped into a speculative opportunity. */
export function fromMarketResearch(findings: MarketResearchFindingInput[]): GrowthOpportunityDraft[] {
  const byTypeAndQuery = new Map<string, MarketResearchFindingInput[]>();
  for (const f of findings) {
    if (f.researchType !== "geographic_markets" && f.researchType !== "emerging_opportunities") continue;
    const key = `${f.researchType}:${f.query}`;
    const list = byTypeAndQuery.get(key) ?? [];
    list.push(f);
    byTypeAndQuery.set(key, list);
  }

  const opportunities: GrowthOpportunityDraft[] = [];
  for (const [key, group] of byTypeAndQuery) {
    const [researchType, query] = key.split(/:(.+)/) as [string, string];
    const sample = group[0];
    const category: OpportunityCategory = researchType === "geographic_markets" ? "geographic_expansion" : "new_use_case";
    opportunities.push({
      dedupeKey: `${category}:${query}`,
      title: researchType === "geographic_markets" ? `Geographic expansion signal: ${query}` : `Emerging opportunity: ${query}`,
      description: sample.title ?? sample.summary.slice(0, 160),
      category,
      evidence: group.map((g) => g.summary).join(" | ").slice(0, 600),
      sourceReferences: group
        .filter((g) => g.sourceUrl)
        .map((g) => ({ type: "research", label: g.title ?? g.sourceUrl!, url: g.sourceUrl })),
      confidence: null,
      estimatedImpact: "medium",
      effort: "medium",
      priority: priorityFrom("medium", "medium"),
      recommendedAction:
        researchType === "geographic_markets"
          ? `Evaluate whether ${query.replace(/^.*market /, "")} is worth a dedicated go-to-market push.`
          : `Investigate this emerging trend for a new positioning angle or use case.`,
    });
  }
  return opportunities;
}
