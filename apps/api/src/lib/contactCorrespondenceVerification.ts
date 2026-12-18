import type { PoolClient } from "pg";
import { normalizeDomain } from "./dedup.js";
import { getContactVerificationFreshness, type ContactFreshness } from "./contactFreshness.js";
import type { PhoneVerificationResult } from "./phoneVerification.js";

/**
 * "Business contact verification depth".
 *
 * Confirmed by audit (see 750_create_contact_correspondence_evidence.sql's
 * own header) that nothing in this codebase previously checked whether a
 * discovered email actually plausibly belongs to the SPECIFIC person it's
 * attached to, and to the organization's own domain — only whether the
 * email is syntactically valid / SMTP-deliverable in isolation
 * (hunterEmailVerification.ts). This module adds exactly that missing
 * identity/employment/domain-correspondence layer, composed ENTIRELY from
 * existing building blocks:
 *
 *   - dedup.ts's normalizeDomain (domain correspondence)
 *   - contactFreshness.ts's getContactVerificationFreshness +
 *     ContactFreshness (employment confidence, with an anti-inflation rule)
 *   - hunterEmailVerification.ts's CombinedVerificationStatus (passed in by
 *     the caller, not recomputed here — this module never re-verifies an
 *     email itself)
 *   - phoneVerification.ts's PhoneVerificationResult (passed in by the
 *     caller, same reason)
 *   - decision_maker_cache.contacts[].roleClassification, read defensively
 *     (746_add_role_classification_to_decision_maker_cache.sql — may be
 *     absent if that cache row hasn't been populated, or if a parallel
 *     agent's shape ever changes; this NEVER assumes a specific shape and
 *     NEVER breaks if the field or row is missing — it reports "unknown"
 *     instead, honestly)
 *
 * Every dimension below is kept SEPARATE and NEVER collapsed into a single
 * score — see ContactCorrespondenceEvidence. A provider returning ANY
 * email/phone response is never sufficient alone to call something
 * "verified": each dimension documents exactly what passed/failed/unknown.
 */

export type IdentityConfidence = "plausible" | "implausible" | "unknown";
export type DomainCorrespondence = "match" | "mismatch" | "unknown";
export type EmploymentConfidence = "confirmed" | "unconfirmed" | "unknown";
export type RoleRelevanceStatus =
  | "decision_maker"
  | "influencer"
  | "department_contact"
  | "unrelated_employee"
  | "unknown";
/** Shared reporting vocabulary for BOTH email and phone (requirement #3) —
 * even though the underlying checks are entirely separate systems. */
export type UnifiedValidity = "verified" | "invalid" | "risky" | "unknown";

// ---------------------------------------------------------------------------
// 1a. Identity correspondence: does the email's local-part plausibly derive
//     from the contact's actual name?
// ---------------------------------------------------------------------------

function normalizeNameToken(input: string): string {
  return input
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "") // strip diacritics
    .toLowerCase()
    .replace(/[^a-z]/g, "");
}

/** Normalizes an email local-part for pattern comparison: lowercases and
 * strips diacritics like `normalizeNameToken`, but — unlike it — PRESERVES
 * '.', '_', and '-' separators, since those are exactly the characters the
 * candidate patterns below use to join first/last name tokens (e.g.
 * "jane.doe"). Stripping them would make every separator-joined pattern
 * unmatchable against itself. */
function normalizeLocalPartForComparison(input: string): string {
  return input
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z._-]/g, "");
}

/** Extracts (first, last) name tokens from a free-text full name, stripping
 * common honorifics. Returns null when fewer than two real name tokens can
 * be found — we never guess a single-token "name" into first/last. */
function extractNameTokens(fullName: string | null | undefined): { first: string; last: string } | null {
  if (!fullName || typeof fullName !== "string") return null;
  const cleaned = fullName.replace(/\b(mr|mrs|ms|miss|mx|dr|prof)\.?\b/gi, "").trim();
  const parts = cleaned
    .split(/\s+/)
    .map(normalizeNameToken)
    .filter((p) => p.length > 0);
  if (parts.length < 2) return null;
  return { first: parts[0]!, last: parts[parts.length - 1]! };
}

