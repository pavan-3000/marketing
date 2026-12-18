import type { ExtractedKeyword } from "./keywordExtraction.js";
import type { SnapshotPage } from "./competitorChangeDetection.js";
import { extractPricingSignals, type PricingSignal } from "./positioningInsights.js";
import { extractProductsServices, computeContentGaps, type GrowthAnalysisResult } from "./growthAnalyzer.js";

/**
 * Multi-way "my website vs. my tracked competitors" comparison. Closes a
 * real gap: GET /:id/report (routes/competitors.ts) only ever produces a
 * report for ONE competitor at a time — there is no view that puts the
 * tenant's own site and several competitors side by side.
 *
 * Nothing here is a new extraction: every dimension reuses an existing,
 * already-crawled/already-computed source —
 *  - the project's own latest `growth_analyses` row (../routes/growthAnalyzer.ts)
 *  - each competitor's latest `competitor_snapshots` row + recent
 *    `competitor_changes` rows (../routes/competitors.ts)
 *  - ../lib/positioningInsights.ts's extractPricingSignals (competitor
 *    pricing only — see below)
 *  - ../lib/growthAnalyzer.ts's extractProductsServices (reused, unchanged,
 *    to infer a competitor's "products/services" from its top crawled
 *    keywords) and computeContentGaps (reused, unchanged, for the
 *    per-competitor keyword-gap dimension)
 *
 * Honesty contract — every field below carries a real `source` and
 * `lastUpdatedAt` (the real timestamp of the data it came from, or `null`
 * when not available), and two dimensions are reported as a genuine,
 * explained platform limitation rather than invented or silently dropped:
 *
 *  1. Competitor value propositions: no structured or extracted
 *     value-proposition field exists for a tracked competitor anywhere in
 *     this schema (only the tenant's OWN site gets
 *     growth_analyses.value_propositions, via extractValuePropositions
 *     scanning its own crawled page text). `competitor_snapshots` never
 *     retains that signal. Reported as "not_available" rather than
 *     fabricating one from keywords.
 *  2. The tenant's OWN pricing signals: extractPricingSignals (used for
 *     every competitor below) needs each page's raw extractedText
 *     (SnapshotPage.extractedText, persisted in competitor_snapshots.pages)
 *     to scan for pricing/plan sentences. growth_analyses — the tenant's
 *     own crawl record — never persists that raw per-page text; it only
 *     keeps already-derived fields (extracted_keywords, products_services,
 *     value_propositions, target_audience_signals, recommended_icp,
 *     growth_plan_summary). There is therefore no stored raw text to scan
 *     for the tenant's own site, so this is reported as "not_available"
 *     too — re-crawling the tenant's site here, un-asked, to backfill it
 *     would violate the "never fabricate / never silently add scope"
 *     contract this comparison is built to uphold.
 *
 * Similarly, "recent website changes" has no real data for the tenant's own
 * site (this codebase only crawls/diffs a *competitor's* site over time via
 * POST /:id/crawl + ../lib/competitorChangeDetection.ts — there is no
 * equivalent repeat-crawl/diff pipeline for the tenant's own domain), so
 * that is reported "not_available" for ownSite, and real
 * `competitor_changes` rows (last 30 days) for every competitor.
 */

export type ComparisonSource =
  | "growth_analyses"
  | "competitor_snapshots"
  | "competitor_changes"
  | "not_available";

export interface SourcedField<T> {
  values: T;
  source: ComparisonSource;
  lastUpdatedAt: string | null;
  /** Always present when source is "not_available" (or otherwise worth a caveat) — never silently omitted. */
  note?: string;
}

export interface ComparisonChangeRow {
  id: string;
  changeType: string;
  pageUrl: string;
  diffSummary: string;
  detectedAt: string;
}

export interface OwnSiteComparison {
  domain: string | null;
  analyzedAt: string | null;
  productsServices: SourcedField<string[]>;
  valuePropositions: SourcedField<string[]>;
  pricingSignals: SourcedField<PricingSignal[]>;
  topKeywords: SourcedField<ExtractedKeyword[]>;
  recentChanges: SourcedField<ComparisonChangeRow[]>;
}

