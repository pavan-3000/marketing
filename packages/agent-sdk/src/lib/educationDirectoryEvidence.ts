import type { OfficialDirectorySource, DirectoryLookupOutcome } from "../connectors/officialDirectorySource.js";

/**
 * Writes an `organization_verification_evidence` row for a result from an
 * OfficialDirectorySource (747_add_official_directory_match_evidence_type.sql
 * added the 'official_directory_match' evidence_type this uses). This is an
 * ADDITIONAL evidence producer, not a parallel verification engine: it
 * writes into the exact same table apps/worker's companyVerification.ts's
 * own `recordEvidence()` writes into, with the identical column set and
 * insert shape (reused deliberately, not reinvented). It never writes to
 * discovered_organizations.verification_state or .website_status itself —
 * that remains companyVerification.ts's own state machine's job; this only
 * adds one more row of evidence for it (or a human reviewer) to read.
 *
 * Never called when `outcome.status` is "not_configured" or
 * "source_unreachable" — those are environment/connectivity facts about
 * THIS lookup attempt, not evidence about the organization, and recording
 * them as 'inconclusive'/'failed_attempt' rows would be noise at best and
 * misleading at worst. Callers should simply skip evidence-writing for
 * those statuses (see recordDirectoryEvidenceIfApplicable below, which
 * encodes that rule once rather than leaving it to every call site).
 *
 * Lives in packages/agent-sdk (not apps/api/src/lib, where it originated)
 * so both apps/api and apps/worker can call it directly — same reasoning as
 * officialDirectorySource.ts/aisheDirectoryConnector.ts living here (see
 * this package's index.ts header comment). It intentionally avoids a
 * dependency on the `pg` package: `QueryableDb` below is a minimal
 * structural subset any real pg Pool/PoolClient already satisfies.
 */

export interface QueryableDb {
  query(sql: string, params?: unknown[]): Promise<unknown>;
}

export interface OrganizationIdentity {
  tenantId: string;
  projectId: string;
  organizationId: string;
}

function buildExtractedClaim(source: OfficialDirectorySource, outcome: DirectoryLookupOutcome): string | null {
  if (outcome.status === "matched" && outcome.record) {
    const r = outcome.record;
    const parts = [
      `Name: ${r.publishedName}`,
      r.category ? `Category: ${r.category}` : null,
      r.location ? `Location: ${r.location}` : null,
      r.recognitionStatus ? r.recognitionStatus : null,
      r.sourceIdentifier ? `Source ID: ${r.sourceIdentifier}` : null,
    ].filter((p): p is string => p !== null);
    return `${source.displayName} match — ${parts.join("; ")}`;
  }
  if (outcome.status === "no_match") {
    return `${source.displayName}: no matching institution found.`;
  }
  return null;
}

function mapVerificationResult(
  outcome: DirectoryLookupOutcome,
): "supports" | "contradicts" | "inconclusive" {
  if (outcome.status === "matched") return "supports";
  if (outcome.status === "no_match") return "inconclusive";
  // not_configured / source_unreachable are filtered out before this is
  // called (see recordDirectoryEvidenceIfApplicable), but map conservatively
  // if ever invoked directly.
  return "inconclusive";
}

function mapConfidence(outcome: DirectoryLookupOutcome): "high" | "medium" | "low" {
  if (outcome.status !== "matched") return "low";
  // A single directory field match corroborates identity but is
  // deliberately never "high" on its own — it is ADDITIONAL evidence
  // alongside companyVerification.ts's own crawl-based checks, not a
  // standalone proof of identity. Ambiguous matches (reason set on a
  // "matched" outcome, per aisheDirectoryConnector.ts's convention) are the
  // same "medium" tier — there is no finer grade to drop an ambiguous match
  // to below a clean one without inventing a confidence level this source
  // doesn't actually support.
  return "medium";
}

/**
 * Inserts exactly one organization_verification_evidence row, using the same
 * column order/shape as companyVerification.ts's recordEvidence().
 */
export async function recordDirectoryEvidence(
  tenantDb: QueryableDb,
  org: OrganizationIdentity,
  source: OfficialDirectorySource,
  outcome: DirectoryLookupOutcome,
): Promise<void> {
  await tenantDb.query(
    `INSERT INTO organization_verification_evidence
       (tenant_id, project_id, organization_id, evidence_type, evidence_url, source_provider,
        extracted_claim, evidence_snippet, verification_result, confidence, rejection_reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      org.tenantId,
      org.projectId,
      org.organizationId,
      "official_directory_match",
      outcome.sourceUrl,
      source.name,
      buildExtractedClaim(source, outcome),
      outcome.freshnessNote,
      mapVerificationResult(outcome),
      mapConfidence(outcome),
      outcome.reason,
    ],
  );
}

/**
 * Entry point for callers: runs the lookup and writes evidence only when the
 * outcome is actually evidence about the organization ("matched"/"no_match")
 * — "not_configured"/"source_unreachable" are silently skipped rather than
 * written as misleading rows. Returns the outcome either way so the caller
 * can log/report on configuration gaps without those gaps polluting the
 * evidence ledger.
 */
export async function recordDirectoryEvidenceIfApplicable(
  tenantDb: QueryableDb,
  org: OrganizationIdentity,
  source: OfficialDirectorySource,
  institutionName: string,
  geography?: { state?: string; district?: string; city?: string },
): Promise<DirectoryLookupOutcome> {
  const outcome = await source.lookup(institutionName, geography);
  if (outcome.status === "matched" || outcome.status === "no_match") {
    await recordDirectoryEvidence(tenantDb, org, source, outcome);
  }
  return outcome;
}
