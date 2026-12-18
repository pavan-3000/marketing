/**
 * Competitor-candidate relevance scoring (competitor auto-discovery
 * accuracy fix). Replaces the previous "any non-blocklisted domain that
 * showed up in a single-keyword search is a candidate" behavior with a
 * real, deterministic, explainable comparison between a crawled candidate
 * site and THIS project's own real business profile (see
 * ../lib/competitorDiscoveryProvider.ts for how that profile is assembled
 * from project_profiles / icp_profiles / growth_analyses).
 *
 * Honesty contract: every sub-score below is plain term/phrase-overlap
 * arithmetic over real extracted text — no LLM call, no ML model, nothing
 * probabilistic. A sub-score of 0 because a field (industry, geography,
 * audience signal) simply isn't on file yet is reported as "no evidence",
 * not fabricated. RELEVANCE_WEIGHTS is exported so the weighting is a
 * named, tunable constant rather than buried inline.
 *
 * Two independent, pre-crawl content filters also live here (spec step 1):
 * an extended non-business-host blocklist and a title/snippet pattern
 * heuristic for obviously non-business content (job postings, listicles,
 * forum threads, dictionary definitions) — domain-blocklisting alone can't
 * catch a legitimate business's content slipping onto a non-business
 * domain pattern, and vice versa a well-known non-business domain can be
 * rejected before ever spending a crawl on it.
 */

// ---------------------------------------------------------------------------
// Pre-crawl content filtering (spec step 1)
// ---------------------------------------------------------------------------

/**
 * Hosts that routinely show up in business-adjacent searches but are never
 * themselves a business competitor: review aggregators, social networks,
 * reference/encyclopedia sites, job boards, forums, and major news
 * outlets. Kept as a documented, bounded list (not exhaustive by design —
 * the title/snippet heuristic below is the second line of defense) rather
 * than an opaque giant blocklist.
 */
export const NON_COMPETITOR_HOSTS = new Set([
  // Reference / encyclopedia
  "wikipedia.org",
  "wiktionary.org",
  "fandom.com",
  "dictionary.com",
  "merriam-webster.com",
  "thesaurus.com",
  "britannica.com",
  // Social / video / forums
  "youtube.com",
  "linkedin.com",
  "facebook.com",
  "twitter.com",
  "x.com",
  "instagram.com",
  "reddit.com",
  "quora.com",
  "pinterest.com",
  "tiktok.com",
  "stackoverflow.com",
  "stackexchange.com",
  "medium.com",
  "github.com",
  // Review / listing aggregators
  "g2.com",
  "capterra.com",
  "trustpilot.com",
  "trustradius.com",
  "producthunt.com",
  "crunchbase.com",
  "tracxn.com",
  "rocketreach.co",
  "yelp.com",
  "bbb.org",
  // Job boards / career sites
  "indeed.com",
  "glassdoor.com",
  "monster.com",
  "ziprecruiter.com",
  "careerbuilder.com",
  "simplyhired.com",
  "ashbyhq.com",
  "greenhouse.io",
  "lever.co",
  "workday.com",
  // Marketplaces / platforms that aren't "a competitor"
  "amazon.com",
  "google.com",
  "apple.com",
  "play.google.com",
  "etsy.com",
  // Major news / media outlets
  "nytimes.com",
  "cnn.com",
  "bbc.com",
  "bbc.co.uk",
  "forbes.com",
  "techcrunch.com",
  "businessinsider.com",
  "theguardian.com",
  "reuters.com",
  "bloomberg.com",
  "wsj.com",
  "washingtonpost.com",
  "usatoday.com",
]);

export function hostOf(value: string | undefined | null): string | null {
  if (!value) return null;
  try {
    const url = value.includes("://") ? new URL(value) : new URL(`https://${value}`);
    return url.hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return null;
  }
}

export function isNonCompetitorHost(host: string): boolean {
  for (const blocked of NON_COMPETITOR_HOSTS) {
    if (host === blocked || host.endsWith(`.${blocked}`)) return true;
  }
  return false;
}

/**
 * Title/snippet content heuristics for obviously-non-business results that
 * a domain blocklist can't catch (e.g. a legitimate company's own
 * `/blog/how-to-...` post, or a listicle hosted on an otherwise-unknown
 * domain). Each pattern is a small, documented regex over the lowercased
 * title+snippet — never a classifier, just string matching on real,
 * commonly-seen phrasing.
 */
