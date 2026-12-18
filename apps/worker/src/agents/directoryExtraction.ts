/**
 * Sprint 1.5 — directory-to-institution extraction (spec section 2).
 *
 * Problem this fixes: Sprint 1.4 correctly stopped treating a directory/
 * ranking page itself as a prospect, but a directory genuinely listing
 * dozens of real institutions had nowhere to go — it just sat as
 * 'needs_review' forever. This module crawls ONE directory page (via the
 * same Crawl4AI backend/SSRF guard/robots.txt convention every other
 * crawler in this codebase already uses — no second crawling stack) and
 * extracts individual institution CANDIDATES from its anchor text, using a
 * generic keyword heuristic (not hardcoded to one directory site's HTML
 * structure) — "College"/"Institute"/"University"/"Polytechnic"/"School of
 * Engineering" appearing in a link's own visible text.
 *
 * The directory page/publisher itself is NEVER one of the returned
 * candidates — callers persist candidates as NEW discovered_organizations
 * rows, distinct from (and linked back to, via rawMetadata) the directory
 * row that was never itself promoted.
 */
import { HttpCrawl4AIBackend, type CrawlBackend, CrawlServiceUnreachableError, stripHtml } from "./websiteCrawler.js";
import { parseRobotsTxt } from "./robotsTxt.js";
import { assertSafeUrl, SsrfBlockedError } from "../lib/ssrfGuard.js";
import { detectIcpEvidence } from "./institutionEvidence.js";

export interface InstitutionCandidate {
  name: string;
  listingUrl: string;
  /** Which generic trigger term in the anchor text matched — "college",
   * "institute of technology", etc. Not an ICP-fit judgment, just why this
   * link was picked out of the page at all. */
  matchedTrigger: string;
  /** A best-effort place name near the anchor (the trailing comma-segment of
   * the anchor's own visible text, e.g. "ABC College, Pune" -> "Pune"), or
   * null when the anchor text carries no comma-separated location at all.
   * Never guessed beyond what the page's own text actually says. */
  location: string | null;
  /** Up to ~300 characters of real page text surrounding this anchor (the
   * "relevant page evidence" the spec asks every candidate to carry) — the
   * actual basis a reviewer or a later verification stage can point back to,
   * not a synthesized summary. */
  evidenceSnippet: string;
  /** When this extraction ran (one timestamp per extractInstitutionCandidates
   * call — every candidate from the same directory page was found in the
   * same pass). */
  extractedAt: string;
}

export interface DirectoryExtractionResult {
  directoryUrl: string;
  candidates: InstitutionCandidate[];
  skipped: { url: string; reason: string }[];
}

/** Generic institution-name trigger words — deliberately NOT a list of
 * known site structures, so this works against "common directory and
 * ranking page structures" per the spec, not one hardcoded site. */
const INSTITUTION_NAME_TRIGGERS = [
  "institute of technology",
  "school of engineering",
  "engineering college",
  "college of engineering",
  "polytechnic",
  "university",
  "college",
  "institute",
];

/** Hard caps (spec 2 — "sensible extraction limits"). A directory page can
 * legitimately list hundreds of entries; this keeps one extraction bounded
 * and cheap rather than fanning out into hundreds of official-website
 * searches + crawls per run. */
export const MAX_CANDIDATES_PER_DIRECTORY = 20;
const MAX_NAME_LENGTH = 120;

function resolveAbsoluteUrl(href: string, base: string): string | null {
  try {
    return new URL(href, base).toString();
  } catch {
    return null;
  }
}

/** Trailing comma-segment of the anchor's own text, e.g. "ABC College, Pune"
 * -> "Pune" — a real signal already present in the page's own text, never a
 * guess. Rejected when it's implausibly long (almost certainly not a place
 * name) or empty. */
function extractLocationHint(text: string): string | null {
  const segments = text.split(",");
  if (segments.length < 2) return null;
  const last = segments[segments.length - 1].trim();
  if (last.length === 0 || last.length > 60) return null;
  return last;
}

/** A window of real, stripped page text around one anchor match — the
 * "relevant page evidence" every candidate should carry back. */
function extractEvidenceSnippet(html: string, matchIndex: number, matchLength: number): string {
  const WINDOW = 200;
  const start = Math.max(0, matchIndex - WINDOW);
  const end = Math.min(html.length, matchIndex + matchLength + WINDOW);
  return stripHtml(html.slice(start, end)).trim().replace(/\s+/g, " ").slice(0, 400);
}

/**
 * Extracts institution candidates from one directory/ranking page.
 * `backend` is injectable for tests (default: the real HttpCrawl4AIBackend).
 * Never throws for an ordinary extraction failure (unreachable page, robots
 * disallow, SSRF-blocked target) — reports it in `skipped` instead, so one
 * malformed directory can't abort the caller's larger discovery run.
 */
