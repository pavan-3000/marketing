// Pure helpers for the Website Analysis report (MarketIntelligencePage.tsx).
// Kept separate from the component so the honesty-sensitive bits — what
// counts as "limited coverage", what a recommended action list actually
// contains, how keywords are filtered/classified — are easy to unit test
// without rendering anything.
//
// Nothing here invents data: every function is a pure transform of fields
// the growth-analyzer API already returns (see apps/api/src/routes/
// growthAnalyzer.ts / apps/api/src/lib/growthAnalyzer.ts). No per-item
// confidence score or source page is synthesized anywhere in this file.

export interface RecommendedIcpLike {
  industries: string[];
  geographies: string[];
  segments: string[];
  rationale: string;
}

export interface GrowthAnalysisLike {
  status: "completed" | "partial" | "failed";
  pages_crawled: number;
  pages_discovered: number;
  content_gaps: Array<{ competitorName: string; gapKeywords: string[] }>;
  conversion_opportunities: Array<{ severity: "low" | "medium" | "high" }>;
  recommended_icp: RecommendedIcpLike;
}

export interface ExtractedKeywordLike {
  keyword: string;
  frequency: number;
}

/** Real technical-SEO issueType values from apps/api/src/lib/siteAudit.ts — mapped to a readable title, never invented copy about the issue itself. */
const ISSUE_TYPE_TITLES: Record<string, string> = {
  broken_link: "Broken link",
  missing_title: "Missing page title",
  missing_meta_description: "Missing meta description",
  title_too_long: "Page title too long",
  meta_description_too_long: "Meta description too long",
  missing_sitemap: "No sitemap.xml found",
  missing_robots: "No robots.txt found",
};

/** Falls back to a readable version of the raw issueType for any value not in the known list above — never hides an unrecognized issue. */
export function humanizeIssueType(issueType: string): string {
  if (ISSUE_TYPE_TITLES[issueType]) return ISSUE_TYPE_TITLES[issueType];
  return issueType
    .split("_")
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(" ");
}

/**
 * `broken_link` issues from apps/api/src/lib/siteAudit.ts come from two
 * genuinely different real checks, and conflating them is dishonest:
 *  - A non-2xx HTTP response (`detail` = "Returned HTTP {status}." or
 *    "Returned HTTP {status} on GET.") is a real answer from the server —
 *    a confirmed broken link.
 *  - `linkStatus.status === 0` (`detail` = "Request failed (network error,
 *    timeout, or unreachable)."), or a thrown fetch exception (`detail` =
 *    "Could not fetch page content: ...") is a check that could not
 *    complete at all — NOT a confirmed 404/broken link, just inconclusive.
 * This parses the real `detail` text to tell the two apart, extracting the
 * real status code when one was actually returned.
 */
export function brokenLinkStatusCode(detail: string): number | null {
  const match = /Returned HTTP (\d+)/.exec(detail);
  return match ? Number(match[1]) : null;
}