/** Enumerates the real, commonly-used business-email local-part patterns
 * derived from a person's name (first.last, flast, firstl, etc.) — never a
 * single guessed pattern. */
function buildCandidateLocalParts(first: string, last: string): string[] {
  const fi = first[0] ?? "";
  const li = last[0] ?? "";
  return [
    `${first}.${last}`,
    `${first}${last}`,
    `${first}_${last}`,
    `${first}-${last}`,
    `${fi}${last}`,
    `${fi}.${last}`,
    `${fi}_${last}`,
    `${first}${li}`,
    `${first}.${li}`,
    `${last}.${first}`,
    `${last}${first}`,
    `${last}_${first}`,
    `${fi}${li}`,
    first,
    last,
  ];
}

export interface IdentityCorrespondenceResult {
  identityConfidence: IdentityConfidence;
  matchedPattern: string | null;
  candidatesTried: string[];
}

/**
 * Classifies whether an email's local-part plausibly derives from the
 * contact's actual name. Never a boolean guess dressed up as certainty:
 *   - "plausible"   an exact match against a real candidate pattern
 *   - "implausible" the local-part shares no overlap at all with either
 *                    name token (e.g. "sales@", "info@" attached to a named
 *                    person, or a local-part referring to a different name)
 *   - "unknown"      insufficient data to decide either way (no email, no
 *                    parseable two-token name, or a partial/ambiguous
 *                    overlap that isn't a clean pattern match)
 */
export function computeIdentityCorrespondence(
  fullName: string | null | undefined,
  email: string | null | undefined,
): IdentityCorrespondenceResult {
  if (!email || typeof email !== "string" || !email.includes("@")) {
    return { identityConfidence: "unknown", matchedPattern: null, candidatesTried: [] };
  }
  const rawLocalPart = email.split("@")[0] ?? "";
  const localPart = normalizeLocalPartForComparison(rawLocalPart.replace(/\+.*$/, ""));
  const localPartLettersOnly = normalizeNameToken(localPart);

  const tokens = extractNameTokens(fullName);
  if (!tokens || localPart.length === 0) {
    return { identityConfidence: "unknown", matchedPattern: null, candidatesTried: [] };
  }

  const candidates = buildCandidateLocalParts(tokens.first, tokens.last);
  const matched = candidates.find((c) => c.length > 0 && c === localPart) ?? null;
  if (matched) {
    return { identityConfidence: "plausible", matchedPattern: matched, candidatesTried: candidates };
  }

  const overlapsFirst = localPartLettersOnly.includes(tokens.first) || tokens.first.includes(localPartLettersOnly);
  const overlapsLast = localPartLettersOnly.includes(tokens.last) || tokens.last.includes(localPartLettersOnly);
  if (!overlapsFirst && !overlapsLast) {
    return { identityConfidence: "implausible", matchedPattern: null, candidatesTried: candidates };
  }
  // Some overlap exists but it isn't a clean recognized pattern — honestly
  // "unknown" rather than forcing it into plausible/implausible.
  return { identityConfidence: "unknown", matchedPattern: null, candidatesTried: candidates };
}

// ---------------------------------------------------------------------------
// 1b. Domain correspondence: does the email's domain match the
//     organization's own (normalized) domain?
// ---------------------------------------------------------------------------

/**
 * Reuses dedup.ts's normalizeDomain (never a new normalizer) to compare an
 * email's domain against the organization's own recorded domain. A valid
 * email at the WRONG domain must never be allowed to silently launder a
 * mismatched-organization contact as "correspondence confirmed" — this is
 * the dimension that catches exactly that case, independent of whether the
 * email itself verifies as deliverable.
 */