export async function extractInstitutionCandidates(
  crawl4aiBaseUrl: string,
  directoryUrl: string,
  opts: {
    backend?: CrawlBackend;
    apiToken?: string;
    fetchImpl?: typeof fetch;
    /** ICP-derived evidence terms (institutionEvidence.ts's
     * generateIcpEvidenceTerms, reused — never a second term list). When
     * given, a candidate whose own text AND surrounding page text match
     * neither the fixed engineering-education synonym list nor one of these
     * ICP terms is dropped into `skipped` rather than returned as a
     * candidate — this is the fix for the live-observed false positive
     * where a ranking page's sidebar/related-article links to an entirely
     * different vertical's institutions (e.g. MBA colleges appearing on an
     * engineering-colleges ranking page) were extracted as candidates just
     * because "college" is a generic institution-name trigger. Left empty
     * (the default), extraction is fully generic — never hardcoded to one
     * industry. */
    icpTerms?: string[];
  } = {},
): Promise<DirectoryExtractionResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const backend = opts.backend ?? new HttpCrawl4AIBackend(crawl4aiBaseUrl, fetchImpl, opts.apiToken);

  try {
    await assertSafeUrl(directoryUrl);
  } catch (err) {
    const message = err instanceof SsrfBlockedError ? err.message : String(err);
    return { directoryUrl, candidates: [], skipped: [{ url: directoryUrl, reason: `Refused to crawl: ${message}` }] };
  }

  // Robots.txt — same "allow by default if unreadable, but genuinely check
  // when present" convention crawlOrganizationSite's own domain crawl uses.
  try {
    const origin = new URL(directoryUrl).origin;
    const robotsPage = await backend.fetchPage(`${origin}/robots.txt`);
    if (robotsPage.statusCode === 200 && robotsPage.html) {
      const rules = parseRobotsTxt(robotsPage.html);
      const path = new URL(directoryUrl).pathname || "/";
      if (!rules.isAllowed(path)) {
        return { directoryUrl, candidates: [], skipped: [{ url: directoryUrl, reason: "Disallowed by robots.txt" }] };
      }
    }
  } catch {
    // Unreadable robots.txt — allow by default (documented convention),
    // never block extraction on a transient robots.txt fetch failure.
  }

  let page;
  try {
    page = await backend.fetchPage(directoryUrl);
  } catch (err) {
    const message = err instanceof CrawlServiceUnreachableError ? err.message : err instanceof Error ? err.message : String(err);
    return { directoryUrl, candidates: [], skipped: [{ url: directoryUrl, reason: message }] };
  }

  if (page.statusCode !== 200 || !page.html) {
    return { directoryUrl, candidates: [], skipped: [{ url: directoryUrl, reason: `HTTP ${page.statusCode}` }] };
  }

  const anchorRegex = /<a\s+[^>]*href=["']([^"'#][^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi;
  const candidates: InstitutionCandidate[] = [];
  const skipped: { url: string; reason: string }[] = [];
  const seen = new Set<string>();
  const icpTerms = opts.icpTerms ?? [];
  const extractedAt = new Date().toISOString();
  let match: RegExpExecArray | null;

  while ((match = anchorRegex.exec(page.html)) !== null) {
    if (candidates.length >= MAX_CANDIDATES_PER_DIRECTORY) break;
    const href = match[1];
    const text = stripHtml(match[2]).trim().replace(/\s+/g, " ");
    if (!text || text.length < 4 || text.length > MAX_NAME_LENGTH) continue;

    const lower = text.toLowerCase();
    const matchedTrigger = INSTITUTION_NAME_TRIGGERS.find((trigger) => lower.includes(trigger));
    if (!matchedTrigger) continue;

    const absoluteUrl = resolveAbsoluteUrl(href, directoryUrl);
    if (!absoluteUrl) continue;

    const dedupeKey = `${text.toLowerCase()}|${absoluteUrl}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const evidenceSnippet = extractEvidenceSnippet(page.html, match.index, match[0].length);
    // Relevance is judged on the candidate's OWN anchor text only, never
    // the surrounding evidenceSnippet — a wide text window around a match
    // on a real listing page routinely bleeds in a NEIGHBORING list item's
    // text (confirmed by this file's own test for this exact case), which
    // would otherwise let an irrelevant candidate inherit relevance just
    // from sitting next to a relevant one.
    if (icpTerms.length > 0 && !detectIcpEvidence(text, icpTerms).matched) {
      skipped.push({ url: absoluteUrl, reason: `"${text}" matched a generic institution trigger ("${matchedTrigger}") but neither its text nor surrounding page content matched this project's ICP evidence terms — likely a different-vertical link on this page (e.g. an unrelated related-article/sidebar link), not a real candidate.` });
      continue;
    }

    candidates.push({
      name: text,
      listingUrl: absoluteUrl,
      matchedTrigger,
      location: extractLocationHint(text),
      evidenceSnippet,
      extractedAt,
    });
  }

  return { directoryUrl, candidates, skipped };
}