export interface CompetitorComparisonEntry {
  competitorId: string;
  name: string;
  domain: string;
  snapshotCrawledAt: string | null;
  productsServices: SourcedField<string[]>;
  valuePropositions: SourcedField<string[]>;
  pricingSignals: SourcedField<PricingSignal[]>;
  topKeywords: SourcedField<ExtractedKeyword[]>;
  recentChanges: SourcedField<ComparisonChangeRow[]>;
}

export interface ComparisonContentGap {
  competitorName: string;
  gapKeywords: string[];
}

export interface ComparisonResult {
  ownSite: OwnSiteComparison;
  competitors: CompetitorComparisonEntry[];
  /** Real keyword gaps per competitor — reuses ../lib/growthAnalyzer.ts's computeContentGaps, not reimplemented here. */
  contentGaps: ComparisonContentGap[];
  /** Deterministic, templated text derived directly from the real data above — never an LLM-written narrative. */
  recommendedActions: string[];
  /** Plain-English list of the real platform limitations surfaced in this response (see file doc comment) — never hidden in a tooltip only. */
  limitations: string[];
}

export interface OwnAnalysisInput {
  domain: string;
  extractedKeywords: ExtractedKeyword[];
  productsServices: string[];
  valuePropositions: string[];
  createdAt: string;
}

export interface CompetitorSnapshotInput {
  competitorId: string;
  name: string;
  domain: string;
  crawledAt: string | null;
  pages: SnapshotPage[] | null;
  extractedKeywords: ExtractedKeyword[] | null;
  recentChanges: ComparisonChangeRow[];
}

const OWN_PRICING_NOT_AVAILABLE_NOTE =
  "Not available: this platform only retains derived fields for your own site's crawl (keywords, products/services, " +
  "value propositions) — the raw page text pricing extraction needs was never stored, so we can't scan it for pricing " +
  "language without re-crawling your site (which this comparison does not do on its own).";

const OWN_CHANGES_NOT_AVAILABLE_NOTE =
  "Not available: this platform only crawls and diffs tracked competitors' sites over time (via \"Analyze website\" on " +
  "each competitor) — there is no equivalent repeat-crawl/diff pipeline for your own site today.";

const COMPETITOR_VALUE_PROPS_NOT_AVAILABLE_NOTE =
  "Not available: there is no structured or extracted value-proposition field for tracked competitors in this " +
  "platform today (only your own site's crawl extracts value propositions).";

const COMPETITOR_PRODUCTS_SERVICES_NOTE =
  "Inferred from this competitor's top crawled-page keywords (term frequency) — competitors don't have a structured " +
  "products/services field like your own site does, so this is a best-effort proxy, not a verified list.";

/** Builds the honest ownSite half of the comparison from the project's latest growth_analyses row (or null if none exists yet). */
export function buildOwnSiteComparison(analysis: OwnAnalysisInput | null): OwnSiteComparison {
  if (!analysis) {
    return {
      domain: null,
      analyzedAt: null,
      productsServices: {
        values: [],
        source: "not_available",
        lastUpdatedAt: null,
        note: "Not available: this project's website has not been analyzed yet — run a website analysis to populate this.",
      },
      valuePropositions: {
        values: [],
        source: "not_available",
        lastUpdatedAt: null,
        note: "Not available: this project's website has not been analyzed yet — run a website analysis to populate this.",
      },
      pricingSignals: { values: [], source: "not_available", lastUpdatedAt: null, note: OWN_PRICING_NOT_AVAILABLE_NOTE },
      topKeywords: {
        values: [],
        source: "not_available",
        lastUpdatedAt: null,
        note: "Not available: this project's website has not been analyzed yet — run a website analysis to populate this.",
      },
      recentChanges: { values: [], source: "not_available", lastUpdatedAt: null, note: OWN_CHANGES_NOT_AVAILABLE_NOTE },
    };
  }

  return {
    domain: analysis.domain,
    analyzedAt: analysis.createdAt,
    productsServices: { values: analysis.productsServices, source: "growth_analyses", lastUpdatedAt: analysis.createdAt },
    valuePropositions: { values: analysis.valuePropositions, source: "growth_analyses", lastUpdatedAt: analysis.createdAt },
    pricingSignals: { values: [], source: "not_available", lastUpdatedAt: null, note: OWN_PRICING_NOT_AVAILABLE_NOTE },
    topKeywords: { values: analysis.extractedKeywords, source: "growth_analyses", lastUpdatedAt: analysis.createdAt },
    recentChanges: { values: [], source: "not_available", lastUpdatedAt: null, note: OWN_CHANGES_NOT_AVAILABLE_NOTE },
  };
}

