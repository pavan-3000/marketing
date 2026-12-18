/**
 * Source-URL classification for discovery connectors (Phase 1 of the
 * "Discovery Quality, Explainable Scoring and B2C Data Model" workstream).
 *
 * ROOT CAUSE this module fixes: tavilySearchConnector.ts's extractDomain()
 * previously turned ANY search-result URL's hostname into a
 * DiscoveredOrganization's `domain` unconditionally — including a
 * yelp.com/justdial.com/Google-Maps directory listing, a Facebook/LinkedIn
 * profile, or a news article. That domain then flowed straight into
 * discoveryRun.ts's INSERT into discovered_organizations with
 * `source_confidence = 'verified'`, and later companyVerification.ts crawled
 * it and marked it 'verified' too — so "Intero Restaurant - Austin, TX" (a
 * real restaurant discovered via a Yelp listing) ended up with its OFFICIAL
 * WEBSITE recorded, and "verified", as yelp.com. That is wrong: Yelp is real
 * discovery evidence that this restaurant exists, but Yelp is not the
 * restaurant's website.
 *
 * This module gives connectors (and discoveryRun.ts's persistence layer) a
 * single place to answer "is this URL plausibly an organization's own
 * official site, or is it some other kind of evidence?" — a directory/
 * social/listicle/search-result URL is never auto-promoted to be the
 * organization's domain, but it is NOT discarded either: the original URL
 * and its classification are always preserved as evidence (see
 * DiscoveredOrganization.rawMetadata.sourceUrlClassification /
 * discovered_organizations.website_source_classification).
 */

export type SourceUrlClassification =
  | "official_website"
  | "directory_listing"
  | "social_profile"
  | "article_listicle"
  | "search_result"
  | "document_file"
  | "unknown";

/** Known business-directory / review-aggregator hosts. Not a blacklist of
 * organizations — a directory URL is still kept as discovery evidence, it
 * is just never treated as the organization's own domain. */
const DIRECTORY_HOSTS = [
  "yelp.com",
  "justdial.com",
  "google.com", // maps.google.com, google.com/maps/place/...
  "goo.gl",
  "maps.app.goo.gl",
  "tripadvisor.com",
  "yellowpages.com",
  "yelp.ca",
  "bbb.org",
  "foursquare.com",
  "zomato.com",
  "opentable.com",
  "angi.com",
  "angieslist.com",
  "thumbtack.com",
  "manta.com",
  "crunchbase.com",
  "glassdoor.com",
  "indeed.com",
  "mapquest.com",
  "bing.com",
  "waze.com",
  // Indian education college-directory/ranking aggregators (Sprint 1.4 —
  // confirmed live source of the "college directories" surfacing as
  // organizations bug for the Engineering Colleges ICP). These sites
  // genuinely list real institution names (useful discovery evidence) but
  // are never themselves an institution's own site.
  "shiksha.com",
  "collegedunia.com",
  "careers360.com",
  "getmyuni.com",
  "collegedekho.com",
  "collegesearch.in",
  // Company/person lookup directories (confirmed live: a Springdales School
  // "profile" page on rocketreach.co surfaced as a discovered organization).
  "rocketreach.co",
  "zoominfo.com",
  "lusha.com",
];

const SOCIAL_HOSTS = [
  "facebook.com",
  "instagram.com",
  "linkedin.com",
  "twitter.com",
  "x.com",
  "tiktok.com",
  "pinterest.com",
  "youtube.com",
  "threads.net",
];

/** Hosts that are themselves search engines / aggregated-results pages
 * rather than any single organization's evidence at all. */
const SEARCH_RESULT_HOSTS = ["search.yahoo.com", "duckduckgo.com", "search.brave.com"];

/** Hosts (or path hints) that strongly suggest a news/blog/listicle article
 * about a company rather than the company's own site. Path-based hints are
 * checked separately since these hosts are otherwise ordinary domains. */