/**
 * Deliberately does NOT include a "how-to / listicle" or "news / editorial"
 * pattern: query types 3 ("alternative solutions") and 6 ("recognized
 * companies in the same industry") are DESIGNED to surface "Top N
 * alternatives to X" / "X vs Y" roundup content — that is exactly how real
 * competitor names surface in search results, including a company's own
 * self-published comparison page on ITS OWN domain (e.g. a real competitor
 * publishing "Top 10 CRM Alternatives" that names itself). Rejecting a
 * candidate for merely LOOKING like a listicle discarded real competitors
 * (verified live: creatio.com and zendesk.com, both genuine CRM/CS
 * software companies, were being rejected pre-crawl purely because the
 * matched snippet contained "top N" phrasing) before they ever got a
 * chance to be crawled and scored on their own homepage's real content.
 * Known listicle-hosting aggregator domains (G2, Capterra, TrustRadius,
 * ProductHunt, Crunchbase, etc.) are still caught by the host blocklist
 * above, not by this heuristic — this list is reserved for content signals
 * that are non-business regardless of which query type surfaced them.
 */
const NON_BUSINESS_CONTENT_PATTERNS: Array<{ label: string; re: RegExp }> = [
  {
    label: "job posting",
    re: /\b(job opening|now hiring|apply now|job description|salary range|we are hiring|hiring now|job alert|job id:|years of experience required)\b/,
  },
  {
    label: "how-to / tips listicle",
    re: /^(how to\b|\d+\s+(ways|tips|reasons)\b)|\b\d+\s+(ways|tips)\b/,
  },
  {
    label: "forum thread",
    re: /\b(posted by u\/|r\/\w+|reply from|comments?\s*\(\d+\)|forum thread|discussion thread)\b/,
  },
  {
    label: "dictionary / definition",
    re: /\b(definition of|meaning of|what does .* mean|synonyms for|how to pronounce)\b/,
  },
];

/**
 * A "top N" / "best N" title is ambiguous on its own: "10 Best CRM Tips" is
 * generic how-to advice (non-business), but "Top 10 CRM Alternatives to
 * Creatio" or "Best Zendesk Competitors" names real competing businesses —
 * exactly the content query types 3/6 are designed to surface. Only the
 * "ways/tips/reasons" phrasing (always advice content) is treated as an
 * unconditional non-business signal above; a bare "top N best X" is only
 * rejected when it does NOT also contain alternative/competitor/vs-style
 * language, so a genuine competitor roundup still reaches the crawl/score
 * step (verified live: creatio.com and zendesk.com were being discarded
 * pre-crawl before this distinction was added).
 */
const COMPETITOR_NAMING_HINT = /\b(alternative|alternatives|competitor|competitors|vs\.?|versus|compare|comparison)\b/;
const BEST_N_PATTERN = /\btop\s+\d+\b|\b\d+\s+best\b/;

