import {
  getCompetitorSearchProviders,
  type NormalizedSearchResult,
  type SearchAttempt,
  type SearchProviderManager,
} from "./searchProviderManager.js";
import { fetchCompetitorPage, Crawl4AINotConfiguredError, Crawl4AIUnreachableError } from "./crawl4aiClient.js";
import { SsrfBlockedError } from "./ssrfGuard.js";
import { stripHtml, extractTitle } from "./htmlText.js";
import { extractKeywords } from "./keywordExtraction.js";
import { extractProductsServices, extractValuePropositions, extractTargetAudienceSignals, recommendIcp } from "./growthAnalyzer.js";
import {
  hostOf,
  isNonCompetitorHost,
  nonBusinessContentReason,
  scoreCandidateRelevance,
  classifyScore,
  RELEVANCE_WEIGHTS,
  type BusinessProfile,
  type CandidateExtraction,
  type Classification,
  type RelevanceScoreResult,
} from "./competitorRelevanceScoring.js";
import { searchCacheKey, getCachedSearchResult, setCachedSearchResult } from "@devlaunch/agent-sdk";
import {
  resolveCompetitorIntelligencePreset,
  type CompetitorIntelligencePresetId,
} from "./competitorIntelligencePresets.js";

/**
 * Competitor auto-discovery (Phase 4b, corrected round: "business-aware
 * query generation + relevance scoring + crawl verification").
 *
 * ROOT CAUSE this round fixes: the previous implementation built search
 * queries by naively templating a single extracted keyword
 * (`"${term}" alternative OR competitor`, term drawn straight from
 * growth_analyses.products_services/extracted_keywords — often a bare
 * single word like "est"/"des"/"service") and accepted any non-blocklisted
 * domain as a "competitor" with zero relevance checking. That produced
 * internship-advice blogs, news articles, and dictionary definitions as
 * "competitors" against a real test run. This file replaces both halves:
 *
 *  1. Query generation now runs off a real, assembled BUSINESS PROFILE
 *     (company name, industry, product/service PHRASES, target-audience
 *     signals, customer segments, geography — see
 *     routes/competitors.ts's /discover handler for exactly which real
 *     columns feed each field), using a small, fixed set of explicit query
 *     TEMPLATES (buildDiscoveryQueries below) — never one query per
 *     keyword. A template is skipped entirely when its required field
 *     isn't actually available; nothing is ever fabricated to fill a
 *     template.
 *
 *  2. Every raw search-result candidate is filtered (host blocklist +
 *     title/snippet content heuristic — ../lib/competitorRelevanceScoring.ts),
 *     then (bounded by MAX_CANDIDATES_TO_CRAWL, cheapest-first) actually
 *     crawled via the EXISTING ../lib/crawl4aiClient.ts, re-extracted with
 *     the EXISTING deterministic extraction helpers
 *     (../lib/growthAnalyzer.ts), and scored against this project's own
 *     business profile with a real, explainable, deterministic weighted
 *     rubric (RELEVANCE_WEIGHTS). See competitorRelevanceScoring.ts's own
 *     doc comment for the full honesty contract — no LLM call anywhere in
 *     this pipeline.
 *
 * Still true from before: when NO search provider at all is configured,
 * this returns `{ configured: false }` with an honest explanation instead
 * of fabricating a candidate list, and this NEVER inserts a `competitors`
 * row itself — candidates are always returned for a human to review/accept
 * via the separate POST /competitors endpoint.
 */

// Performance presets (competitorIntelligencePresets.ts) now own every cap
// this file used to hardcode (query count, candidates-to-crawl,
// verified-relevant count) — see DiscoverCompetitorCandidatesOptions.preset.
// searchResultCache.ts (the same per-process TTL cache every search
// provider adapter already uses) absorbs most of the cost of re-running the
// same discovery multiple times; presets instead bound the cost of a
// single, genuinely new run.

/** Short-TTL dedup for candidate-homepage crawls specifically (search
 * queries are already cache-deduped by searchResultCache.ts via
 * searchProviderManager.ts) — re-running discovery shortly after a prior
 * run (or a second preset run in the same session) reuses the real prior
 * crawl+extraction result for an unchanged domain instead of re-crawling
 * it. Shorter than the search cache's 12h default since a competitor's own
 * site content changes more often than "does this org still appear in
 * search results" — 30 minutes is long enough to absorb an accidental
 * double-click or a quick re-run across presets, short enough that a
 * deliberate later re-run still gets fresh content. */
