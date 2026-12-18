/**
 * Pure keyword-extraction math, mirroring
 * apps/worker/src/agents/competitorIntelligence.ts's `extractKeywords`
 * exactly (Phase 2 item 1, "Competitor Intelligence Agent"). apps/api has
 * no runtime dependency on the worker process/package (agents only execute
 * inside apps/worker today — see apps/api/package.json and the same
 * duplication pattern already used for scoreLead.ts/draftMessage.ts), so
 * this is an intentional, small duplication of a pure function rather than
 * a new cross-package dependency for one computation. Keep this in sync
 * with competitorIntelligence.ts's algorithm exactly if either changes.
 *
 * Honesty contract: this is basic TF (term-frequency, lowercased,
 * stopword-filtered word counts) over a competitor's own public pages, PLUS
 * real contiguous multi-word phrase detection (bigrams/trigrams that recur
 * more than once in the same crawled text, e.g. "devops training"). It is
 * still pure counting — no NLU, no LLM call, no linguistic parsing — just
 * repeated-substring frequency over real page text. It is NOT a paid
 * SEO/SERP tool — it carries no search-ranking position, no search volume,
 * and no backlink data. Callers must not present `frequency` as "search
 * volume". Keep this in sync with
 * apps/worker/src/agents/competitorIntelligence.ts's copy exactly.
 */

export interface ExtractedKeyword {
  keyword: string;
  frequency: number;
}

// Same small, hardcoded English stopword list as the worker agent's copy.
// Includes common generic website-chrome/filler words (nav, legal
// boilerplate, calls-to-action) that would otherwise pad out keyword lists
// without naming anything about the business itself.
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
 * frequency desc then alphabetically for a stable tiebreak.
 */
export function extractKeywords(text: string, topN = 30): ExtractedKeyword[] {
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
