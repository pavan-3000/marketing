/**
 * Four-dimensional explainable scoring (Discovery Quality Phase 2).
 *
 * The existing combined score — icpMatching.ts's matchLeadToIcp (scores a
 * promoted `leads` row's free text against segment/pain_points/channels,
 * 0-100) and companyIcpMatching.ts's scoreCompanyAgainstIcp (scores a
 * pre-lead discovered_organizations row's structured evidence, also 0-100,
 * persisted to company_icp_scores) — stays exactly as-is and keeps being the
 * single number existing consumers (qualified_leads.evidence,
 * IcpWorkspacePage.tsx's match display, etc.) read. HOW THAT COMBINED SCORE
 * IS DERIVED (documented here per the spec's explicit requirement): it is a
 * weighted rescaled sum over industry fit (40) + geography fit (30) +
 * product/service relevance (30), where any criterion with no available
 * evidence is excluded from BOTH the numerator and denominator (never
 * counted as a failure) — see companyIcpMatching.ts's own doc comment for
 * the full weight breakdown.
 *
 * This module adds four INDEPENDENT, separately-stored, separately-
 * explainable dimensions alongside that combined score — never replacing
 * it, never feeding back into qualification (leadQualification.ts's strict
 * 3-requirement AND gate is completely untouched by this file; a high
 * average across these four dimensions NEVER auto-qualifies a lead):
 *
 *   1. ICP Fit            — delegates to companyIcpMatching.ts's
 *                            scoreCompanyAgainstIcp verbatim (reuse, not a
 *                            second rule engine).
 *   2. Contact Relevance   — deterministic, rule-based title/seniority
 *                            tiering against the ICP's configured
 *                            decision_maker_titles (or a sensible default
 *                            list) — no LLM call needed for this judgment.
 *   3. Data Confidence     — deterministic combination of organization
 *                            source_confidence, website_status (Phase 1),
 *                            and contact verification_status.
 *   4. Buying Intent       — reuses buying_intent_signals rows already
 *                            scanned for this organization (Phase 4 of the
 *                            earlier "AI Prospect Intelligence & Buying
 *                            Intent Engine" sprint, buyingIntentSignals.ts).
 *                            When nothing has ever been scanned for this
 *                            organization, this is honestly 'not_evaluated'
 *                            (score null) — missing evidence is never
 *                            scored as "low intent", and nothing here is
 *                            ever fabricated by an LLM guess.
 *
 * Every dimension's `status` is 'evaluated' | 'not_evaluated' specifically
 * so a 0 score is never confused with "never actually checked" — the same
 * honesty convention this codebase already uses elsewhere
 * (NotConfiguredError, decision_maker_cache.status = 'not_configured', ...).
 */

import type pg from "pg";
import { scoreCompanyAgainstIcp, type MatchableOrganization, type MatchableIcpProfile, type LatestVerificationEvidence } from "./companyIcpMatching.js";

const RULE_VERSION = "explainable-scoring-v1";

export interface ScoreReason {
  criterion: string;
  detail: string;
}

export interface DimensionScore {
  score: number | null;
  status: "evaluated" | "not_evaluated";
  reasons: ScoreReason[];
}

export interface ExplainableScores {
  icpFit: DimensionScore;
  contactRelevance: DimensionScore;
  dataConfidence: DimensionScore;
  buyingIntent: DimensionScore;
  ruleVersion: string;
}

/** Built-in fallback decision-maker title tiers, reused when no ICP has
 * configured `decision_maker_titles` — same convention as
 * apolloDecisionMakerProvider.ts's DEFAULT_DECISION_MAKER_TITLES, extended
 * with explicit seniority tiers for scoring (that file's list is flat / OR
 * only, it doesn't rank). */
const TITLE_TIERS: { score: number; keywords: string[] }[] = [
  { score: 100, keywords: ["owner", "founder", "co-founder", "ceo", "president"] },
  { score: 80, keywords: ["vp", "vice president", "general manager", "managing director", "director"] },
  { score: 65, keywords: ["head of"] },
  { score: 45, keywords: ["manager", "lead"] },
];

