import type { PoolClient } from "pg";
import { crawlOrganizationSite, CrawlServiceUnreachableError, type CrawlOrganizationSiteOptions } from "./websiteCrawler.js";
import { safeFetch, SsrfBlockedError, type SafeFetchResponse } from "../lib/ssrfGuard.js";

/**
 * Company verification engine (Prospect Intelligence Pipeline sprint,
 * Part 5 — "Company Verification Engine"; extended by the Phase 3
 * "Company Verification Evidence Model" pass). Crawls a discovered
 * organization's OWN domain using the existing, already SSRF-guarded /
 * robots.txt-respecting / rate-limited crawler (./websiteCrawler.ts's
 * crawlOrganizationSite), extracts honest evidence from whatever pages were
 * actually reachable, and records:
 *   - one append-only company_verifications row (720_create_prospect_pipeline_
 *     tables.sql) per attempt — unchanged, still the crawl-attempt history.
 *   - one or more organization_verification_evidence rows
 *     (741_create_organization_verification_evidence.sql) — one per
 *     individual signal considered (name/domain match, parked-domain scan,
 *     redirect check), new in this pass.
 *   - discovered_organizations.verification_state (new) and .website_status
 *     (existing), both updated through a single guarded UPDATE that never
 *     lets a transient failure (crawl4ai unreachable, SSRF-blocked, or a
 *     site with zero reachable pages — none of which is real evidence
 *     AGAINST the organization) silently erase a prior 'verified' result.
 *     Real contradicting evidence (identity mismatch, a parked domain, a
 *     redirect to an unrelated domain) is still allowed to move a verified
 *     org to 'needs_review' — that is a legitimate re-flag, not the "silent
 *     downgrade from transient failure" the never-downgrade rule guards
 *     against.
 *
 * Never claims "verified" from the absence of evidence, and never claims a
 * company is fake just because its site was unreachable (per the spec's own
 * explicit instruction) — an inaccessible site is 'needs_review', not
 * 'unverified'/rejected.
 */

export interface VerifyOrganizationInput {
  tenantId: string;
  projectId: string;
  organizationId: string;
  organizationName: string;
  domain: string | null;
}

export type CompanyVerificationStatus = "verified" | "unverified" | "needs_review" | "not_configured";

export interface CompanyVerificationOutcome {
  status: CompanyVerificationStatus;
  reason: string;
  /** `extractedEmails` (item 7b, docs/PROSPECT_DISCOVERY_PRODUCTION_
   * READINESS.md's own gap): this identity-verification crawl already visits
   * contact/about/departments/placement pages (websiteCrawler.ts's
   * DEFAULT_CANDIDATE_PATHS) and extracts real emails from them — previously
   * discarded here, now carried through so a caller (weeklyDiscoveryCron.ts)
   * can offer them as an additional, free discovered-contacts source instead
   * of re-crawling. Never fabricated — exactly what websiteCrawler.ts's own
   * regex extraction found on that page. */
  pagesCrawled: { url: string; pageType: string; title?: string; extractedEmails: string[] }[];
  pagesSkipped: { url: string; reason: string }[];
  extractedDescription: string | null;
  /** Combined crawled text (same up-to-6000-char sample persisted into
   * company_verifications.extracted_evidence.textSample) — exposed here so
   * a caller (Sprint 1.5's engineering-education evidence check) can scan
   * it without a second DB round-trip. Empty string when nothing was
   * crawled (no domain / not configured / crawl failed). */
  evidenceText: string;
  /** New: the authoritative 7-state verification_state actually written to
   * discovered_organizations after the never-downgrade guard ran (may
   * differ from a naive mapping of `status` when a prior 'verified' state
   * was protected from a transient failure). Null when verification_state
   * was not touched at all (not_configured). */
  verificationState: VerificationState | null;
}

export type VerificationState =
  | "discovered"
  | "pending_verification"
  | "verified"
  | "needs_review"
  | "rejected"
  | "verification_failed"
  | "reverification_required";