const ARTICLE_HOSTS = [
  "medium.com",
  "forbes.com",
  "businessinsider.com",
  "techcrunch.com",
  "reddit.com",
  "quora.com",
  "wikipedia.org",
  "patch.com",
  "eater.com",
  "timeout.com",
  "usnews.com", // "Best Global Universities" ranking lists
  "scribd.com", // document-sharing site — ranking PDFs/reports, not an institution's own site
  // India-specific institution-ranking sites (confirmed live: surfaced as
  // discovered "organizations" for the Engineering Colleges ICP even
  // though their homepage carries no article/ranking path hint).
  "cforerankings.com",
  "iirfranking.com",
];

const ARTICLE_PATH_HINTS = [
  "/best-",
  "/top-",
  "-best-",
  "/listicle",
  "/roundup",
  "/guide-to-",
  "/ranking",
  "/rankings",
  "top-10-",
  "top-20-",
  "list-of-",
];

/** File extensions that mean "this URL is a downloadable document, not a
 * web page representing an organization" — a PDF brochure, prospectus or
 * ranking-report download is real discovery evidence at best, never an
 * organization's own site. Checked against the URL path only (query strings
 * are ignored, since a dynamic download link rarely ends cleanly in one of
 * these but the path segment usually still does). */
const DOCUMENT_FILE_EXTENSIONS = [".pdf", ".doc", ".docx", ".ppt", ".pptx", ".xls", ".xlsx"];

/** Title phrases that identify a ranking/survey/report PRODUCT rather than
 * an institution, even when its own bespoke domain gives no host/path hint
 * at all (confirmed live: "Welcome to Times Engineering Survey 2026" at
 * times-engineering-survey.com — a real ranking-survey site with no
 * enumerable host pattern). Checked only when the URL itself didn't already
 * classify as something else, since a title heuristic is weaker evidence
 * than a known host. */
const RANKING_TITLE_HINTS = [
  "ranking",
  "rankings",
  "survey",
  "top 10",
  "top 100",
  "top 20",
  "best colleges",
  "best engineering colleges",
  "list of colleges",
  "list of engineering",
];

function hostMatches(hostname: string, list: string[]): boolean {
  return list.some((h) => hostname === h || hostname.endsWith(`.${h}`));
}

/**
 * True when a bare hostname/domain (NOT a full URL — callers with a URL
 * should use classifySourceUrl instead) is a known third-party directory,
 * review-aggregator or social-media host — the same DIRECTORY_HOSTS/
 * SOCIAL_HOSTS lists classifySourceUrl already uses, exposed directly so a
 * caller holding only a `discovered_organizations.domain`-shaped string
 * (not a source URL) can run the identical check. Added as part of the
 * Stage 5 company-identity-resolution P0 fix: the qualification gate
 * (apps/api/src/lib/leadQualification.ts) needs this as a second,
 * independent line of defense against a directory domain ever being
 * trusted as an organization's own official domain — not only at discovery
 * time (this module's existing job) but again at the moment a lead is
 * actually qualified/promoted, so a stale/historical row created before
 * this module existed (or by a future connector that doesn't call it) is
 * still caught.
 */
export function isKnownListingHost(hostnameOrDomain: string): boolean {
  const host = hostnameOrDomain.trim().replace(/^www\./, "").toLowerCase();
  if (!host) return false;
  return hostMatches(host, DIRECTORY_HOSTS) || hostMatches(host, SOCIAL_HOSTS);
}

export interface SourceUrlClassificationResult {
  classification: SourceUrlClassification;
  hostname: string | null;
  reason: string;
}

/**
 * Classifies a single source URL. Pure/deterministic — no network calls, no
 * LLM — this is a cheap first-pass filter so a directory/social/article URL
 * never silently becomes an organization's "official website". It is
 * explicitly NOT a blacklist: directory/social/article results are still
 * returned (callers keep them as organizations + evidence), only
 * `classification !== "official_website"` tells the caller not to trust the
 * URL's hostname as the org's domain.
 */