function scoreTitleAgainstTiers(title: string, configuredTitles: string[] | null): { score: number; matchedTier: string } | null {
  const lower = title.toLowerCase();
  // An ICP-configured title list is the strongest signal — an exact
  // substring match against it scores a flat 90 (this title is literally
  // what this tenant said they're looking for).
  if (configuredTitles && configuredTitles.length > 0) {
    const matched = configuredTitles.find((t) => t && lower.includes(t.toLowerCase()));
    if (matched) return { score: 90, matchedTier: `configured ICP decision-maker title "${matched}"` };
  }
  for (const tier of TITLE_TIERS) {
    const matched = tier.keywords.find((k) => lower.includes(k));
    if (matched) return { score: tier.score, matchedTier: `built-in seniority keyword "${matched}"` };
  }
  return null;
}

interface ContactCandidate {
  name: string;
  title: string | null;
}

/** Dimension 2: Contact Relevance Score. Deterministic rule-based title
 * tiering — never an LLM call, since "is this title senior" is a defensible
 * rule-based judgment, not one requiring real AI evaluation. */
export function computeContactRelevanceScore(
  candidates: ContactCandidate[],
  configuredTitles: string[] | null,
): DimensionScore {
  const titled = candidates.filter((c) => c.title && c.title.trim().length > 0);
  if (titled.length === 0) {
    return {
      score: null,
      status: "not_evaluated",
      reasons: [{ criterion: "contact_relevance", detail: "No decision-maker candidate with a known title/role is on file yet — relevance cannot be judged without a title." }],
    };
  }

  let best: { score: number; matchedTier: string; name: string; title: string } | null = null;
  const reasons: ScoreReason[] = [];
  for (const c of titled) {
    const result = scoreTitleAgainstTiers(c.title!, configuredTitles);
    if (result && (!best || result.score > best.score)) {
      best = { ...result, name: c.name, title: c.title! };
    }
  }

  if (!best) {
    return {
      score: 20,
      status: "evaluated",
      reasons: [
        { criterion: "contact_relevance", detail: `${titled.length} contact(s) on file, but none of their titles (${titled.map((c) => c.title).join(", ")}) match any known decision-maker seniority keyword or this ICP's configured titles.` },
      ],
    };
  }

  reasons.push({
    criterion: "contact_relevance",
    detail: `${best.name} (${best.title}) matched ${best.matchedTier}.`,
  });
  return { score: best.score, status: "evaluated", reasons };
}

interface DataConfidenceInput {
  sourceConfidence: "verified" | "inferred" | "unconfirmed";
  websiteStatus: "verified" | "unverified" | "unavailable";
  hasVerifiedContact: boolean;
  hasAnyContact: boolean;
}

/** Dimension 3: Data Confidence Score. Deterministic — evidence quality
 * about the RECORD itself (is this a real, verifiable organization with a
 * real, verifiable website and a real, verifiable contact), not about fit
 * or intent. Always 'evaluated' — the organization row always exists by
 * definition of being scored, so there's always something to report, even
 * when every sub-signal is at its weakest ("unconfirmed"/"unavailable"). */
export function computeDataConfidenceScore(input: DataConfidenceInput): DimensionScore {
  const reasons: ScoreReason[] = [];
  let score = 0;

  const orgPoints = input.sourceConfidence === "verified" ? 40 : input.sourceConfidence === "inferred" ? 20 : 0;
  score += orgPoints;
  reasons.push({ criterion: "organization_source_confidence", detail: `Organization source_confidence is "${input.sourceConfidence}" (${orgPoints}/40 points).` });

  const websitePoints = input.websiteStatus === "verified" ? 30 : input.websiteStatus === "unverified" ? 10 : 0;
  score += websitePoints;
  reasons.push({ criterion: "website_status", detail: `Official-website status is "${input.websiteStatus}" (${websitePoints}/30 points).` });

  const contactPoints = input.hasVerifiedContact ? 30 : input.hasAnyContact ? 10 : 0;
  score += contactPoints;
  reasons.push({
    criterion: "contact_verification",
    detail: input.hasVerifiedContact
      ? "A verified contact (verified email/phone) is on file (30/30 points)."
      : input.hasAnyContact
        ? "Contact(s) are on file but none are independently verified (10/30 points)."
        : "No contact is on file yet (0/30 points).",
  });

  return { score, status: "evaluated", reasons };
}

interface BuyingIntentSignalRow {
  intent_classification: "strong" | "moderate" | "weak" | "unverified";
  signal_category: string;
  source_url: string;
  confidence_score: number;
}

const INTENT_CLASSIFICATION_SCORE: Record<BuyingIntentSignalRow["intent_classification"], number> = {
  strong: 90,
  moderate: 65,
  weak: 35,
  unverified: 15,
};

