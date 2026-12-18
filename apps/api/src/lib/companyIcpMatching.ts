import type { PoolClient } from "pg";
import { phraseOverlapsHaystack } from "./icpMatching.js";

/**
 * Structured company-fit (ICP matching) engine for discovered_organizations
 * — the Prospect Intelligence Pipeline sprint's Part 6. Deliberately
 * distinct from icpMatching.ts's matchLeadToIcp (which scores an already-
 * promoted `leads` row's free-text message/custom_fields against an ICP's
 * segment/pain_points/channels): this scores a PRE-lead discovered
 * organization's structured evidence — raw_metadata (OSM tags from the
 * public-directory connector) plus any company_verifications crawl evidence
 * — against the ICP's firmographics (industries/geographies), exclusions,
 * and product/service relevance (segment/pain_points/channels, reusing
 * icpMatching.ts's exact word-overlap primitive rather than a second
 * implementation).
 *
 * Honesty rule (spec: "never invent missing employee counts, revenue, or
 * technology information — unknown information must remain unknown"):
 * every criterion is independently classified matched / unmatched / unknown.
 * Unknown criteria are excluded from the score's denominator entirely — a
 * company with no size data available is never penalized AS IF it failed a
 * size check that was never actually evaluated.
 */

const RULE_VERSION = "company-icp-v1";

export interface CompanyIcpCriterion {
  criterion: string;
  detail: string;
}

export interface CompanyIcpMatchResult {
  score: number;
  matchedCriteria: CompanyIcpCriterion[];
  unmatchedCriteria: CompanyIcpCriterion[];
  unknownCriteria: CompanyIcpCriterion[];
  rejectionReasons: string[];
  evidence: Record<string, unknown>;
  ruleVersion: string;
}

export interface MatchableOrganization {
  name: string;
  domain: string | null;
  raw_metadata?: Record<string, unknown> | null;
}

export interface MatchableIcpProfile {
  segment?: string | null;
  pain_points?: string[] | null;
  channels?: string[] | null;
  exclusions?: string[] | null;
  firmographics?: { industries?: string[]; geographies?: string[] } | null;
}

export interface LatestVerificationEvidence {
  extracted_description: string | null;
  extracted_evidence: { textSample?: string } | null;
}

/** OSM raw_metadata tag keys that carry an industry-ish signal (see
 * publicDirectoryConnector.ts's category mapping — these are the tags the
 * connector itself preserves verbatim from Overpass). */
const INDUSTRY_TAG_KEYS = ["shop", "office", "amenity", "craft", "industry", "healthcare"];
const GEOGRAPHY_TAG_KEYS = ["addr:city", "addr:state", "addr:country", "addr:postcode"];

function collectTagValues(rawMetadata: Record<string, unknown> | null | undefined, keys: string[]): string[] {
  if (!rawMetadata) return [];
  const tags = (rawMetadata.tags && typeof rawMetadata.tags === "object" ? rawMetadata.tags : rawMetadata) as Record<
    string,
    unknown
  >;
  return keys
    .map((k) => tags[k])
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0);
}

function buildCompanyHaystack(org: MatchableOrganization, verification: LatestVerificationEvidence | null): string {
  const parts: string[] = [org.name];
  if (org.raw_metadata) parts.push(JSON.stringify(org.raw_metadata));
  if (verification?.extracted_description) parts.push(verification.extracted_description);
  if (verification?.extracted_evidence?.textSample) parts.push(verification.extracted_evidence.textSample);
  return parts.join(" \n ");
}

/**
 * Deterministic structured scoring of one discovered organization against
 * one ICP profile. Weights (documented here, the whole "model", same
 * convention as icpMatching.ts): industry fit 40, geography fit 30,
 * product/service relevance 30 — each counted only when actually
 * evaluable (not unknown); the raw sum is then rescaled against the sum of
 * evaluable weights so an organization with, say, only product/service
 * evidence available is scored out of that 30, not silently out of 100.
 * Exclusions short-circuit to a score of 0 regardless of any other match —
 * a high score must never bypass mandatory exclusion criteria.
 */
