import { z } from "zod";
import type { AgentDefinition } from "@devlaunch/agent-sdk";
import type { CrawlBackend, CrawledPage } from "./websiteCrawler.js";
import { crawlOrganizationSite } from "./websiteCrawler.js";

export const competitorIntelligenceInputSchema = z.object({
  competitorDomain: z.string().min(1).max(500),
  backend: z.enum(["http", "none"]).optional(),
});
export type CompetitorIntelligenceInput = z.infer<typeof competitorIntelligenceInputSchema>;

const crawledPageSchema = z.object({
  url: z.string(),
  pageType: z.enum(["contact", "about", "departments", "placement", "news", "other"]),
  title: z.string().optional(),
  extractedText: z.string(),
  extractedEmails: z.array(z.string()),
  extractedPhones: z.array(z.string()),
  fetchedAt: z.string(),
});

const extractedKeywordSchema = z.object({
  keyword: z.string(),
  frequency: z.number().int().positive(),
});

export const competitorIntelligenceOutputSchema = z.object({
  competitorDomain: z.string(),
  pages: z.array(crawledPageSchema),
  extractedKeywords: z.array(extractedKeywordSchema),
  crawledAt: z.string(),
});
export type CompetitorIntelligenceOutput = z.infer<typeof competitorIntelligenceOutputSchema>;

/**
 * AgentDefinition for `competitor-intelligence` v1.
 *
 * Phase 2 item 1 ("Competitor Intelligence Agent"). Reuses the REAL,
 * already-built `crawlOrganizationSite` (see ./websiteCrawler.ts) exactly
 * as-is — no re-implementation of crawling, robots.txt handling, or
 * rate-limiting here — pointed at a competitor's domain instead of a known
 * lead's organization domain. The only new logic this agent adds is a
 * simple, honest, term-frequency keyword extraction over the combined
 * crawled page text.
 *
 * Honesty contract: `extractedKeywords` is basic TF (term-frequency, lower-
 * cased, stopword-filtered word counts) over the organization's own public
 * pages, PLUS real contiguous multi-word phrase detection (bigrams/trigrams
 * that recur more than once in the same crawled text, e.g. "devops
 * training"). It is still pure counting — no NLU, no LLM call, no
 * linguistic parsing. It is NOT a paid SEO/SERP tool — it carries no
 * search-ranking position, no search volume, no backlink data, and no
 * competitor-ranking comparison. Callers must not present `frequency` as
 * "search volume". Keep this in sync with
 * apps/api/src/lib/keywordExtraction.ts's copy exactly.
 */
export const competitorIntelligenceDefinition: AgentDefinition = {
  id: "competitor-intelligence",
  version: "1",
  name: "Competitor Intelligence",
  description:
    "Crawls a competitor's public website (reusing the same crawlOrganizationSite capability used for lead research) and " +
    "extracts a basic term-frequency keyword list from its pages. Not a paid SEO/SERP tool — no ranking or search-volume data.",
  inputSchema: competitorIntelligenceInputSchema,
  outputSchema: competitorIntelligenceOutputSchema,
  requiredPermissions: ["agent:competitor-intelligence:run"],
  tools: [],
};

// Small, hardcoded English stopword list — enough to keep common function
// words out of a basic term-frequency count without pretending to be a
// linguistically complete stopword corpus. Also includes common generic
// website-chrome/filler words (nav, legal boilerplate, calls-to-action)
// that would otherwise pad out keyword lists without naming anything about
// the business itself.
const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "but", "if", "then", "else", "so", "of", "to", "in", "on", "at", "for",
  "with", "without", "by", "from", "up", "down", "out", "about", "into", "over", "after", "is", "are",
  "was", "were", "be", "been", "being", "it", "its", "this", "that", "these", "those", "as", "we", "you",
  "your", "our", "us", "they", "their", "he", "she", "his", "her", "them", "i", "my", "me", "do", "does",
  "did", "can", "could", "will", "would", "should", "may", "might", "must", "not", "no", "yes", "all",
  "any", "each", "more", "most", "other", "some", "such", "only", "own", "same", "than", "too", "very",
  "just", "also", "here", "there", "when", "where", "who", "whom", "which", "what", "how", "why", "has",
  "have", "had", "having", "shall", "get", "gets", "got", "one", "two", "new", "us", "us.", "inc", "llc",
  "page", "pages", "site", "sites", "website", "websites", "home", "click", "read", "learn", "menu",
  "search", "skip", "cookie", "cookies", "privacy", "policy", "policies", "terms", "navigation", "footer",
  "header", "copyright", "rights", "reserved", "login", "signup", "sign", "submit", "subscribe", "back",
  "next", "previous", "view", "please", "contact",
]);