const MAX_DESCRIPTION_CHARS = 600;
/** Capped sample of combined crawled text, kept in extracted_evidence for
 * companyIcpMatching.ts's product/service relevance check — large enough to
 * carry real signal, small enough not to bloat the jsonb column. */
const MAX_EVIDENCE_TEXT_CHARS = 6000;

/** Phrases a real "this domain is parked/for sale" landing page (GoDaddy,
 * Sedo, Dan.com, HugeDomains, generic registrar park pages) actually uses.
 * Pure text scan, no network — checked against the same crawled text/titles
 * already fetched for the identity check, so detecting this costs nothing
 * extra. A match is strong evidence the recorded domain is NOT this
 * organization's real site, regardless of whether the organization's name
 * happens to also appear somewhere on the page (a parked page can carry
 * unrelated ad-network copy that coincidentally contains common words). */
const PARKED_DOMAIN_PHRASES = [
  "domain is for sale",
  "this domain may be for sale",
  "buy this domain",
  "domain for sale",
  "parked free, courtesy of",
  "parked by godaddy",
  "sedo.com",
  "sedoparking",
  "hugedomains",
  "dan.com",
  "this web page is parked",
  "related searches",
  "future home of something quite cool",
  "domain name registration",
  "the domain",  // deliberately weak on its own — only counted via exact phrase set above
];

export interface ParkedDomainEvidenceResult {
  matched: boolean;
  matchedPhrases: string[];
}

/** Exported for direct unit testing. */
export function detectParkedDomainEvidence(text: string, titles: string[] = []): ParkedDomainEvidenceResult {
  const haystack = `${text} ${titles.join(" ")}`.toLowerCase();
  const matchedPhrases = PARKED_DOMAIN_PHRASES.filter((p) => p !== "the domain" && haystack.includes(p));
  return { matched: matchedPhrases.length > 0, matchedPhrases };
}

/** Extracts the registrable domain (last two labels) from a hostname — a
 * deliberately simple heuristic (doesn't special-case multi-part public
 * suffixes like "co.uk"/"co.in") good enough to tell "redirected to a
 * completely different company's domain" apart from "redirected to
 * www./a subdomain of the same domain", which is all this is used for. */
function registrableDomain(hostname: string): string {
  const labels = hostname.toLowerCase().replace(/^www\./, "").split(".");
  return labels.length <= 2 ? labels.join(".") : labels.slice(-2).join(".");
}