/** Dimension 4: Buying Intent Score. Reuses buying_intent_signals rows
 * already scanned for this organization (buyingIntentSignals.ts) — never
 * runs a new scan itself (that is a deliberate, explicit, rate-limited user
 * action elsewhere), and never fabricates a signal. Absence of any scanned
 * signal is 'not_evaluated', never a low/zero score — missing evidence is
 * not evidence of low intent. */
export function computeBuyingIntentScore(signals: BuyingIntentSignalRow[]): DimensionScore {
  if (signals.length === 0) {
    return {
      score: null,
      status: "not_evaluated",
      reasons: [{ criterion: "buying_intent", detail: "No buying-intent scan has been run for this organization yet — this is not evidence of low intent, it is simply unscored." }],
    };
  }

  const best = signals.reduce((a, b) => (INTENT_CLASSIFICATION_SCORE[b.intent_classification] > INTENT_CLASSIFICATION_SCORE[a.intent_classification] ? b : a));
  const score = INTENT_CLASSIFICATION_SCORE[best.intent_classification];
  return {
    score,
    status: "evaluated",
    reasons: [
      {
        criterion: "buying_intent",
        detail: `Strongest real signal found: "${best.signal_category}" classified "${best.intent_classification}" (confidence ${best.confidence_score}) at ${best.source_url}.`,
      },
      { criterion: "buying_intent_signal_count", detail: `${signals.length} total real buying-intent signal(s) on file for this organization.` },
    ],
  };
}

function icpMatchToDimension(match: ReturnType<typeof scoreCompanyAgainstIcp>): DimensionScore {
  if (match.rejectionReasons.length > 0) {
    return {
      score: 0,
      status: "evaluated",
      reasons: match.rejectionReasons.map((r) => ({ criterion: "icp_exclusion", detail: r })),
    };
  }
  const reasons = [
    ...match.matchedCriteria.map((c) => ({ criterion: c.criterion, detail: c.detail })),
    ...match.unmatchedCriteria.map((c) => ({ criterion: c.criterion, detail: c.detail })),
  ];
  if (reasons.length === 0) {
    return {
      score: null,
      status: "not_evaluated",
      reasons: match.unknownCriteria.map((c) => ({ criterion: c.criterion, detail: c.detail })),
    };
  }
  return { score: match.score, status: "evaluated", reasons };
}

export interface ComputeExplainableScoresResult extends ExplainableScores {
  organizationId: string;
  icpProfileId: string | null;
}

/**
 * Computes all four dimensions for one discovered_organizations row and
 * upserts the result into lead_scoring_dimensions (migration 724). Read-only
 * with respect to qualification — never writes qualified_leads.
 */