export function computeDomainCorrespondence(
  email: string | null | undefined,
  organizationDomain: string | null | undefined,
): DomainCorrespondence {
  if (!email || typeof email !== "string" || !email.includes("@")) return "unknown";
  const emailDomain = normalizeDomain(email.split("@")[1] ?? null);
  const orgDomain = normalizeDomain(organizationDomain ?? null);
  if (!emailDomain || !orgDomain) return "unknown";
  return emailDomain === orgDomain ? "match" : "mismatch";
}

// ---------------------------------------------------------------------------
// 2. Employment confidence: built on contactFreshness.ts, with an explicit
//    anti-inflation rule.
// ---------------------------------------------------------------------------

/**
 * Employment confidence answers "do we have a genuinely current, positive
 * confirmation that this contact is real/reachable" — NOT "did some
 * provider return a response". Anti-inflation rule (explicit, not
 * incidental): only `freshness.status === "valid"` (hunterEmailVerification
 * .ts's CombinedVerificationStatus, recorded verbatim by
 * contact_provenance_events.verification_result — see contactFreshness.ts)
 * counts as a positive signal. "accept_all" (an accept-all mail server that
 * would accept ANY address at that domain, proving nothing about this
 * specific mailbox), "risky", "role_based", "unknown", "not_verified", and
 * "provider_error" must NEVER count as positive employment evidence, no
 * matter how recent. A stale positive verification is downgraded to
 * "unconfirmed" rather than silently kept as "confirmed" — "confirmed"
 * means current AND positive, not merely "was positive once".
 */
export function computeEmploymentConfidence(freshness: ContactFreshness): EmploymentConfidence {
  if (!freshness.everVerified) return "unknown";
  const wasGenuinelyPositive = freshness.status === "valid";
  if (wasGenuinelyPositive && !freshness.isStale) return "confirmed";
  return "unconfirmed";
}

// ---------------------------------------------------------------------------
// 3. Unified verified/invalid/risky/unknown vocabulary for BOTH email and
//    phone.
// ---------------------------------------------------------------------------

/** Folds hunterEmailVerification.ts's CombinedVerificationStatus onto the
 * shared reporting vocabulary. "accept_all"/"risky"/"role_based" all fold
 * to "risky" (none of them confirm a specific real mailbox exists);
 * "unknown"/"not_verified"/"provider_error" all fold to "unknown" (no
 * verification tier produced a real verdict either way). */
export function mapCombinedStatusToUnifiedValidity(combinedStatus: string | null | undefined): UnifiedValidity {
  switch (combinedStatus) {
    case "valid":
      return "verified";
    case "invalid":
      return "invalid";
    case "risky":
    case "accept_all":
    case "role_based":
      return "risky";
    case "unknown":
    case "not_verified":
    case "provider_error":
    default:
      return "unknown";
  }
}

/**
 * Folds phoneVerification.ts's PhoneVerificationResult onto the SAME
 * vocabulary. Anti-inflation rule applies here too: a format-only pass
 * (`FormatPhoneVerificationProvider`, provider "format_e164") NEVER maps to
 * "verified" — it only proves the string is shaped like a phone number, not
 * that it's a real, reachable line. Only a real carrier/line-type lookup
 * (`AbstractApiPhoneVerificationProvider`, provider "abstract_api")
 * confirming validity maps to "verified".
 */
export function mapPhoneResultToUnifiedValidity(result: PhoneVerificationResult | null | undefined): UnifiedValidity {
  if (!result) return "unknown";
  if (!result.normalized) return "invalid";
  if (!result.isPlausibleE164) return "invalid";
  if (result.provider === "abstract_api") return "verified";
  if (result.provider === "format_e164") return "risky";
  return "unknown";
}

// ---------------------------------------------------------------------------
// Role relevance: defensive read of decision_maker_cache.contacts[].roleClassification
// ---------------------------------------------------------------------------

const ROLE_RELEVANCE_VALUES: readonly RoleRelevanceStatus[] = [
  "decision_maker",
  "influencer",
  "department_contact",
  "unrelated_employee",
  "unknown",
];