export function scoreCompanyAgainstIcp(
  org: MatchableOrganization,
  icpProfile: MatchableIcpProfile,
  verification: LatestVerificationEvidence | null,
): CompanyIcpMatchResult {
  const haystack = buildCompanyHaystack(org, verification);
  const matchedCriteria: CompanyIcpCriterion[] = [];
  const unmatchedCriteria: CompanyIcpCriterion[] = [];
  const unknownCriteria: CompanyIcpCriterion[] = [];
  const rejectionReasons: string[] = [];

  for (const exclusion of icpProfile.exclusions ?? []) {
    if (!exclusion || exclusion.trim().length === 0) continue;
    if (phraseOverlapsHaystack(exclusion, haystack)) {
      rejectionReasons.push(`Matches this ICP's exclusion criterion: "${exclusion}"`);
    }
  }
  if (rejectionReasons.length > 0) {
    return {
      score: 0,
      matchedCriteria,
      unmatchedCriteria,
      unknownCriteria: [{ criterion: "industry", detail: "not evaluated — excluded" }],
      rejectionReasons,
      evidence: { haystackPreview: haystack.slice(0, 300) },
      ruleVersion: RULE_VERSION,
    };
  }

  let earnedWeight = 0;
  let evaluableWeight = 0;

  // Industry fit (weight 40)
  const icpIndustries = (icpProfile.firmographics?.industries ?? []).filter(Boolean);
  const orgIndustryTags = collectTagValues(org.raw_metadata, INDUSTRY_TAG_KEYS);
  if (icpIndustries.length === 0) {
    unknownCriteria.push({ criterion: "industry", detail: "This ICP has no configured target industries to check against." });
  } else if (orgIndustryTags.length === 0 && !verification?.extracted_description) {
    unknownCriteria.push({ criterion: "industry", detail: "No industry signal is available for this company yet (no directory tags, no verified website evidence)." });
  } else {
    evaluableWeight += 40;
    const matchedIndustry = icpIndustries.find((ind) => phraseOverlapsHaystack(ind, haystack));
    if (matchedIndustry) {
      earnedWeight += 40;
      matchedCriteria.push({ criterion: "industry", detail: `Evidence mentions this ICP's target industry: "${matchedIndustry}"` });
    } else {
      unmatchedCriteria.push({ criterion: "industry", detail: `No evidence found for any of this ICP's target industries (${icpIndustries.join(", ")})` });
    }
  }

  // Geography fit (weight 30)
  const icpGeographies = (icpProfile.firmographics?.geographies ?? []).filter(Boolean);
  const orgGeoTags = collectTagValues(org.raw_metadata, GEOGRAPHY_TAG_KEYS);
  if (icpGeographies.length === 0) {
    unknownCriteria.push({ criterion: "geography", detail: "This ICP has no configured target geographies to check against." });
  } else if (orgGeoTags.length === 0) {
    unknownCriteria.push({ criterion: "geography", detail: "No location data is available for this company yet." });
  } else {
    evaluableWeight += 30;
    const geoHaystack = orgGeoTags.join(" ");
    const matchedGeo = icpGeographies.find((g) => phraseOverlapsHaystack(g, geoHaystack));
    if (matchedGeo) {
      earnedWeight += 30;
      matchedCriteria.push({ criterion: "geography", detail: `Company location matches this ICP's target geography: "${matchedGeo}"` });
    } else {
      unmatchedCriteria.push({ criterion: "geography", detail: `Company location (${orgGeoTags.join(", ")}) does not match any of this ICP's target geographies (${icpGeographies.join(", ")})` });
    }
  }

  // Product/service + business-problem relevance (weight 30) — reuses the
  // exact same word-overlap rule icpMatching.ts applies to leads, against
  // this organization's crawled evidence instead.
  const relevancePhrases = [icpProfile.segment, ...(icpProfile.pain_points ?? []), ...(icpProfile.channels ?? [])].filter(
    (p): p is string => Boolean(p && p.trim().length > 0),
  );
  if (relevancePhrases.length === 0) {
    unknownCriteria.push({ criterion: "product_service_relevance", detail: "This ICP has no segment, pain points, or channels configured to check relevance against." });
  } else if (!verification?.extracted_description && !verification?.extracted_evidence?.textSample) {
    unknownCriteria.push({ criterion: "product_service_relevance", detail: "No website evidence has been crawled yet for this company — relevance cannot be evaluated from directory tags alone." });
  } else {
    evaluableWeight += 30;
    const matched = relevancePhrases.filter((p) => phraseOverlapsHaystack(p, haystack));
    if (matched.length > 0) {
      earnedWeight += 30;
      matchedCriteria.push({ criterion: "product_service_relevance", detail: `Website evidence mentions: ${matched.join(", ")}` });
    } else {
      unmatchedCriteria.push({ criterion: "product_service_relevance", detail: "Website evidence does not mention this ICP's segment, pain points, or channels." });
    }
  }

  const score = evaluableWeight > 0 ? Math.round((earnedWeight / evaluableWeight) * 100) : 0;

  return {
    score,
    matchedCriteria,
    unmatchedCriteria,
    unknownCriteria,
    rejectionReasons,
    evidence: { haystackPreview: haystack.slice(0, 300), evaluableWeight, earnedWeight },
    ruleVersion: RULE_VERSION,
  };
}