function normalizeOrgDomainUrl(orgDomain: string): string {
  if (/^https?:\/\//i.test(orgDomain)) return orgDomain.replace(/\/+$/, "");
  return `https://${orgDomain.replace(/\/+$/, "")}`;
}

export interface DomainReachabilityResult {
  reachable: boolean;
  redirectedToDifferentDomain: string | null;
  failureReason: string | null;
}

/** Lightweight, SSRF-guarded connectivity/redirect probe — separate from the
 * full Crawl4AI content crawl: one direct request to the domain root via
 * `safeFetch` (pinned-IP, redirect-revalidating), used only to answer two
 * narrow questions a content crawl doesn't surface on its own: did this
 * domain redirect to a DIFFERENT organization's domain (a strong signal the
 * recorded domain no longer belongs to this org — e.g. it lapsed and was
 * re-registered, or got sold), and is it reachable at all. Injectable via
 * `probe` so tests never make a real network call. */
export async function checkDomainReachability(
  domain: string,
  probe: (url: string) => Promise<SafeFetchResponse> = (url) => safeFetch(url, { method: "GET" }, { timeoutMs: 8_000, maxResponseBytes: 50_000 }),
): Promise<DomainReachabilityResult> {
  const root = normalizeOrgDomainUrl(domain);
  try {
    const response = await probe(root);
    const requestedHost = new URL(root).hostname;
    const finalHost = new URL(response.url).hostname;
    const redirected = registrableDomain(requestedHost) !== registrableDomain(finalHost);
    return { reachable: true, redirectedToDifferentDomain: redirected ? finalHost : null, failureReason: null };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { reachable: false, redirectedToDifferentDomain: null, failureReason: message };
  }
}

export interface VerifyOrganizationWebsiteOptions extends CrawlOrganizationSiteOptions {
  /** Injectable for tests — see checkDomainReachability. Set to null to skip
   * the reachability probe entirely (still runs by default). */
  reachabilityProbe?: ((url: string) => Promise<SafeFetchResponse>) | null;
}

interface EvidenceRow {
  evidenceType:
    | "name_domain_match"
    | "official_site_crawl"
    | "parked_domain_check"
    | "redirect_check"
    | "dead_domain_check"
    | "reverification_attempt";
  evidenceUrl: string | null;
  sourceProvider: string;
  extractedClaim: string | null;
  evidenceSnippet: string | null;
  verificationResult: "supports" | "contradicts" | "inconclusive" | "failed_attempt";
  confidence: "high" | "medium" | "low";
  rejectionReason: string | null;
}

async function recordEvidence(
  tenantDb: Pick<PoolClient, "query">,
  input: VerifyOrganizationInput,
  row: EvidenceRow,
): Promise<void> {
  await tenantDb.query(
    `INSERT INTO organization_verification_evidence
       (tenant_id, project_id, organization_id, evidence_type, evidence_url, source_provider,
        extracted_claim, evidence_snippet, verification_result, confidence, rejection_reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      input.tenantId,
      input.projectId,
      input.organizationId,
      row.evidenceType,
      row.evidenceUrl,
      row.sourceProvider,
      row.extractedClaim,
      row.evidenceSnippet,
      row.verificationResult,
      row.confidence,
      row.rejectionReason,
    ],
  );
}

/** What this attempt's outcome implies for the next verification_state /
 * website_status, BEFORE the never-downgrade guard is applied. `transient`
 * marks an outcome caused by an environmental/service failure (crawl4ai
 * unreachable, SSRF-blocked, nothing reachable) rather than real evidence
 * against the organization — only `transient` outcomes get the
 * never-downgrade protection; genuine contradicting evidence (identity
 * mismatch, parked domain, redirect-elsewhere) is still allowed to move a
 * verified org to 'needs_review'. */
interface StateDecision {
  websiteStatusCandidate: "verified" | "unverified" | "unavailable";
  verificationStateCandidate: VerificationState;
  transient: boolean;
}

/**
 * Runs one verification attempt and persists it. `crawl4aiBaseUrl`/
 * `apiToken` are passed in explicitly (read from process.env by the caller,
 * e.g. weeklyDiscoveryCron.ts) rather than read here, so this module stays
 * testable without env-var monkeypatching — same convention
 * crawlOrganizationSite itself already follows.
 */
export async function verifyOrganizationWebsite(
  tenantDb: Pick<PoolClient, "query">,
  input: VerifyOrganizationInput,
  crawl4aiBaseUrl: string | undefined,
  opts: VerifyOrganizationWebsiteOptions = {},
): Promise<CompanyVerificationOutcome> {
  let outcome: CompanyVerificationOutcome;
  let decision: StateDecision | null = null;
  // Optimistic-concurrency snapshot — see the long comment at its capture
  // site below (only taken on the real-crawl path, which is the only path
  // that can ever produce a `transient` decision in the first place).
  // Uses Postgres's own hidden `xmin` system column (the inserting/updating
  // transaction's id, bumped on every UPDATE) rather than `updated_at` —
  // `updated_at` round-trips through node-pg as a JS `Date`, which only
  // carries millisecond precision, while Postgres stores `timestamptz` at
  // microsecond precision; comparing a round-tripped Date back against the
  // live column via `=` therefore almost never matches even when nothing
  // else touched the row, which would make this guard silently block every
  // legitimate write. `xmin` has no such precision-loss hazard.
  let startingXmin: string | null = null;

  if (!input.domain) {
    outcome = {
      status: "unverified",
      reason: "This organization has no domain on record — there is nothing to crawl, so its website cannot be verified.",
      pagesCrawled: [],
      pagesSkipped: [],
      extractedDescription: null,
      evidenceText: "",
      verificationState: null,
    };
    decision = { websiteStatusCandidate: "unavailable", verificationStateCandidate: "discovered", transient: false };
  } else if (!crawl4aiBaseUrl) {
    outcome = {
      status: "not_configured",
      reason: "Crawl4AI is not configured in this environment (CRAWL4AI_BASE_URL unset) — refusing to claim website verification without a real crawl.",
      pagesCrawled: [],
      pagesSkipped: [],
      extractedDescription: null,
      evidenceText: "",
      verificationState: null,
    };
  } else {
    // Optimistic-concurrency snapshot, taken before any crawl work begins:
    // protects against two verification attempts racing on the SAME
    // organization (e.g. two worker processes picking up the same
    // re-verification job). A transient failure's final UPDATE below is only
    // allowed to apply if nothing else has written to this row since this
    // attempt started — if a concurrent attempt already committed a fresher
    // result (weaker OR stronger) while this one was failing, this attempt's
    // weak result is discarded entirely rather than overwriting it. Without
    // this, a slow transient failure that happens to COMMIT after a fast,
    // concurrent genuine success would still downgrade 'verified' to
    // 'reverification_required' purely on ordering, which is exactly the
    // "weaker evidence overwrites stronger newer evidence" race this guards
    // against — the plain "is the row CURRENTLY verified" check alone (used
    // for the sequential never-downgrade case) cannot distinguish "nothing
    // changed while I was failing" from "someone else just verified it".
    const snapshot = await tenantDb.query<{ xmin_snapshot: string }>(
      `SELECT xmin::text AS xmin_snapshot FROM discovered_organizations WHERE id = $1 AND tenant_id = $2`,
      [input.organizationId, input.tenantId],
    );
    startingXmin = snapshot.rows[0]?.xmin_snapshot ?? null;

    // Reachability/redirect probe — real-world connectivity signal
    // independent of the Crawl4AI content crawl below. Never allowed to
    // throw past this point; any unexpected error here is logged as
    // inconclusive evidence and the function proceeds to the real crawl.
    // Declared with function-wide scope (not inside the `if` below) so the
    // crawl branch further down can read whatever the probe found.
    let reachabilityResult: DomainReachabilityResult | undefined;
    if (opts.reachabilityProbe !== null) {
      try {
        const reach = await checkDomainReachability(input.domain, opts.reachabilityProbe ?? undefined);
        if (reach.redirectedToDifferentDomain) {
          await recordEvidence(tenantDb, input, {
            evidenceType: "redirect_check",
            evidenceUrl: normalizeOrgDomainUrl(input.domain),
            sourceProvider: "ssrf_guard_probe",
            extractedClaim: `${input.domain} redirects to ${reach.redirectedToDifferentDomain}, a different registrable domain.`,
            evidenceSnippet: null,
            verificationResult: "contradicts",
            confidence: "medium",
            rejectionReason: `Recorded domain redirects to an unrelated domain (${reach.redirectedToDifferentDomain}) — likely lapsed/re-registered or sold.`,
          });
        } else if (!reach.reachable) {
          await recordEvidence(tenantDb, input, {
            evidenceType: "dead_domain_check",
            evidenceUrl: normalizeOrgDomainUrl(input.domain),
            sourceProvider: "ssrf_guard_probe",
            extractedClaim: `${input.domain} was not reachable: ${reach.failureReason}`,
            evidenceSnippet: null,
            verificationResult: "failed_attempt",
            confidence: "low",
            rejectionReason: reach.failureReason,
          });
        }
        reachabilityResult = reach;
      } catch {
        // Instrumentation only — never block the real verification attempt.
      }
    }

    try {
      const result = await crawlOrganizationSite(crawl4aiBaseUrl, input.domain, opts);
      if (result.pages.length === 0) {
        const skippedSummary =
          result.skipped.length > 0
            ? `${result.skipped.length} url(s) skipped: ${result.skipped
                .slice(0, 3)
                .map((s) => s.reason)
                .join("; ")}`
            : "no candidate pages were reachable";
        outcome = {
          status: "needs_review",
          reason: `Crawl ran but found no accessible pages (${skippedSummary}). An inaccessible site does not prove this is not a real company — needs human review.`,
          pagesCrawled: [],
          pagesSkipped: result.skipped.map((s) => ({ url: s.url, reason: s.reason })),
          extractedDescription: null,
          evidenceText: "",
          verificationState: null,
        };
        decision = { websiteStatusCandidate: "unverified", verificationStateCandidate: "needs_review", transient: true };
        // Gap closed (docs/PROSPECT_DISCOVERY_PRODUCTION_READINESS.md):
        // every other outcome branch in this function calls recordEvidence —
        // this one, the single most common real-world outcome (Crawl4AI
        // unreachable, every candidate URL blocked/skipped), never did,
        // which is a strong candidate for why organization_verification_evidence
        // had 0 rows despite dozens of real verification attempts. A crawl
        // that ran and found nothing IS real evidence (a failed attempt,
        // not silence) and must be persisted like any other attempt.
        await recordEvidence(tenantDb, input, {
          evidenceType: "official_site_crawl",
          evidenceUrl: normalizeOrgDomainUrl(input.domain),
          sourceProvider: "crawl4ai",
          extractedClaim: `Crawl of ${input.domain} completed but returned zero accessible pages.`,
          evidenceSnippet: null,
          verificationResult: "failed_attempt",
          confidence: "low",
          rejectionReason: skippedSummary,
        });
      } else {
        const combinedText = result.pages
          .map((p) => p.extractedText)
          .join("\n\n")
          .slice(0, MAX_EVIDENCE_TEXT_CHARS);
        const titles = result.pages.map((p) => p.title ?? "");
        const homepageOrFirst = result.pages.find((p) => p.pageType === "about") ?? result.pages[0];
        const description = homepageOrFirst.extractedText.trim().slice(0, MAX_DESCRIPTION_CHARS) || null;

        // Validate the crawled site actually REPRESENTS the organization we
        // think it does, rather than trusting "a domain was reachable and
        // had text" alone — a reachable site that never mentions the
        // organization's own name anywhere in its crawled pages/titles is
        // weak evidence it's the right company (e.g. a stale/expired domain
        // that got re-registered for something unrelated), so this is
        // 'needs_review', not an outright 'verified'.
        const nameTokens = input.organizationName
          .toLowerCase()
          .replace(/[^a-z0-9\s]/g, " ")
          .split(/\s+/)
          .filter((t) => t.length >= 3);
        const crawledHaystack = `${combinedText} ${titles.join(" ")}`.toLowerCase();
        const nameEvidenceFound = nameTokens.length === 0 || nameTokens.some((t) => crawledHaystack.includes(t));

        await recordEvidence(tenantDb, input, {
          evidenceType: "name_domain_match",
          evidenceUrl: result.pages[0].url,
          sourceProvider: "crawl4ai",
          extractedClaim: nameEvidenceFound
            ? `Crawled content for ${input.domain} mentions "${input.organizationName}".`
            : `Crawled content for ${input.domain} does not mention "${input.organizationName}".`,
          evidenceSnippet: combinedText.slice(0, 500) || null,
          verificationResult: nameEvidenceFound ? "supports" : "contradicts",
          confidence: nameTokens.length === 0 ? "low" : "medium",
          rejectionReason: nameEvidenceFound ? null : "Crawled content never mentions this organization's own name.",
        });

        const parkedEvidence = detectParkedDomainEvidence(combinedText, titles);
        if (parkedEvidence.matched) {
          await recordEvidence(tenantDb, input, {
            evidenceType: "parked_domain_check",
            evidenceUrl: result.pages[0].url,
            sourceProvider: "crawl4ai",
            extractedClaim: `Crawled content for ${input.domain} matches known parked-domain phrasing: ${parkedEvidence.matchedPhrases.join(", ")}.`,
            evidenceSnippet: combinedText.slice(0, 500) || null,
            verificationResult: "contradicts",
            confidence: "high",
            rejectionReason: "Domain appears to be parked/for-sale, not this organization's operating website.",
          });
        }

        const redirectedElsewhere = reachabilityResult?.redirectedToDifferentDomain ?? null;

        if (parkedEvidence.matched) {
          outcome = {
            status: "needs_review",
            reason: `${input.domain} appears to be a parked/for-sale domain (matched: ${parkedEvidence.matchedPhrases.join(", ")}) — this is not this organization's operating website.`,
            pagesCrawled: result.pages.map((p) => ({ url: p.url, pageType: p.pageType, title: p.title, extractedEmails: p.extractedEmails })),
            pagesSkipped: result.skipped.map((s) => ({ url: s.url, reason: s.reason })),
            extractedDescription: description,
            evidenceText: combinedText,
            verificationState: null,
          };
          decision = { websiteStatusCandidate: "unverified", verificationStateCandidate: "needs_review", transient: false };
        } else if (redirectedElsewhere) {
          outcome = {
            status: "needs_review",
            reason: `${input.domain} redirects to a different domain (${reachabilityResult!.redirectedToDifferentDomain}) — needs human review before being treated as this organization's official website.`,
            pagesCrawled: result.pages.map((p) => ({ url: p.url, pageType: p.pageType, title: p.title, extractedEmails: p.extractedEmails })),
            pagesSkipped: result.skipped.map((s) => ({ url: s.url, reason: s.reason })),
            extractedDescription: description,
            evidenceText: combinedText,
            verificationState: null,
          };
          decision = { websiteStatusCandidate: "unverified", verificationStateCandidate: "needs_review", transient: false };
        } else if (nameEvidenceFound) {
          outcome = {
            status: "verified",
            reason: `Crawled ${result.pages.length} real page(s) of ${input.domain} (${result.pages
              .map((p) => p.pageType)
              .join(", ")}) and found this organization's own name referenced in the crawled content.`,
            pagesCrawled: result.pages.map((p) => ({ url: p.url, pageType: p.pageType, title: p.title, extractedEmails: p.extractedEmails })),
            pagesSkipped: result.skipped.map((s) => ({ url: s.url, reason: s.reason })),
            extractedDescription: description,
            evidenceText: combinedText,
            verificationState: null,
          };
          decision = { websiteStatusCandidate: "verified", verificationStateCandidate: "verified", transient: false };
        } else {
          outcome = {
            status: "needs_review",
            reason: `Crawled ${result.pages.length} real page(s) of ${input.domain}, but none of them mention "${input.organizationName}" — this domain may not actually represent this organization. Needs human review before being treated as this organization's official website.`,
            pagesCrawled: result.pages.map((p) => ({ url: p.url, pageType: p.pageType, title: p.title, extractedEmails: p.extractedEmails })),
            pagesSkipped: result.skipped.map((s) => ({ url: s.url, reason: s.reason })),
            extractedDescription: description,
            evidenceText: combinedText,
            verificationState: null,
          };
          decision = { websiteStatusCandidate: "unverified", verificationStateCandidate: "needs_review", transient: false };
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isSsrf = err instanceof SsrfBlockedError;
      const isUnreachable = err instanceof CrawlServiceUnreachableError;
      outcome = {
        status: "unverified",
        reason: isSsrf
          ? `Refused to crawl ${input.domain}: ${message}`
          : isUnreachable
            ? `Crawl4AI service error: ${message}`
            : `Crawl failed: ${message}`,
        pagesCrawled: [],
        pagesSkipped: [],
        extractedDescription: null,
        evidenceText: "",
        verificationState: null,
      };
      await recordEvidence(tenantDb, input, {
        evidenceType: "reverification_attempt",
        evidenceUrl: normalizeOrgDomainUrl(input.domain),
        sourceProvider: isUnreachable ? "crawl4ai" : "ssrf_guard",
        extractedClaim: null,
        evidenceSnippet: null,
        verificationResult: "failed_attempt",
        confidence: "low",
        rejectionReason: outcome.reason,
      });
      // Service/SSRF-level failures are transient by construction (the
      // domain itself was never actually evaluated) — never real evidence
      // the organization is bogus.
      decision = { websiteStatusCandidate: "unverified", verificationStateCandidate: "verification_failed", transient: true };
    }
  }

  const evidenceText = outcome.evidenceText;
  await tenantDb.query(
    `INSERT INTO company_verifications
       (tenant_id, project_id, organization_id, status, pages_crawled, pages_skipped, extracted_description, extracted_evidence, reason)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8::jsonb, $9)`,
    [
      input.tenantId,
      input.projectId,
      input.organizationId,
      outcome.status,
      JSON.stringify(outcome.pagesCrawled),
      JSON.stringify(outcome.pagesSkipped),
      outcome.extractedDescription,
      JSON.stringify({ textSample: evidenceText }),
      outcome.reason,
    ],
  );

  // Mirror this attempt's outcome onto discovered_organizations.website_status
  // (migration 723) and .verification_state (migration 741) through ONE
  // guarded UPDATE. Never-downgrade rule: a `transient` decision (crawl4ai
  // unreachable, SSRF-blocked, zero reachable pages) can never move a
  // currently-'verified' organization to a weaker state — it lands in
  // 'reverification_required' instead, with the failed-attempt evidence row
  // above as the permanent record of what happened, exactly per the spec's
  // "a failed re-check should land in reverification_required... not
  // silently flip to rejected". Genuine contradicting evidence (identity
  // mismatch, parked domain, redirect-elsewhere — all `transient: false`)
  // is still allowed to move a verified org to 'needs_review'; that is a
  // legitimate re-flag, not a transient-failure downgrade.
  // 'not_configured' writes nothing — nothing was actually checked.
  if (decision) {
    const updated = await tenantDb.query(
      `UPDATE discovered_organizations SET
         website_status = CASE
           WHEN website_status = 'verified' AND $1::boolean AND $2::text != 'verified' THEN website_status
           ELSE $2::text
         END,
         verification_state = CASE
           -- 'reverification_required' is itself a protected, stable bucket
           -- against repeated transient failures — once a previously-verified
           -- org lands here from one failed re-check, a SECOND (or third...)
           -- consecutive transient failure must not spiral it further down to
           -- 'verification_failed'/'needs_review'. Without this, re-running
           -- verification against a still-down Crawl4AI/network would "flap"
           -- the state on every attempt even though nothing new was learned —
           -- exactly the silent-downgrade-by-repetition the never-downgrade
           -- rule exists to prevent. Only a genuine success (candidate =
           -- 'verified') or non-transient evidence (transient = false, e.g. a
           -- real identity mismatch/parked domain/redirect) can move it out.
           WHEN verification_state IN ('verified', 'reverification_required') AND $1::boolean AND $3::text != 'verified' THEN 'reverification_required'
           ELSE $3::text
         END
       WHERE id = $4 AND tenant_id = $5
         -- Concurrency guard: a transient-failure write ($1 = true) only
         -- applies if nothing else has touched this row since this attempt
         -- started (see startingXmin above) — a concurrent attempt that
         -- already committed a fresher result (better OR worse) wins instead
         -- of being silently clobbered by this stale failure. Non-transient
         -- writes (genuine evidence) are never subject to this — they always
         -- apply, same as before.
         AND (NOT $1::boolean OR $6::text IS NOT DISTINCT FROM xmin::text)
       RETURNING verification_state`,
      [decision.transient, decision.websiteStatusCandidate, decision.verificationStateCandidate, input.organizationId, input.tenantId, startingXmin],
    );
    if (updated.rowCount && updated.rowCount > 0) {
      outcome.verificationState = updated.rows[0].verification_state as VerificationState;
    } else {
      // The concurrency guard above blocked this write (a concurrent attempt
      // committed a fresher result while this one was running) — report
      // what's ACTUALLY in the database now, never the discarded candidate,
      // since this attempt's own view of "what state this organization is
      // in" is stale.
      const current = await tenantDb.query<{ verification_state: VerificationState }>(
        `SELECT verification_state FROM discovered_organizations WHERE id = $1 AND tenant_id = $2`,
        [input.organizationId, input.tenantId],
      );
      outcome.verificationState = current.rows[0]?.verification_state ?? null;
    }
  }

  return outcome;
}