const CRAWL_CACHE_TTL_MS = 30 * 60 * 1000;
function crawlCacheKey(domain: string): string {
  return searchCacheKey("competitor-crawl", domain);
}

export class CompetitorDiscoveryNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompetitorDiscoveryNotConfiguredError";
  }
}

export type VerificationStatus = "verified" | "unverified" | "failed";

export interface CompetitorCandidate {
  domain: string;
  title: string | null;
  snippet: string | null;
  matchedQuery: string;
  sourceUrl: string | null;
  provider: string;
  relevanceScore: number | null;
  classification: Classification;
  verificationStatus: VerificationStatus;
  reasons: string[];
  extractedDescription: string | null;
  extractedProducts: string[] | null;
}

/** Real, final counts of work actually performed this run — never a time
 * estimate (the spec explicitly asks not to claim a fixed completion time;
 * this reports what WAS done instead of guessing how long it will take). */
export interface CompetitorDiscoveryProgress {
  preset: CompetitorIntelligencePresetId;
  queriesPlanned: number;
  queriesRun: number;
  candidatesFound: number;
  candidatesCrawled: number;
  candidatesSkippedCrawlCap: number;
  pagesCrawled: number;
  keywordsExtracted: number;
}

export interface CompetitorDiscoveryResult {
  configured: boolean;
  message: string;
  queriesRun: string[];
  /** Unambiguous grouping (spec section 3) — every candidate also carries its own `classification` field, so a frontend may instead group a flat list itself if preferred. */
  verifiedRelevant: CompetitorCandidate[];
  unverified: CompetitorCandidate[];
  rejected: CompetitorCandidate[];
  /** Flat convenience array — verifiedRelevant + unverified + rejected, in that order. */
  candidates: CompetitorCandidate[];
  providerAttempts: { query: string; attempts: SearchAttempt[]; providerUsed: string | null }[];
  progress: CompetitorDiscoveryProgress;
}

export interface DiscoverCompetitorCandidatesOptions {
  profile: BusinessProfile;
  /** Domains of competitors already being tracked for this project — excluded as "already known", not re-surfaced as new. */
  excludeDomains?: string[];
  timeoutMs?: number;
  /** Which performance preset bounds this run (quick/balanced/deep) — defaults to 'balanced'. */
  preset?: CompetitorIntelligencePresetId;
  /** Injectable for tests — bypasses env-based provider resolution entirely when supplied. */
  manager?: SearchProviderManager;
  /** Injectable for tests — bypasses the real Crawl4AI HTTP client. */
  fetchPage?: typeof fetchCompetitorPage;
  /** Called after each real search query completes — real forward-progress
   * signal a caller can use to bump a liveness/heartbeat column (see
   * routes/competitors.ts's runCompetitorDiscoveryInBackground), never a
   * timer-based tick. */
  onQueryComplete?: () => void | Promise<void>;
}

/** Runs async tasks with a bounded concurrency (same small helper pattern
 * as growthAnalyzer.ts/siteAudit.ts — duplicated locally rather than
 * exporting an internal from either, same established convention). Keeps
 * crawling several candidates at once (preset.crawlConcurrency) instead of
 * one at a time, directly reducing wall-clock wait time, while still
 * bounding how many concurrent Crawl4AI/network requests are in flight. */