export interface RoleRelevanceResult {
  status: RoleRelevanceStatus;
  reason: string | null;
}

/**
 * Reads decision_maker_cache.contacts (a flat jsonb array, see
 * 269_create_decision_maker_cache.sql /
 * 746_add_role_classification_to_decision_maker_cache.sql) looking for a
 * candidate matching this contact's email or name, and surfaces its
 * `roleClassification.category` if present. Never assumes a specific shape
 * beyond "is it there" — if the cache row doesn't exist yet, the array is
 * empty, no candidate matches, or `roleClassification` isn't attached (e.g.
 * because the role-relevance classification pass hasn't run for this
 * organization yet), this returns "unknown" rather than fabricating a
 * guess or throwing.
 */
export async function getRoleRelevanceForContact(
  tenantDb: Pick<PoolClient, "query">,
  params: {
    tenantId: string;
    organizationId: string;
    contactEmail: string | null;
    contactName: string | null;
  },
): Promise<RoleRelevanceResult> {
  try {
    const result = await tenantDb.query<{ contacts: unknown }>(
      `SELECT contacts FROM decision_maker_cache WHERE tenant_id = $1 AND organization_id = $2 LIMIT 1`,
      [params.tenantId, params.organizationId],
    );
    const row = result.rows[0];
    if (!row || !Array.isArray(row.contacts)) return { status: "unknown", reason: null };

    const normalizedEmail = params.contactEmail?.toLowerCase().trim() || null;
    const normalizedName = params.contactName?.toLowerCase().trim() || null;

    const match = (row.contacts as unknown[]).find((candidate) => {
      if (!candidate || typeof candidate !== "object") return false;
      const c = candidate as Record<string, unknown>;
      if (normalizedEmail && typeof c.email === "string" && c.email.toLowerCase().trim() === normalizedEmail) {
        return true;
      }
      if (normalizedName && typeof c.name === "string" && c.name.toLowerCase().trim() === normalizedName) {
        return true;
      }
      return false;
    }) as Record<string, unknown> | undefined;

    if (!match) return { status: "unknown", reason: null };

    const rc = match.roleClassification;
    if (rc && typeof rc === "object") {
      const rcObj = rc as Record<string, unknown>;
      const category = typeof rcObj.category === "string" && (ROLE_RELEVANCE_VALUES as string[]).includes(rcObj.category)
        ? (rcObj.category as RoleRelevanceStatus)
        : "unknown";
      const reason = typeof rcObj.reason === "string" ? rcObj.reason : null;
      return { status: category, reason };
    }
    return { status: "unknown", reason: null };
  } catch {
    // Defensive per this task's instructions: a parallel agent's schema or
    // shape change on decision_maker_cache must never break correspondence
    // verification — role relevance is one optional dimension among many.
    return { status: "unknown", reason: null };
  }
}

// ---------------------------------------------------------------------------
// Orchestration + persistence
// ---------------------------------------------------------------------------

export interface BuildContactCorrespondenceEvidenceInput {
  tenantId: string;
  projectId: string;
  contactId: string;
  organizationId: string;
  contactName: string | null;
  contactEmail: string | null;
  organizationDomain: string | null;
  /** hunterEmailVerification.ts's CombinedVerificationStatus for this
   * contact's current email, supplied by the caller (this module never
   * re-verifies an email itself — see verifyContactEmail in
   * hunterContactDiscovery.ts for that). */
  combinedEmailStatus: string | null;
  /** phoneVerification.ts's PhoneVerificationResult for this contact's
   * current phone, supplied by the caller. Null when no phone was checked
   * (e.g. the contact has no phone number on record). */
  phoneVerification: PhoneVerificationResult | null;
}