/** True when `detail` shows a real, completed check that could not reach the URL at all (never a confirmed broken link). */
export function isInconclusiveLinkCheck(detail: string): boolean {
  return /^Request failed \(network error/i.test(detail) || /^Could not fetch page content/i.test(detail);
}

/**
 * Honest, per-item title for a technical-SEO issue. For `broken_link`,
 * distinguishes a confirmed broken link (real HTTP status) from a check
 * that genuinely could not complete (network error/timeout) — see
 * `isInconclusiveLinkCheck` above. Every other issueType keeps its plain
 * humanized title; nothing here is guessed from the issueType alone.
 */
export function honestIssueTitle(issueType: string, detail: string): string {
  if (issueType === "broken_link") {
    const status = brokenLinkStatusCode(detail);
    if (status != null) return `Confirmed broken link (HTTP ${status})`;
    if (isInconclusiveLinkCheck(detail)) return "Could not verify this URL (network error/timeout)";
    return humanizeIssueType(issueType);
  }
  return humanizeIssueType(issueType);
}

/** Shape of apps/api/src/lib/siteAudit.ts's SiteAuditIssue, duplicated here only as a structural type guard — never a new backend contract. */
export interface SiteAuditIssueLike {
  issueType: string;
  url: string;
  detail: string;
  severity: "low" | "medium" | "high";
}

/**
 * growth_recommendations rows of recommendation_type 'conversion_opportunity'
 * store their `detail` jsonb column as a raw JSON array of SiteAuditIssue
 * objects (apps/api/src/routes/growthAnalyzer.ts: `JSON.stringify(highSeverityIssues)`),
 * not a `{ description }`-shaped object like every other recommendation
 * type. Rendering that `detail` through a generic "find a description
 * field, else JSON.stringify" text helper previously printed it as a raw
 * `[{"url":...,"detail":...,"severity":...,"issueType":...}]` string
 * instead of real issue cards. This type guard lets the UI detect that
 * specific shape and render each item as a proper card instead.
 */
export function isSiteAuditIssueArray(detail: unknown): detail is SiteAuditIssueLike[] {
  return (
    Array.isArray(detail) &&
    detail.length > 0 &&
    detail.every(
      (item) =>
        !!item &&
        typeof item === "object" &&
        typeof (item as Record<string, unknown>).issueType === "string" &&
        typeof (item as Record<string, unknown>).url === "string" &&
        typeof (item as Record<string, unknown>).detail === "string" &&
        typeof (item as Record<string, unknown>).severity === "string",
    )
  );
}

/**
 * A site crawled at 0 or 1 page(s) genuinely can't support confident
 * products/value-prop/ICP extraction — the UI must say so prominently
 * rather than presenting a thin result as if it were comprehensive.
 */
export function isLimitedCoverage(pagesCrawled: number): boolean {
  return pagesCrawled <= 1;
}

export function limitedCoverageMessage(pagesCrawled: number, pagesDiscovered: number): string {
  if (pagesCrawled === 0) {
    return "No pages were crawled, so no products, value propositions, or ICP signal could be extracted from this site.";
  }
  const discoveredNote =
    pagesDiscovered > 1 ? ` (${pagesDiscovered} page${pagesDiscovered === 1 ? "" : "s"} were discovered, but only 1 could be crawled)` : "";
  return `Only 1 page was crawled${discoveredNote}. Everything below is based on that single page — treat it as a preview, not a full-site analysis.`;
}

/** A keyword/phrase is classified as a "phrase" purely because it contains a space — a real, mechanical fact about the string, not a fabricated category. */
export function isPhraseKeyword(keyword: string): boolean {
  return keyword.trim().includes(" ");
}

/** Simple, honest case-insensitive substring filter — no fabricated product/brand/audience classification is applied since the backend doesn't compute one. */
export function filterKeywords<T extends ExtractedKeywordLike>(keywords: T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return keywords;
  return keywords.filter((k) => k.keyword.toLowerCase().includes(q));
}

export type RecommendedActionTone = "neutral" | "info" | "success" | "warning" | "danger";

export interface RecommendedAction {
  id: string;
  title: string;
  description: string;
  tone: RecommendedActionTone;
  ctaLabel: string;
  /** Which tab this project's own page should switch to for this action — a real existing destination, never an external link that doesn't exist. */
  goTab: "website-analysis" | "competitors" | "keyword-opportunities" | "growth-intelligence-report";
}

/**
 * Builds a short, prioritized action list straight from real fields already
 * on the analysis (+ real counts passed in) — never a generated narrative.
 * Order is priority order: a failed crawl blocks everything else, so it's
 * always first; a high-severity technical issue is more urgent than a
 * content-gap suggestion.
 */
export function buildRecommendedActions(params: {
  analysis: GrowthAnalysisLike;
  /** True once a human has accepted OR explicitly dismissed the ICP suggestion — either way, it's been reviewed and no longer needs a nudge. */
  icpReviewed: boolean;
  trackedCompetitorsCount: number | null;
}): RecommendedAction[] {
  const { analysis, icpReviewed, trackedCompetitorsCount } = params;
  const actions: RecommendedAction[] = [];

  if (analysis.status === "failed") {
    actions.push({
      id: "retry-failed",
      title: "Re-run this analysis",
      description: "The last run couldn't crawl this domain, so nothing else below is based on real data yet.",
      tone: "danger",
      ctaLabel: "Re-run analysis",
      goTab: "website-analysis",
    });
    return actions;
  }

  const highSeverity = analysis.conversion_opportunities.filter((i) => i.severity === "high").length;
  if (highSeverity > 0) {
    actions.push({
      id: "fix-high-severity",
      title: `Fix ${highSeverity} high-severity technical issue${highSeverity === 1 ? "" : "s"}`,
      description: "These were found by the real technical site audit and can block conversions or search indexing.",
      tone: "danger",
      ctaLabel: "View conversion opportunities",
      goTab: "website-analysis",
    });
  }

  const hasIcpSignal =
    analysis.recommended_icp.industries.length > 0 ||
    analysis.recommended_icp.segments.length > 0 ||
    (analysis.recommended_icp.geographies.length > 0 &&
      !analysis.recommended_icp.geographies.every((g) => g.toLowerCase().startsWith("global")));
  if (hasIcpSignal && !icpReviewed) {
    actions.push({
      id: "review-icp",
      title: "Review the suggested ICP",
      description: "A human should confirm this suggestion before it becomes a real ICP profile.",
      tone: "info",
      ctaLabel: "Review ICP suggestion",
      goTab: "website-analysis",
    });
  }

  if (trackedCompetitorsCount === 0) {
    actions.push({
      id: "add-competitors",
      title: "Add competitors to compare against",
      description: "No competitors are tracked yet, so content-gap and keyword-opportunity comparisons have nothing to compare against.",
      tone: "neutral",
      ctaLabel: "Add a competitor",
      goTab: "competitors",
    });
  } else if (trackedCompetitorsCount && trackedCompetitorsCount > 0 && analysis.content_gaps.length === 0) {
    actions.push({
      id: "analyze-competitors",
      title: "Analyze your tracked competitors",
      description: "Competitors are tracked but none have been analyzed yet, so no content-gap comparison is available.",
      tone: "neutral",
      ctaLabel: "Go to competitors",
      goTab: "competitors",
    });
  }

  if (isLimitedCoverage(analysis.pages_crawled)) {
    actions.push({
      id: "limited-coverage",
      title: "Expand site coverage",
      description: "Only one page was crawled. Re-running once a sitemap is reachable gives a fuller picture.",
      tone: "warning",
      ctaLabel: "Re-run analysis",
      goTab: "website-analysis",
    });
  }

  return actions;
}