export interface CompanyIcpScoreRow {
  id: string;
  organization_id: string;
  icp_profile_id: string;
  score: string | number;
  matched_criteria: CompanyIcpCriterion[];
  unmatched_criteria: CompanyIcpCriterion[];
  unknown_criteria: CompanyIcpCriterion[];
  rejection_reasons: string[];
  evidence: Record<string, unknown>;
  rule_version: string;
  computed_at: string;
}

/**
 * Loads the organization, the ICP profile, and the latest
 * company_verifications row (if any), scores them, and upserts into
 * company_icp_scores (720_create_prospect_pipeline_tables.sql). Idempotent
 * — a retried pipeline run re-scores in place rather than accumulating
 * duplicate rows (UNIQUE (organization_id, icp_profile_id)).
 */
export async function matchOrganizationToIcp(
  tenantDb: Pick<PoolClient, "query">,
  tenantId: string,
  projectId: string,
  organizationId: string,
  icpProfileId: string,
): Promise<CompanyIcpScoreRow> {
  const orgResult = await tenantDb.query(
    `SELECT name, domain, raw_metadata FROM discovered_organizations WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
    [organizationId, tenantId, projectId],
  );
  if (orgResult.rowCount === 0) throw new Error(`discovered_organizations row ${organizationId} not found`);
  const org = orgResult.rows[0] as MatchableOrganization;

  const icpResult = await tenantDb.query(
    `SELECT segment, pain_points, channels, exclusions, firmographics FROM icp_profiles WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
    [icpProfileId, tenantId, projectId],
  );
  if (icpResult.rowCount === 0) throw new Error(`icp_profiles row ${icpProfileId} not found`);
  const icpProfile = icpResult.rows[0] as MatchableIcpProfile;

  const verificationResult = await tenantDb.query(
    `SELECT extracted_description, extracted_evidence FROM company_verifications
     WHERE organization_id = $1 AND tenant_id = $2 ORDER BY verified_at DESC LIMIT 1`,
    [organizationId, tenantId],
  );
  const verification = (verificationResult.rows[0] ?? null) as LatestVerificationEvidence | null;

  const match = scoreCompanyAgainstIcp(org, icpProfile, verification);

  const upserted = await tenantDb.query(
    `INSERT INTO company_icp_scores
       (tenant_id, project_id, organization_id, icp_profile_id, score, matched_criteria, unmatched_criteria, unknown_criteria, rejection_reasons, evidence, rule_version, computed_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9::jsonb, $10::jsonb, $11, now())
     ON CONFLICT (organization_id, icp_profile_id) DO UPDATE SET
       score = EXCLUDED.score,
       matched_criteria = EXCLUDED.matched_criteria,
       unmatched_criteria = EXCLUDED.unmatched_criteria,
       unknown_criteria = EXCLUDED.unknown_criteria,
       rejection_reasons = EXCLUDED.rejection_reasons,
       evidence = EXCLUDED.evidence,
       rule_version = EXCLUDED.rule_version,
       computed_at = EXCLUDED.computed_at
     RETURNING *`,
    [
      tenantId,
      projectId,
      organizationId,
      icpProfileId,
      match.score,
      JSON.stringify(match.matchedCriteria),
      JSON.stringify(match.unmatchedCriteria),
      JSON.stringify(match.unknownCriteria),
      JSON.stringify(match.rejectionReasons),
      JSON.stringify(match.evidence),
      match.ruleVersion,
    ],
  );

  return upserted.rows[0] as CompanyIcpScoreRow;
}