export interface ContactCorrespondenceEvidence {
  identityConfidence: IdentityConfidence;
  domainCorrespondence: DomainCorrespondence;
  employmentConfidence: EmploymentConfidence;
  roleRelevanceStatus: RoleRelevanceStatus;
  emailValidity: UnifiedValidity;
  phoneValidity: UnifiedValidity;
  contactFreshnessDays: number | null;
  /** Full structured evidence (every intermediate computation), persisted
   * verbatim to contact_correspondence_evidence.evidence — documents
   * exactly which dimensions passed/failed/unknown, per this task's
   * requirement #5. */
  evidence: Record<string, unknown>;
}

/**
 * Computes every correspondence dimension (never collapsed into one
 * score). Read-only aside from the one `getContactVerificationFreshness`
 * query and the one `decision_maker_cache` read — does not itself verify
 * email/phone or call any external provider.
 */
export async function buildContactCorrespondenceEvidence(
  tenantDb: Pick<PoolClient, "query">,
  input: BuildContactCorrespondenceEvidenceInput,
): Promise<ContactCorrespondenceEvidence> {
  const identity = computeIdentityCorrespondence(input.contactName, input.contactEmail);
  const domainCorrespondence = computeDomainCorrespondence(input.contactEmail, input.organizationDomain);

  const freshness = await getContactVerificationFreshness(tenantDb, {
    tenantId: input.tenantId,
    contactId: input.contactId,
  });
  const employmentConfidence = computeEmploymentConfidence(freshness);

  const roleRelevance = await getRoleRelevanceForContact(tenantDb, {
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    contactEmail: input.contactEmail,
    contactName: input.contactName,
  });

  const emailValidity = mapCombinedStatusToUnifiedValidity(input.combinedEmailStatus);
  const phoneValidity = mapPhoneResultToUnifiedValidity(input.phoneVerification);

  return {
    identityConfidence: identity.identityConfidence,
    domainCorrespondence,
    employmentConfidence,
    roleRelevanceStatus: roleRelevance.status,
    emailValidity,
    phoneValidity,
    contactFreshnessDays: freshness.daysSinceVerified,
    evidence: {
      identity,
      domainCorrespondence,
      freshness,
      roleRelevance,
      combinedEmailStatus: input.combinedEmailStatus,
      phoneVerification: input.phoneVerification,
    },
  };
}

/** Persists one contact_correspondence_evidence row (append-only — never
 * an upsert, same convention as organization_verification_evidence, see
 * companyVerification.ts's recordEvidence). */
export async function persistContactCorrespondenceEvidence(
  tenantDb: Pick<PoolClient, "query">,
  params: { tenantId: string; projectId: string; contactId: string; organizationId: string },
  evidence: ContactCorrespondenceEvidence,
): Promise<void> {
  await tenantDb.query(
    `INSERT INTO contact_correspondence_evidence
       (tenant_id, project_id, contact_id, organization_id, identity_confidence, domain_correspondence,
        employment_confidence, role_relevance_status, email_validity, phone_validity, contact_freshness_days, evidence)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)`,
    [
      params.tenantId,
      params.projectId,
      params.contactId,
      params.organizationId,
      evidence.identityConfidence,
      evidence.domainCorrespondence,
      evidence.employmentConfidence,
      evidence.roleRelevanceStatus,
      evidence.emailValidity,
      evidence.phoneValidity,
      evidence.contactFreshnessDays,
      JSON.stringify(evidence.evidence),
    ],
  );
}

/** Convenience wrapper: builds the evidence and persists it in one call —
 * the entry point most callers want (e.g. a route or a worker step run
 * after a contact's email/phone have already been verified). */
export async function verifyContactCorrespondence(
  tenantDb: Pick<PoolClient, "query">,
  input: BuildContactCorrespondenceEvidenceInput,
): Promise<ContactCorrespondenceEvidence> {
  const evidence = await buildContactCorrespondenceEvidence(tenantDb, input);
  await persistContactCorrespondenceEvidence(
    tenantDb,
    {
      tenantId: input.tenantId,
      projectId: input.projectId,
      contactId: input.contactId,
      organizationId: input.organizationId,
    },
    evidence,
  );
  return evidence;
}