export async function computeAndPersistExplainableScores(
  tenantDb: Pick<pg.PoolClient, "query">,
  tenantId: string,
  projectId: string,
  organizationId: string,
  icpProfileId?: string | null,
): Promise<ComputeExplainableScoresResult> {
  const orgResult = await tenantDb.query(
    `SELECT name, domain, source_confidence, website_status, raw_metadata FROM discovered_organizations WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
    [organizationId, tenantId, projectId],
  );
  if (orgResult.rowCount === 0) throw new Error(`discovered_organizations row ${organizationId} not found`);
  const org = orgResult.rows[0] as MatchableOrganization & { source_confidence: "verified" | "inferred" | "unconfirmed"; website_status: "verified" | "unverified" | "unavailable" };

  let resolvedIcpProfileId = icpProfileId ?? null;
  if (!resolvedIcpProfileId) {
    const primary = await tenantDb.query<{ id: string }>(
      `SELECT id FROM icp_profiles WHERE tenant_id = $1 AND project_id = $2 AND status = 'approved' ORDER BY is_primary DESC, updated_at DESC LIMIT 1`,
      [tenantId, projectId],
    );
    resolvedIcpProfileId = primary.rows[0]?.id ?? null;
  }

  let icpFit: DimensionScore = { score: null, status: "not_evaluated", reasons: [{ criterion: "icp_fit", detail: "No approved ICP profile is configured for this project yet." }] };
  let configuredTitles: string[] | null = null;
  if (resolvedIcpProfileId) {
    const icpResult = await tenantDb.query(
      `SELECT segment, pain_points, channels, exclusions, firmographics, decision_maker_titles FROM icp_profiles WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
      [resolvedIcpProfileId, tenantId, projectId],
    );
    if (icpResult.rowCount && icpResult.rowCount > 0) {
      const icpProfile = icpResult.rows[0] as MatchableIcpProfile & { decision_maker_titles: string[] | null };
      configuredTitles = icpProfile.decision_maker_titles ?? null;
      const verificationResult = await tenantDb.query(
        `SELECT extracted_description, extracted_evidence FROM company_verifications WHERE organization_id = $1 AND tenant_id = $2 ORDER BY verified_at DESC LIMIT 1`,
        [organizationId, tenantId],
      );
      const verification = (verificationResult.rows[0] ?? null) as LatestVerificationEvidence | null;
      const match = scoreCompanyAgainstIcp(org, icpProfile, verification);
      icpFit = icpMatchToDimension(match);
    }
  }

  const cacheResult = await tenantDb.query<{ contacts: ContactCandidate[] }>(
    `SELECT contacts FROM decision_maker_cache WHERE organization_id = $1 AND tenant_id = $2`,
    [organizationId, tenantId],
  );
  const decisionMakerContacts = cacheResult.rows[0]?.contacts ?? [];
  const contactsResult = await tenantDb.query<{ id: string; name: string | null; verification_status: string }>(
    `SELECT id, name, verification_status FROM discovered_contacts WHERE organization_id = $1 AND tenant_id = $2`,
    [organizationId, tenantId],
  );
  const discoveredContacts = contactsResult.rows;

  const contactRelevance = computeContactRelevanceScore(
    decisionMakerContacts.map((c) => ({ name: c.name, title: c.title ?? null })),
    configuredTitles,
  );

  const dataConfidence = computeDataConfidenceScore({
    sourceConfidence: org.source_confidence,
    websiteStatus: org.website_status,
    hasVerifiedContact: discoveredContacts.some((c) => c.verification_status === "verified"),
    hasAnyContact: discoveredContacts.length > 0,
  });

  const signalsResult = await tenantDb.query<BuyingIntentSignalRow>(
    `SELECT intent_classification, signal_category, source_url, confidence_score FROM buying_intent_signals WHERE organization_id = $1 AND tenant_id = $2`,
    [organizationId, tenantId],
  );
  const buyingIntent = computeBuyingIntentScore(signalsResult.rows);

  await tenantDb.query(
    `INSERT INTO lead_scoring_dimensions
       (tenant_id, project_id, organization_id, icp_profile_id,
        icp_fit_score, icp_fit_status, icp_fit_evidence,
        contact_relevance_score, contact_relevance_status, contact_relevance_evidence,
        data_confidence_score, data_confidence_status, data_confidence_evidence,
        buying_intent_score, buying_intent_status, buying_intent_evidence,
        rule_version, computed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10::jsonb, $11, $12, $13::jsonb, $14, $15, $16::jsonb, $17, now())
     ON CONFLICT (organization_id) DO UPDATE SET
       icp_profile_id = EXCLUDED.icp_profile_id,
       icp_fit_score = EXCLUDED.icp_fit_score,
       icp_fit_status = EXCLUDED.icp_fit_status,
       icp_fit_evidence = EXCLUDED.icp_fit_evidence,
       contact_relevance_score = EXCLUDED.contact_relevance_score,
       contact_relevance_status = EXCLUDED.contact_relevance_status,
       contact_relevance_evidence = EXCLUDED.contact_relevance_evidence,
       data_confidence_score = EXCLUDED.data_confidence_score,
       data_confidence_status = EXCLUDED.data_confidence_status,
       data_confidence_evidence = EXCLUDED.data_confidence_evidence,
       buying_intent_score = EXCLUDED.buying_intent_score,
       buying_intent_status = EXCLUDED.buying_intent_status,
       buying_intent_evidence = EXCLUDED.buying_intent_evidence,
       rule_version = EXCLUDED.rule_version,
       computed_at = EXCLUDED.computed_at`,
    [
      tenantId,
      projectId,
      organizationId,
      resolvedIcpProfileId,
      icpFit.score,
      icpFit.status,
      JSON.stringify(icpFit.reasons),
      contactRelevance.score,
      contactRelevance.status,
      JSON.stringify(contactRelevance.reasons),
      dataConfidence.score,
      dataConfidence.status,
      JSON.stringify(dataConfidence.reasons),
      buyingIntent.score,
      buyingIntent.status,
      JSON.stringify(buyingIntent.reasons),
      RULE_VERSION,
    ],
  );

  return { organizationId, icpProfileId: resolvedIcpProfileId, icpFit, contactRelevance, dataConfidence, buyingIntent, ruleVersion: RULE_VERSION };
}
