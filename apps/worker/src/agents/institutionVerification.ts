/**
 * Sprint 1.5 — pure decision logic for turning one extracted institution
 * candidate's evidence (an independently resolved official domain, the
 * existing companyVerification.ts identity check, and
 * institutionEvidence.ts's content scans) into one of the spec's explicit
 * statuses. Deliberately pure/testable — the actual Tavily search +
 * Crawl4AI crawl + DB writes are orchestrated by
 * apps/worker/src/cron/weeklyDiscoveryCron.ts's per-organization loop
 * (same place every other pipeline stage — company_verification,
 * icp_matching, decision_maker_discovery — is already orchestrated), not
 * duplicated here.
 */

export type InstitutionVerificationStatus = "verified_match" | "needs_review" | "rejected";

export interface InstitutionVerificationInput {
  /** The official domain independently resolved for this candidate name
   * (via the existing TavilySearchConnector + sourceClassification.ts
   * official-site resolution — never a raw directory/search-result URL). */
  officialDomain: string | null;
  /** Whether companyVerification.ts's existing crawl-and-confirm-identity
   * check (crawled content actually mentions this institution's own name)
   * came back 'verified'. */
  identityVerified: boolean;
  /** Matched terms from institutionEvidence.ts's
   * detectEngineeringEducationEvidence — empty means no evidence found. */
  engineeringEvidence: string[];
}

export interface InstitutionVerificationOutcome {
  status: InstitutionVerificationStatus;
  reason: string;
}

/**
 * Decision order matches the spec's explicit status list (Candidate ->
 * Website identified -> Website verified -> Organization verified ->
 * Needs review / Rejected): each gate below is a stricter requirement than
 * the last, and failing ANY of them stops short of 'verified_match' — never
 * collapsed into one generic "verified" flag, and never promoted on
 * insufficient evidence (an under-evidenced candidate stays 'needs_review',
 * exactly as the spec requires).
 */
export function classifyInstitutionVerification(input: InstitutionVerificationInput): InstitutionVerificationOutcome {
  if (!input.officialDomain) {
    return {
      status: "needs_review",
      reason: "No official website could be independently identified for this institution name.",
    };
  }
  if (!input.identityVerified) {
    return {
      status: "needs_review",
      reason: `Resolved ${input.officialDomain} as a possible official website, but its crawled content did not confirm this institution's identity.`,
    };
  }
  if (input.engineeringEvidence.length === 0) {
    return {
      status: "needs_review",
      reason: `${input.officialDomain}'s identity was confirmed, but no engineering/technical-education evidence was found on the crawled pages.`,
    };
  }
  return {
    status: "verified_match",
    reason: `${input.officialDomain}'s identity was confirmed and real engineering-education evidence was found: ${input.engineeringEvidence.join(", ")}.`,
  };
}