async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIndex = 0;
  async function worker(): Promise<void> {
    while (true) {
      const i = nextIndex++;
      if (i >= items.length) return;
      results[i] = await fn(items[i]);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

interface QueryTemplate {
  type: string;
  query: string;
}

/**
 * Builds business-aware query templates, skipping any whose required real
 * field isn't available on this profile. Never fabricates a fake industry/
 * geography/company name/product phrase to fill a template — every query
 * below is built ONLY from real values this profile's own arrays actually
 * contain, and the function iterates those arrays (not just their first
 * entry) so a richer profile naturally supports more real queries, up to
 * Deep Research's 10-15 cap, without ever inventing a new one. The MAX_
 * QUERIES-equivalent cap (preset.maxQueries) is applied by the caller
 * (discoverCompetitorCandidates), not here, so this function's own output
 * stays a direct, uncapped reflection of "what does this profile actually
 * support" for callers/tests that care about that distinction.
 */
export function buildDiscoveryQueries(profile: BusinessProfile): QueryTemplate[] {
  const queries: QueryTemplate[] = [];
  const seen = new Set<string>();
  function push(type: string, query: string): void {
    const key = query.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    queries.push({ type, query });
  }

  const phrases = profile.productsServices.map((t) => t.trim()).filter((t) => t.length >= 3);
  const primaryTerm = phrases.find((t) => t.includes(" ")) ?? phrases[0] ?? null;
  const secondaryTerm = phrases.find((t) => t !== primaryTerm && (t.includes(" ") || phrases.length === 1)) ?? phrases[1] ?? null;

  if (primaryTerm) push("direct_competitors", `"${primaryTerm}" competitors`);
  if (secondaryTerm ?? primaryTerm) push("similar_products_services", `"${secondaryTerm ?? primaryTerm}" alternative OR competitor`);
  if (profile.companyName) {
    push("alternative_solutions", `alternatives to ${profile.companyName}`);
    push("direct_rivalry", `who competes with ${profile.companyName}`);
  }
  for (const audience of profile.targetAudienceSignals) {
    push("same_audience_companies", `companies serving ${audience}`);
  }
  for (const geography of profile.geographies) {
    if (profile.industry) push("same_geography_competitors", `${profile.industry} companies in ${geography}`);
  }
  if (profile.industry) {
    push("recognized_industry_players", `top ${profile.industry} companies`);
    push("industry_market_leaders", `${profile.industry} market leaders`);
  }
  // One additional real, per-phrase query for every remaining product/
  // service phrase beyond the primary/secondary ones already used above —
  // this is what lets a profile with several distinct real offerings reach
  // Deep Research's higher query count honestly, rather than inventing
  // unrelated templates.
  for (const phrase of phrases) {
    if (phrase === primaryTerm || phrase === secondaryTerm) continue;
    push("additional_product_competitors", `"${phrase}" competitors`);
  }
  for (const segment of profile.segments) {
    push("same_segment_companies", `best ${segment} companies`);
  }

  return queries;
}

interface RawCandidate {
  host: string;
  title: string | null;
  snippet: string | null;
  matchedQuery: string;
  sourceUrl: string | null;
  provider: string;
}

/** Cheap, pre-crawl keyword-overlap score used only to rank which raw candidates are worth spending a real crawl on (not the real relevance score). */
function preFilterScore(profile: BusinessProfile, candidate: RawCandidate): number {
  const text = `${candidate.title ?? ""} ${candidate.snippet ?? ""}`.toLowerCase();
  const terms = [...profile.productsServices, ...profile.targetAudienceSignals, profile.industry ?? ""].filter(Boolean);
  let score = 0;
  for (const term of terms) {
    if (term.length >= 3 && text.includes(term.toLowerCase())) score += 1;
  }
  return score;
}

function emptyExtraction(): CandidateExtraction {
  return { combinedText: "", productsServices: [], valuePropositions: [], audienceSignals: [], industries: [], geographies: [], segments: [] };
}

/** Crawls a single candidate homepage and re-runs it through the EXISTING deterministic extraction pipeline (growthAnalyzer.ts) — never a parallel extraction implementation. Dedup: a domain already crawled within CRAWL_CACHE_TTL_MS (this run or a recent prior one) reuses that real result instead of crawling again. */
async function crawlAndExtract(
  domain: string,
  fetchPage: typeof fetchCompetitorPage,
): Promise<{ ok: true; extraction: CandidateExtraction } | { ok: false; error: string }> {
  const cacheKey = crawlCacheKey(domain);
  const cached = getCachedSearchResult<{ ok: true; extraction: CandidateExtraction } | { ok: false; error: string }>(cacheKey);
  if (cached) return cached;

  const result = await crawlAndExtractUncached(domain, fetchPage);
  setCachedSearchResult(cacheKey, result, CRAWL_CACHE_TTL_MS);
  return result;
}

async function crawlAndExtractUncached(
  domain: string,
  fetchPage: typeof fetchCompetitorPage,
): Promise<{ ok: true; extraction: CandidateExtraction } | { ok: false; error: string }> {
  const url = `https://${domain}`;
  try {
    const fetched = await fetchPage(url);
    if (fetched.statusCode >= 400 || !fetched.html) {
      return { ok: false, error: `Candidate homepage returned HTTP ${fetched.statusCode} or no content.` };
    }
    const extractedText = stripHtml(fetched.html);
    if (!extractedText || extractedText.trim().length === 0) {
      return { ok: false, error: "Candidate homepage returned no extractable text content." };
    }
    const keywords = extractKeywords(extractedText, 40);
    const productsServices = extractProductsServices(keywords);
    const valuePropositions = extractValuePropositions([{ url, title: fetched.title ?? extractTitle(fetched.html), extractedText }]);
    const audienceSignals = extractTargetAudienceSignals(extractedText);
    const icp = recommendIcp(extractedText, keywords, audienceSignals);
    return {
      ok: true,
      extraction: {
        combinedText: extractedText,
        productsServices,
        valuePropositions,
        audienceSignals,
        industries: icp.industries,
        geographies: icp.geographies,
        segments: icp.segments,
      },
    };
  } catch (err) {
    if (err instanceof Crawl4AINotConfiguredError) return { ok: false, error: err.message };
    if (err instanceof Crawl4AIUnreachableError) return { ok: false, error: err.message };
    if (err instanceof SsrfBlockedError) return { ok: false, error: err.message };
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function extractedDescriptionOf(extraction: CandidateExtraction): string | null {
  if (extraction.valuePropositions.length > 0) return extraction.valuePropositions[0];
  const firstSentence = extraction.combinedText.split(/(?<=[.!?])\s+/).map((s) => s.trim()).find((s) => s.length >= 20);
  return firstSentence ?? null;
}

/**
 * Runs real web searches (via the pluggable Search Provider Manager, when at
 * least one provider is configured) against THIS project's real assembled
 * business profile, crawl-verifies and relevance-scores each surviving raw
 * candidate, and returns a capped, grouped (verified-relevant / unverified /
 * rejected) candidate list. Returns `configured: false` with an honest
 * message — never a fabricated candidate list — when no provider at all is
 * configured.
 */
export async function discoverCompetitorCandidates(
  options: DiscoverCompetitorCandidatesOptions,
): Promise<CompetitorDiscoveryResult> {
  const manager = options.manager ?? getCompetitorSearchProviders();
  const fetchPage = options.fetchPage ?? fetchCompetitorPage;
  const anyConfigured = manager.statuses().some((s) => s.status !== "not_configured");
  const preset = resolveCompetitorIntelligencePreset(options.preset);

  const emptyProgress = (queriesPlanned = 0): CompetitorDiscoveryProgress => ({
    preset: preset.id,
    queriesPlanned,
    queriesRun: 0,
    candidatesFound: 0,
    candidatesCrawled: 0,
    candidatesSkippedCrawlCap: 0,
    pagesCrawled: 0,
    keywordsExtracted: 0,
  });

  const empty = (overrides: Partial<CompetitorDiscoveryResult>): CompetitorDiscoveryResult => ({
    configured: true,
    message: "",
    queriesRun: [],
    verifiedRelevant: [],
    unverified: [],
    rejected: [],
    candidates: [],
    providerAttempts: [],
    progress: emptyProgress(),
    ...overrides,
  });

  if (!anyConfigured) {
    return empty({
      configured: false,
      message:
        "Competitor auto-discovery requires at least one configured search provider (TAVILY_API_KEY, " +
        "SEARXNG_BASE_URL, EXA_API_KEY, or the legacy SERPAPI_API_KEY) — none is configured in this environment. " +
        "Set one of these to enable real search-based discovery; until then, add competitors manually below. We " +
        "will not guess or fabricate competitor names/domains.",
    });
  }

  const profile = options.profile;
  const ownHost = hostOf(profile.domain);
  const excluded = new Set((options.excludeDomains ?? []).map((d) => hostOf(d)).filter((h): h is string => h !== null));
  if (ownHost) excluded.add(ownHost);

  // Preset-driven cap applied here, not inside buildDiscoveryQueries itself
  // (see that function's own doc comment) — at most preset.maxQueries of the
  // profile's genuinely-supported templates are actually run per discovery.
  const allSupportedQueries = buildDiscoveryQueries(profile);
  const queries = allSupportedQueries.slice(0, preset.maxQueries);
  if (queries.length === 0) {
    return empty({
      message:
        "No usable business-context signal was available from this project's own extracted keywords/products/ICP — " +
        "run a growth analysis on this project's site first (POST .../growth-analyses/analyze) so there is real " +
        "data to build discovery queries from.",
      progress: emptyProgress(0),
    });
  }

  const seenHosts = new Set<string>(excluded);
  const rawCandidates: RawCandidate[] = [];
  const queriesRun: string[] = [];
  const providerAttempts: CompetitorDiscoveryResult["providerAttempts"] = [];

  for (const { query } of queries) {
    queriesRun.push(query);
    const { results, providerUsed, attempts } = await manager.search(query, {
      maxResults: preset.maxResultsPerQuery,
      timeoutMs: options.timeoutMs,
    });
    providerAttempts.push({ query, attempts, providerUsed });
    collectRawCandidates(results, query, seenHosts, rawCandidates);
    if (options.onQueryComplete) await options.onQueryComplete();

    // "Return the first available valid results without waiting for every
    // possible source to finish" — once enough raw candidates have
    // survived dedup to fill this preset's crawl cap, further queries are
    // very unlikely to change the outcome (only the top
    // preset.maxCandidatesToCrawl-by-score survivors get crawled anyway,
    // see below), so stop issuing more search queries rather than running
    // every planned query regardless of how much has already been found.
    if (rawCandidates.length >= preset.maxCandidatesToCrawl) break;
  }

  // Step 1: pre-crawl content filtering — reject known non-business hosts
  // and obvious non-business title/snippet patterns before spending a crawl
  // on them.
  const rejected: CompetitorCandidate[] = [];
  const survivors: RawCandidate[] = [];
  for (const candidate of rawCandidates) {
    if (isNonCompetitorHost(candidate.host)) {
      rejected.push(toRejectedCandidate(candidate, "Host matched a known non-business domain pattern."));
      continue;
    }
    const contentReason = nonBusinessContentReason(candidate.title, candidate.snippet);
    if (contentReason) {
      rejected.push(toRejectedCandidate(candidate, `Title/snippet matched a non-business content pattern (${contentReason}).`));
      continue;
    }
    survivors.push(candidate);
  }

  // Crawling is expensive — only the top preset.maxCandidatesToCrawl
  // survivors (by cheap title/snippet keyword overlap against the profile)
  // get a real crawl, and those run with bounded concurrency
  // (preset.crawlConcurrency) rather than one at a time, directly cutting
  // wall-clock wait time without raising how many concurrent Crawl4AI
  // requests are in flight.
  const toCrawl = survivors
    .map((c) => ({ c, score: preFilterScore(profile, c) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, preset.maxCandidatesToCrawl)
    .map((x) => x.c);
  const skippedWithoutCrawl = survivors.filter((c) => !toCrawl.includes(c));

  const unverified: CompetitorCandidate[] = skippedWithoutCrawl.map((c) =>
    toUnverifiedCandidate(c, "Not crawled this run (raw-candidate crawl cap reached for this preset) — no relevance score computed."),
  );
  let pagesCrawled = 0;
  let keywordsExtracted = 0;

  const crawlResults = await mapWithConcurrency(toCrawl, preset.crawlConcurrency, async (raw) => {
    const result = await crawlAndExtract(raw.host, fetchPage);
    return { raw, result };
  });

  const scored: Array<{ candidate: CompetitorCandidate; score: number }> = [];
  for (const { raw, result } of crawlResults) {
    if (!result.ok) {
      unverified.push(toUnverifiedCandidate(raw, `Could not verify — crawl failed: ${result.error}`));
      continue;
    }
    pagesCrawled += 1;
    keywordsExtracted += result.extraction.productsServices.length;
    const relevance: RelevanceScoreResult = scoreCandidateRelevance(profile, result.extraction);
    const classification = classifyScore(relevance.score);
    const built: CompetitorCandidate = {
      domain: raw.host,
      title: raw.title,
      snippet: raw.snippet,
      matchedQuery: raw.matchedQuery,
      sourceUrl: raw.sourceUrl,
      provider: raw.provider,
      relevanceScore: relevance.score,
      classification,
      verificationStatus: "verified",
      reasons: relevance.reasons,
      extractedDescription: extractedDescriptionOf(result.extraction),
      extractedProducts: result.extraction.productsServices.slice(0, 10),
    };
    if (classification === "rejected") {
      rejected.push(built);
    } else {
      scored.push({ candidate: built, score: relevance.score });
    }
  }

  // "Accuracy over quantity": cap the verified-relevant list, keeping the
  // highest-scoring candidates rather than returning everything that
  // cleared the threshold.
  const verifiedRelevant = scored
    .sort((a, b) => b.score - a.score)
    .slice(0, preset.maxVerifiedRelevant)
    .map((x) => x.candidate);
  const trimmedOverflow = scored.slice(preset.maxVerifiedRelevant).map((x) => x.candidate);
  // Candidates that scored "possible"/"strong" but were trimmed purely for
  // the result-count cap are still real, verified, relevant candidates —
  // keep them visible as unverified-for-now rather than silently dropping
  // them (never fabricate scarcity, never hide real data).
  for (const extra of trimmedOverflow) unverified.push({ ...extra, verificationStatus: "verified" });

  const candidates = [...verifiedRelevant, ...unverified, ...rejected];
  const progress: CompetitorDiscoveryProgress = {
    preset: preset.id,
    queriesPlanned: Math.min(allSupportedQueries.length, preset.maxQueries),
    queriesRun: queriesRun.length,
    candidatesFound: rawCandidates.length,
    candidatesCrawled: toCrawl.length,
    candidatesSkippedCrawlCap: skippedWithoutCrawl.length,
    pagesCrawled,
    keywordsExtracted,
  };

  const message =
    verifiedRelevant.length > 0
      ? `Found ${verifiedRelevant.length} verified, relevant candidate competitor(s) from real search results and crawl ` +
        `verification across ${queriesRun.length} quer${queriesRun.length === 1 ? "y" : "ies"} — review before adding any of them.`
      : rawCandidates.length === 0
        ? "The search ran, but no new candidate domains were found (all results were either already-tracked " +
          "competitors, this tenant's own domain, or non-business hosts)."
        : "The search ran and candidates were crawled, but none scored as a relevant competitor against this " +
          "project's own business profile — see the unverified/rejected lists for what was found and why.";

  return {
    configured: true,
    message,
    queriesRun,
    verifiedRelevant,
    unverified,
    rejected,
    candidates,
    providerAttempts,
    progress,
  };
}

function collectRawCandidates(
  results: NormalizedSearchResult[],
  query: string,
  seenHosts: Set<string>,
  out: RawCandidate[],
): void {
  for (const result of results) {
    const host = hostOf(result.url);
    if (!host || seenHosts.has(host)) continue;
    seenHosts.add(host);
    out.push({
      host,
      title: result.title || null,
      snippet: result.snippet || null,
      matchedQuery: query,
      sourceUrl: result.url || null,
      provider: result.provider,
    });
  }
}

function toRejectedCandidate(raw: RawCandidate, reason: string): CompetitorCandidate {
  return {
    domain: raw.host,
    title: raw.title,
    snippet: raw.snippet,
    matchedQuery: raw.matchedQuery,
    sourceUrl: raw.sourceUrl,
    provider: raw.provider,
    relevanceScore: null,
    classification: "rejected",
    verificationStatus: "unverified",
    reasons: [reason],
    extractedDescription: null,
    extractedProducts: null,
  };
}

function toUnverifiedCandidate(raw: RawCandidate, reason: string): CompetitorCandidate {
  return {
    domain: raw.host,
    title: raw.title,
    snippet: raw.snippet,
    matchedQuery: raw.matchedQuery,
    sourceUrl: raw.sourceUrl,
    provider: raw.provider,
    relevanceScore: null,
    classification: "unverified",
    verificationStatus: "unverified",
    reasons: [reason],
    extractedDescription: null,
    extractedProducts: null,
  };
}

export { RELEVANCE_WEIGHTS };
export type { BusinessProfile };
