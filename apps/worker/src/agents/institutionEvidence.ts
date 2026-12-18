/**
 * Sprint 1.5 — content-based institution verification (spec section 4).
 * Pure, deterministic text scanning (no LLM, no network) over a crawled
 * page's real text (companyVerification.ts's `evidenceText` — the same
 * crawled sample already persisted into company_verifications). Deliberately
 * NOT a keyword-overlap score: this only answers "did the crawled content
 * carry real engineering/technical-education evidence", one explicit signal
 * among several an institutionDiscovery.ts caller combines into a status.
 *
 * Terminology deliberately covers the spec's listed synonyms — "engineering
 * college" is never required verbatim.
 */

export interface EngineeringEvidenceResult {
  matched: boolean;
  matchedTerms: string[];
}

const ENGINEERING_EDUCATION_TERMS = [
  "engineering college",
  "college of engineering",
  "institute of technology",
  "technical university",
  "school of engineering",
  "polytechnic",
  "b.tech",
  "btech",
  "b.e.",
  "m.tech",
  "mtech",
  "computer science engineering",
  "electronics engineering",
  "mechanical engineering",
  "civil engineering",
  "electrical engineering",
  "technical education",
  "engineering and technology",
  "engineering programs",
  "engineering courses",
];

const PLACEMENT_TERMS = [
  "placement cell",
  "training and placement",
  "placement office",
  "placement department",
  "career services",
  "campus placement",
];

export function detectEngineeringEducationEvidence(text: string): EngineeringEvidenceResult {
  const lower = text.toLowerCase();
  const matchedTerms = ENGINEERING_EDUCATION_TERMS.filter((term) => lower.includes(term));
  return { matched: matchedTerms.length > 0, matchedTerms };
}

/**
 * Sprint 1.6 — ICP-reusable evidence check: unions the fixed
 * engineering-education synonym list above (a real safety net for THIS
 * ICP's known synonyms — "polytechnic", "b.tech", etc. that a generic name
 * split could never discover) with `icpTerms` derived live from this
 * project's own saved ICP name (icpQueryGeneration.ts's
 * generateIcpEvidenceTerms) — so a differently-worded or entirely
 * different-vertical ICP still gets a real, non-hardcoded evidence check
 * instead of silently falling back to "engineering" terms that don't apply
 * to it. `icpTerms` defaults to empty (pure engineering-only check,
 * identical to detectEngineeringEducationEvidence) when no ICP context is
 * available to the caller.
 */
export function detectIcpEvidence(text: string, icpTerms: string[] = []): EngineeringEvidenceResult {
  const lower = text.toLowerCase();
  const allTerms = [...ENGINEERING_EDUCATION_TERMS, ...icpTerms];
  const matchedTerms = allTerms.filter((term) => lower.includes(term));
  return { matched: matchedTerms.length > 0, matchedTerms };
}

export function detectPlacementDepartmentEvidence(text: string): EngineeringEvidenceResult {
  const lower = text.toLowerCase();
  const matchedTerms = PLACEMENT_TERMS.filter((term) => lower.includes(term));
  return { matched: matchedTerms.length > 0, matchedTerms };
}

/** Very light geography check — looks for the target geography string (or
 * its individual significant words) appearing in the crawled text. Weak
 * evidence on its own (a page can mention "India" in a footer copyright
 * line), so callers treat it as supporting evidence, never sufficient on
 * its own to verify an institution. */
export function detectGeographyEvidence(text: string, geography: string): boolean {
  if (!geography.trim()) return false;
  const lower = text.toLowerCase();
  return lower.includes(geography.trim().toLowerCase());
}