const WORD_RE = /[a-z][a-z0-9'-]*/g;

/** A phrase must recur at least this many times to count as a real signal, not a one-off sentence fragment. */
const MIN_PHRASE_FREQUENCY = 2;
/** Phrase lengths (in words) scanned for — short enough to stay a recognizable term, e.g. "devops training". */
const PHRASE_LENGTHS = [2, 3];

function isValidToken(word: string): boolean {
  return word.length >= 3 && !STOPWORDS.has(word);
}

/**
 * Pure, testable term-frequency keyword extraction: lowercases, strips
 * stopwords and very short tokens, counts single-word frequency, and ALSO
 * scans the same token stream for contiguous 2-3 word phrases that recur
 * more than once (e.g. "devops training", "developer academy") — real
 * n-gram detection over the actual crawled text, not fabricated
 * categorization. A phrase where every word is identical (a stutter like
 * "growth growth") is never counted — it isn't a meaningful phrase. Returns
 * the combined top N terms (single words and phrases together) sorted by
 * frequency desc then alphabetically for a stable tiebreak. This is
 * intentionally simple — real but basic TF/n-gram counting, not a paid
 * SEO/SERP keyword tool.
 */
export function extractKeywords(text: string, topN = 30): Array<{ keyword: string; frequency: number }> {
  const tokens = text.toLowerCase().match(WORD_RE) ?? [];

  const counts = new Map<string, number>();
  for (const word of tokens) {
    if (!isValidToken(word)) continue;
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }

  const phraseCounts = new Map<string, number>();
  for (const n of PHRASE_LENGTHS) {
    for (let i = 0; i + n <= tokens.length; i++) {
      const slice = tokens.slice(i, i + n);
      if (!slice.every(isValidToken)) continue;
      if (new Set(slice).size === 1) continue;
      const phrase = slice.join(" ");
      phraseCounts.set(phrase, (phraseCounts.get(phrase) ?? 0) + 1);
    }
  }

  const combined = new Map(counts);
  for (const [phrase, frequency] of phraseCounts) {
    if (frequency < MIN_PHRASE_FREQUENCY) continue;
    combined.set(phrase, frequency);
  }

  return Array.from(combined.entries())
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .slice(0, topN)
    .map(([keyword, frequency]) => ({ keyword, frequency }));
}

/**
 * Test-only hooks to swap in fakes instead of real network calls — mirrors
 * how `crawlOrganizationSite`'s own `opts.backend`/`opts.fetchImpl` are used
 * in websiteCrawler's own test suite. Not used in production call sites
 * (those always get a real HttpCrawl4AIBackend + real fetch for robots.txt).
 */
export interface CompetitorIntelligenceTestOverrides {
  backend?: CrawlBackend;
  fetchImpl?: typeof fetch;
  paths?: string[];
  requestsPerSecond?: number;
}

/**
 * @param rawInput parsed against competitorIntelligenceInputSchema.
 * @param testOverrides test-only crawl backend / fetch overrides.
 */
export async function runCompetitorIntelligence(
  rawInput: unknown,
  testOverrides?: CompetitorIntelligenceTestOverrides,
): Promise<CompetitorIntelligenceOutput> {
  const input = competitorIntelligenceInputSchema.parse(rawInput);

  let pages: CrawledPage[] = [];
  if (input.backend === "none") {
    // Explicit dry-run mode: honest "we did not crawl anything" result —
    // never fabricated pages/keywords standing in for a real crawl.
    pages = [];
  } else {
    const baseUrl = process.env.CRAWL4AI_BASE_URL;
    if (!testOverrides?.backend && !baseUrl) {
      throw new Error(
        "competitor-intelligence requires CRAWL4AI_BASE_URL to be configured (no backend override supplied " +
          "and backend !== 'none'). Refusing to fabricate a crawl result.",
      );
    }
    // Constructed the same way Crawl4AIResearchAdapter (./researchAdapter.ts)
    // builds its own backend: HttpCrawl4AIBackend reads CRAWL4AI_API_TOKEN
    // itself when no explicit token is passed; crawlOrganizationSite
    // constructs the real HttpCrawl4AIBackend internally from baseUrl when
    // no backend override is given.
    const crawlResult = await crawlOrganizationSite(baseUrl ?? "", input.competitorDomain, {
      backend: testOverrides?.backend,
      fetchImpl: testOverrides?.fetchImpl,
      paths: testOverrides?.paths,
      requestsPerSecond: testOverrides?.requestsPerSecond,
    });
    pages = crawlResult.pages;
  }

  const combinedText = pages.map((p) => p.extractedText).join(" ");
  const extractedKeywords = extractKeywords(combinedText, 30);

  const output: CompetitorIntelligenceOutput = {
    competitorDomain: input.competitorDomain,
    pages,
    extractedKeywords,
    crawledAt: new Date().toISOString(),
  };

  // Defensive: validate our own output before returning, so a bug here
  // fails loudly instead of persisting schema-invalid data.
  return competitorIntelligenceOutputSchema.parse(output);
}