export function nonBusinessContentReason(title: string | null, snippet: string | null): string | null {
  const text = `${title ?? ""} ${snippet ?? ""}`.toLowerCase().trim();
  if (!text) return null;
  if (BEST_N_PATTERN.test(text) && !COMPETITOR_NAMING_HINT.test(text)) return "how-to / tips listicle";
  for (const pattern of NON_BUSINESS_CONTENT_PATTERNS) {
    if (pattern.re.test(text)) return pattern.label;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Business profile + candidate extraction shapes
// ---------------------------------------------------------------------------

/** Real business context assembled for THIS project — see competitorDiscoveryProvider.ts's doc comment for exactly which real columns each field is drawn from. Every field is optional/empty-array except domain: a field that simply isn't on file yet stays empty, never fabricated. */
export interface BusinessProfile {
  domain: string;
  companyName: string | null;
  industry: string | null;
  productsServices: string[];
  valuePropositions: string[];
  targetAudienceSignals: string[];
  geographies: string[];
  segments: string[];
}

/** Real, deterministically-extracted signal about a crawled candidate's homepage — produced by running the EXISTING growthAnalyzer.ts/keywordExtraction.ts extraction helpers over the candidate's own crawled text (see competitorDiscoveryProvider.ts). */
export interface CandidateExtraction {
  combinedText: string;
  productsServices: string[];
  valuePropositions: string[];
  audienceSignals: string[];
  industries: string[];
  geographies: string[];
  segments: string[];
}

// ---------------------------------------------------------------------------
// Scoring rubric (spec section 2.3) — a named, exported, tunable constant
// ---------------------------------------------------------------------------

export const RELEVANCE_WEIGHTS = {
  productServiceSimilarity: 0.35,
  industrySimilarity: 0.25,
  targetAudienceSimilarity: 0.2,
  customerProblemSimilarity: 0.1,
  geographicOverlap: 0.1,
} as const;

export interface SubScore {
  score: number; // 0-100
  reason: string;
}

export interface RelevanceScoreResult {
  score: number; // 0-100 weighted total, rounded
  subScores: {
    productServiceSimilarity: SubScore;
    industrySimilarity: SubScore;
    targetAudienceSimilarity: SubScore;
    customerProblemSimilarity: SubScore;
    geographicOverlap: SubScore;
  };
  reasons: string[];
}

export type Classification = "strong" | "possible" | "rejected" | "unverified";

export function classifyScore(score: number): Classification {
  if (score >= 80) return "strong";
  if (score >= 60) return "possible";
  return "rejected";
}

// ---------------------------------------------------------------------------
// Term/phrase overlap helpers
// ---------------------------------------------------------------------------

const WORD_RE = /[a-z][a-z0-9'-]{2,}/g;

function wordsOf(value: string): Set<string> {
  return new Set((value.toLowerCase().match(WORD_RE) ?? []).filter((w) => w.length >= 3));
}

function wordSetOfAll(values: string[]): Set<string> {
  const all = new Set<string>();
  for (const v of values) for (const w of wordsOf(v)) all.add(w);
  return all;
}

/** Jaccard-style overlap ratio (0-1) between two word sets, plus the actual overlapping terms (for an explainable reason string). */
function overlapRatio(a: Set<string>, b: Set<string>): { ratio: number; overlap: string[] } {
  if (a.size === 0 || b.size === 0) return { ratio: 0, overlap: [] };
  const overlap: string[] = [];
  for (const w of a) if (b.has(w)) overlap.push(w);
  const union = new Set([...a, ...b]).size;
  return { ratio: union === 0 ? 0 : overlap.length / union, overlap };
}

/** Phrase-level containment: how many of `phrases` appear (as a whole phrase, case-insensitively) inside `haystack`. */
function phraseContainment(phrases: string[], haystack: string): string[] {
  const lower = haystack.toLowerCase();
  return phrases.filter((p) => p.trim().length >= 3 && lower.includes(p.trim().toLowerCase()));
}

// ---------------------------------------------------------------------------
// Sub-scores
// ---------------------------------------------------------------------------

function scoreProductService(profile: BusinessProfile, candidate: CandidateExtraction): SubScore {
  if (profile.productsServices.length === 0) {
    return { score: 0, reason: "No product/service terms on file for this project yet to compare against." };
  }
  const directMatches = phraseContainment(profile.productsServices, candidate.combinedText);
  const { ratio, overlap } = overlapRatio(
    wordSetOfAll(profile.productsServices),
    wordSetOfAll(candidate.productsServices.concat(candidate.combinedText.length < 20000 ? [candidate.combinedText] : [])),
  );
  const score = Math.round(Math.max(directMatches.length > 0 ? 60 : 0, ratio * 100));
  const terms = directMatches.length > 0 ? directMatches : overlap.slice(0, 5);
  return terms.length > 0
    ? { score: Math.min(100, score), reason: `Matches your product/service terms: ${terms.slice(0, 5).join(", ")}.` }
    : { score: 0, reason: "No overlap found with your product/service terms." };
}

function scoreIndustry(profile: BusinessProfile, candidate: CandidateExtraction): SubScore {
  if (!profile.industry) {
    return { score: 0, reason: "No industry on file for this project yet to compare against." };
  }
  const industryWords = wordsOf(profile.industry);
  if (industryWords.size === 0) {
    return { score: 0, reason: "No industry on file for this project yet to compare against." };
  }
  // Direct: candidate's own deterministically-recommended industry labels (from recommendIcp) share a word.
  const candidateIndustryWords = wordSetOfAll(candidate.industries);
  const { ratio: directRatio, overlap: directOverlap } = overlapRatio(industryWords, candidateIndustryWords);
  if (directOverlap.length > 0) {
    return { score: Math.round(Math.max(70, directRatio * 100)), reason: `Matches your industry "${profile.industry}".` };
  }
  // Fallback: industry keyword(s) appear directly in the candidate's crawled text.
  const textWords = wordsOf(candidate.combinedText.slice(0, 20000));
  const { ratio, overlap } = overlapRatio(industryWords, textWords);
  return overlap.length > 0
    ? { score: Math.round(Math.min(100, Math.max(50, ratio * 300))), reason: `Matches your industry "${profile.industry}".` }
    : { score: 0, reason: `No industry overlap found with "${profile.industry}".` };
}

function scoreAudience(profile: BusinessProfile, candidate: CandidateExtraction): SubScore {
  if (profile.targetAudienceSignals.length === 0) {
    return { score: 0, reason: "No target-audience signals on file for this project yet to compare against." };
  }
  const directMatches = phraseContainment(profile.targetAudienceSignals, candidate.combinedText);
  const { ratio, overlap } = overlapRatio(
    wordSetOfAll(profile.targetAudienceSignals),
    wordSetOfAll(candidate.audienceSignals),
  );
  const terms = directMatches.length > 0 ? directMatches : overlap;
  const score = Math.round(Math.max(directMatches.length > 0 ? 70 : 0, ratio * 100));
  return terms.length > 0
    ? { score: Math.min(100, score), reason: `Shares your target-audience signal(s): ${terms.slice(0, 5).join(", ")}.` }
    : { score: 0, reason: "No target-audience overlap found." };
}

function scoreCustomerProblem(profile: BusinessProfile, candidate: CandidateExtraction): SubScore {
  if (profile.valuePropositions.length === 0) {
    return { score: 0, reason: "No value-proposition/customer-problem language on file for this project yet." };
  }
  const { ratio, overlap } = overlapRatio(
    wordSetOfAll(profile.valuePropositions),
    wordSetOfAll(candidate.valuePropositions.length > 0 ? candidate.valuePropositions : [candidate.combinedText.slice(0, 2000)]),
  );
  return overlap.length > 0
    ? { score: Math.round(Math.min(100, ratio * 150)), reason: `Shares customer-problem language: ${overlap.slice(0, 5).join(", ")}.` }
    : { score: 0, reason: "No shared customer-problem language found." };
}

function scoreGeography(profile: BusinessProfile, candidate: CandidateExtraction): SubScore {
  if (profile.geographies.length === 0) {
    return { score: 0, reason: "No geography on file for this project yet to compare against." };
  }
  const direct = phraseContainment(profile.geographies, candidate.combinedText);
  const fromIcp = profile.geographies.filter((g) =>
    candidate.geographies.some((cg) => cg.toLowerCase() === g.toLowerCase()),
  );
  const matched = Array.from(new Set([...direct, ...fromIcp]));
  return matched.length > 0
    ? { score: Math.round(Math.min(100, (matched.length / profile.geographies.length) * 100)), reason: `Geographic overlap: ${matched.join(", ")}.` }
    : { score: 0, reason: "No geography overlap found." };
}

/**
 * Scores a crawled candidate against this project's real business profile
 * using the exact weighted rubric (RELEVANCE_WEIGHTS). Deterministic, no
 * LLM/ML — see file doc comment.
 */
export function scoreCandidateRelevance(profile: BusinessProfile, candidate: CandidateExtraction): RelevanceScoreResult {
  const productServiceSimilarity = scoreProductService(profile, candidate);
  const industrySimilarity = scoreIndustry(profile, candidate);
  const targetAudienceSimilarity = scoreAudience(profile, candidate);
  const customerProblemSimilarity = scoreCustomerProblem(profile, candidate);
  const geographicOverlap = scoreGeography(profile, candidate);

  const score = Math.round(
    productServiceSimilarity.score * RELEVANCE_WEIGHTS.productServiceSimilarity +
      industrySimilarity.score * RELEVANCE_WEIGHTS.industrySimilarity +
      targetAudienceSimilarity.score * RELEVANCE_WEIGHTS.targetAudienceSimilarity +
      customerProblemSimilarity.score * RELEVANCE_WEIGHTS.customerProblemSimilarity +
      geographicOverlap.score * RELEVANCE_WEIGHTS.geographicOverlap,
  );

  return {
    score,
    subScores: { productServiceSimilarity, industrySimilarity, targetAudienceSimilarity, customerProblemSimilarity, geographicOverlap },
    reasons: [
      productServiceSimilarity.reason,
      industrySimilarity.reason,
      targetAudienceSimilarity.reason,
      customerProblemSimilarity.reason,
      geographicOverlap.reason,
    ],
  };
}