/** Builds one competitor's half of the comparison from its latest competitor_snapshots row (or null if it's never been crawled) plus its last-30-days competitor_changes rows. */
export function buildCompetitorComparisonEntry(input: CompetitorSnapshotInput): CompetitorComparisonEntry {
  const hasSnapshot = !!input.crawledAt && !!input.extractedKeywords;
  const keywords = input.extractedKeywords ?? [];
  const pages = input.pages ?? [];

  if (!hasSnapshot) {
    const note = `Not available: ${input.name} has not been analyzed yet — use "Analyze website" to crawl it.`;
    return {
      competitorId: input.competitorId,
      name: input.name,
      domain: input.domain,
      snapshotCrawledAt: null,
      productsServices: { values: [], source: "not_available", lastUpdatedAt: null, note },
      valuePropositions: { values: [], source: "not_available", lastUpdatedAt: null, note: COMPETITOR_VALUE_PROPS_NOT_AVAILABLE_NOTE },
      pricingSignals: { values: [], source: "not_available", lastUpdatedAt: null, note },
      topKeywords: { values: [], source: "not_available", lastUpdatedAt: null, note },
      recentChanges: {
        values: input.recentChanges,
        source: input.recentChanges.length > 0 ? "competitor_changes" : "not_available",
        lastUpdatedAt: input.recentChanges[0]?.detectedAt ?? null,
        note: input.recentChanges.length === 0 ? "No changes detected in the last 30 days (or no prior crawl to diff against)." : undefined,
      },
    };
  }

  const pricingSignals = extractPricingSignals(pages);

  return {
    competitorId: input.competitorId,
    name: input.name,
    domain: input.domain,
    snapshotCrawledAt: input.crawledAt,
    productsServices: {
      values: extractProductsServices(keywords),
      source: "competitor_snapshots",
      lastUpdatedAt: input.crawledAt,
      note: COMPETITOR_PRODUCTS_SERVICES_NOTE,
    },
    valuePropositions: { values: [], source: "not_available", lastUpdatedAt: null, note: COMPETITOR_VALUE_PROPS_NOT_AVAILABLE_NOTE },
    pricingSignals: {
      values: pricingSignals,
      source: pricingSignals.length > 0 ? "competitor_snapshots" : "not_available",
      lastUpdatedAt: input.crawledAt,
      note: pricingSignals.length === 0 ? "No pricing/plan language was found in this competitor's crawled pages." : undefined,
    },
    topKeywords: { values: keywords, source: "competitor_snapshots", lastUpdatedAt: input.crawledAt },
    recentChanges: {
      values: input.recentChanges,
      source: input.recentChanges.length > 0 ? "competitor_changes" : "not_available",
      lastUpdatedAt: input.recentChanges[0]?.detectedAt ?? null,
      note: input.recentChanges.length === 0 ? "No changes detected in the last 30 days (or no prior crawl to diff against)." : undefined,
    },
  };
}

/**
 * Deterministic, templated recommended actions — same honesty convention as
 * ../lib/growthAnalyzer.ts's buildGrowthPlanSummary: plain sentences over
 * real counts/values computed above, never an LLM-written narrative.
 */