export function classifySourceUrl(url: string, title?: string): SourceUrlClassificationResult {
  let hostname: string | null = null;
  try {
    const u = new URL(url.startsWith("http") ? url : `https://${url}`);
    hostname = u.hostname.replace(/^www\./, "").toLowerCase();

    if (hostMatches(hostname, SEARCH_RESULT_HOSTS)) {
      return { classification: "search_result", hostname, reason: `${hostname} is a search-results host, not an organization's site.` };
    }
    const path = u.pathname.toLowerCase();
    if (DOCUMENT_FILE_EXTENSIONS.some((ext) => path.endsWith(ext))) {
      return { classification: "document_file", hostname, reason: `${hostname}${path} is a downloadable document, not an organization's own site.` };
    }
    if (hostMatches(hostname, DIRECTORY_HOSTS)) {
      return { classification: "directory_listing", hostname, reason: `${hostname} is a known business-directory/review-aggregator host.` };
    }
    if (hostMatches(hostname, SOCIAL_HOSTS)) {
      return { classification: "social_profile", hostname, reason: `${hostname} is a known social-media platform host.` };
    }
    if (hostMatches(hostname, ARTICLE_HOSTS) || ARTICLE_PATH_HINTS.some((hint) => path.includes(hint))) {
      return { classification: "article_listicle", hostname, reason: `${hostname}${path} looks like an article/listicle, not an organization's own site.` };
    }
    // Weaker, title-based signal — only consulted once the URL itself gave
    // no host/path verdict. Catches a ranking/survey/report PRODUCT whose
    // own bespoke domain has no recognizable pattern (live example:
    // "Welcome to Times Engineering Survey 2026" at a domain that looks
    // exactly like a normal institution's own site to any URL heuristic).
    const titleLower = title?.toLowerCase() ?? "";
    if (titleLower && RANKING_TITLE_HINTS.some((hint) => titleLower.includes(hint))) {
      return {
        classification: "article_listicle",
        hostname,
        reason: `Title "${title}" names a ranking/survey/report, not an organization — ${hostname} gave no host/path signal on its own.`,
      };
    }

    return { classification: "unknown", hostname, reason: `${hostname} is not a recognized directory/social/article host — treated as a candidate official site, pending independent verification.` };
  } catch {
    return { classification: "unknown", hostname, reason: "URL could not be parsed." };
  }
}

/** What a connector/the persistence layer should do with a candidate given
 * its source-URL classification. 'reject' means the result is confidently
 * NOT an organization at all (an article, a PDF/document download, a raw
 * search-results page) and must never become a discovered_organizations
 * candidate. 'needs_review' means the URL is real evidence an organization
 * might exist (a directory listing, a social profile) but isn't itself that
 * organization's site, so a human should confirm it rather than the
 * pipeline silently treating it as verified. 'candidate' is the normal,
 * independently-unconfirmed case. */
export type CandidateDisposition = "reject" | "needs_review" | "candidate";

export function candidateDispositionFor(classification: SourceUrlClassification): CandidateDisposition {
  switch (classification) {
    case "article_listicle":
    case "search_result":
    case "document_file":
      return "reject";
    case "directory_listing":
    case "social_profile":
      return "needs_review";
    default: // official_website, unknown
      return "candidate";
  }
}

/**
 * Given one organization name and several candidate source URLs discovered
 * for it in the same batch (e.g. several Tavily results for the same
 * query), picks the best candidate for an "official website" guess: the
 * first URL that classifies as `unknown` (not a known directory/social/
 * article host) AND whose hostname shares a token with the organization
 * name (weak independent supporting evidence — e.g. "Intero Restaurant"
 * sharing "intero" with interorestaurant.com). Returns null when no
 * candidate clears this bar — callers must then leave the organization
 * without a domain rather than guessing.
 */
export function pickOfficialWebsiteCandidate(
  organizationName: string,
  candidates: { url: string; hostname: string | null; classification: SourceUrlClassification }[],
): { url: string; hostname: string } | null {
  const nameTokens = organizationName
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 3);

  for (const candidate of candidates) {
    if (candidate.classification !== "unknown" || !candidate.hostname) continue;
    const hostLabel = candidate.hostname.split(".")[0] ?? "";
    if (nameTokens.some((t) => hostLabel.includes(t) || t.includes(hostLabel))) {
      return { url: candidate.url, hostname: candidate.hostname };
    }
  }
  return null;
}