export function buildRecommendedActions(
  ownSite: OwnSiteComparison,
  competitors: CompetitorComparisonEntry[],
  contentGaps: ComparisonContentGap[],
): string[] {
  const actions: string[] = [];

  if (ownSite.domain === null) {
    actions.push("Your website has not been analyzed yet — run a website analysis first for a real side-by-side comparison.");
  }

  if (competitors.length === 0) {
    actions.push("No competitors are selected for this comparison — add or select at least one tracked competitor.");
  } else {
    const neverAnalyzed = competitors.filter((c) => c.topKeywords.source === "not_available");
    if (neverAnalyzed.length > 0) {
      actions.push(
        `${neverAnalyzed.length} of ${competitors.length} selected competitor(s) have never been analyzed yet (` +
          `${neverAnalyzed.map((c) => c.name).join(", ")}) — analyze their websites for a complete comparison.`,
      );
    }
  }

  for (const gap of contentGaps) {
    if (gap.gapKeywords.length > 0) {
      actions.push(
        `You are missing ${gap.gapKeywords.length} keyword(s) that ${gap.competitorName} uses but your site doesn't: ` +
          `${gap.gapKeywords.slice(0, 8).join(", ")}${gap.gapKeywords.length > 8 ? ", …" : ""}.`,
      );
    }
  }
  if (contentGaps.length === 0 && competitors.some((c) => c.topKeywords.source === "competitor_snapshots") && ownSite.topKeywords.source === "growth_analyses") {
    actions.push("No keyword gaps found — your site's extracted keywords already cover every selected competitor's recurring terms.");
  }

  if (ownSite.pricingSignals.source === "not_available") {
    actions.push("No pricing information could be extracted for your own site yet (see pricingSignals.note for why).");
  }
  const competitorsWithPricing = competitors.filter((c) => c.pricingSignals.source === "competitor_snapshots");
  if (competitorsWithPricing.length > 0) {
    actions.push(
      `Real pricing/plan language was found for ${competitorsWithPricing.length} of ${competitors.length} competitor(s): ` +
        `${competitorsWithPricing.map((c) => c.name).join(", ")} — see their pricingSignals for the verbatim text.`,
    );
  }

  const recentlyChanged = competitors.filter((c) => c.recentChanges.values.length > 0);
  if (recentlyChanged.length > 0) {
    actions.push(
      `${recentlyChanged.length} competitor(s) changed their site in the last 30 days: ` +
        `${recentlyChanged.map((c) => `${c.name} (${c.recentChanges.values.length})`).join(", ")}.`,
    );
  }

  return actions;
}

export function buildComparisonLimitations(): string[] {
  return [
    "Competitor value propositions are not available — no structured or extracted value-proposition field exists for tracked competitors today (only your own site's crawl extracts these).",
    OWN_PRICING_NOT_AVAILABLE_NOTE,
    OWN_CHANGES_NOT_AVAILABLE_NOTE,
    "A competitor's \"products/services\" is inferred from its top crawled-page keywords, not a structured field — treat it as a proxy, not a verified list.",
  ];
}

/** Assembles the full comparison result. Pure function — route handler only fetches rows and hands them here. */
export function buildComparison(
  ownAnalysis: OwnAnalysisInput | null,
  competitorInputs: CompetitorSnapshotInput[],
): ComparisonResult {
  const ownSite = buildOwnSiteComparison(ownAnalysis);
  const competitors = competitorInputs.map(buildCompetitorComparisonEntry);

  const ownKeywords = ownAnalysis?.extractedKeywords ?? [];
  const competitorKeywordSets = competitorInputs
    .filter((c) => c.extractedKeywords !== null)
    .map((c) => ({ competitorName: c.name, keywords: c.extractedKeywords as ExtractedKeyword[] }));
  const contentGaps: ComparisonContentGap[] = ownAnalysis ? computeContentGaps(ownKeywords, competitorKeywordSets) : [];

  const recommendedActions = buildRecommendedActions(ownSite, competitors, contentGaps);
  const limitations = buildComparisonLimitations();

  return { ownSite, competitors, contentGaps, recommendedActions, limitations };
}

// Re-exported purely so route code / tests can reference the same type
// without reaching into growthAnalyzer.ts directly for this one alias.
export type { GrowthAnalysisResult };
