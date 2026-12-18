import type pg from "pg";
import { z } from "zod";
import { getLlmProvider } from "./llmProvider.js";
import { isLlmBudgetExceeded, recordLlmUsage } from "./llmBudget.js";
import { logger } from "./logger.js";
import { gatherIcpGenerationContext, summarizeIcpGenerationContext } from "./icpGenerator.js";
import {
  extractFirmographicProfile,
  computeIcpOverlap,
  ICP_OVERLAP_OVERLAPPING_THRESHOLD,
  type IcpOverlapResult,
  type IcpProfileRowLike,
} from "./icpOverlapDetection.js";
import { computeIcpConversionPerformance, computeIcpDiscoveryPerformance } from "./icpRefinement.js";

/**
 * "AI ICP Strategy and Gap Analysis" (ICP Strategy & Management redesign,
 * spec section 2). The deterministic half (duplicate/overlap detection via
 * icpOverlapDetection.ts, and an "approved ICP with zero real evidence yet"
 * check via icpRefinement.ts) is ALWAYS computed and ALWAYS available, with
 * or without an LLM — this is the part that directly answers the sprint's
 * stated problem (duplicate/overlapping ICPs). An LLM call (same
 * not_configured/budget_exceeded/error/ok status union and one-retry
 * structured-JSON pattern as icpGenerator.ts — reused, not duplicated) is
 * layered on top ONLY to turn those real facts plus the real business
 * profile into prioritized, explained recommendations; when no provider is
 * configured (or it fails), the deterministic facts are returned directly as
 * recommendations instead — same two-tier honesty pattern as
 * growthIntelligenceSummary.ts's executive summary. This module never
 * writes to the database and never auto-applies anything — every
 * recommendation is for a human to review via the existing
 * approve/archive/edit endpoints.
 */

export type IcpRecommendationType = "improve_existing" | "create_new" | "merge_or_archive";

export interface IcpRecommendation {
  type: IcpRecommendationType;
  title: string;
  reasoning: string;
  /** icp_profiles.id values this recommendation is about — empty for a
   * genuinely new segment suggestion (there's nothing existing to point
   * at). */
  relatedIcpProfileIds: string[];
  /** Concrete, real facts backing this recommendation (an overlap
   * percentage, a "0 prospects discovered" count, a quoted real product/
   * service term) — never a vague justification. */
  evidence: string[];
}

export type IcpGapAnalysisStatus = "ok" | "not_configured" | "budget_exceeded" | "error";

export interface IcpGapAnalysisResult {
  status: IcpGapAnalysisStatus;
  source: "ai_generated" | "deterministic_fallback";
  message: string | null;
  recommendations: IcpRecommendation[];
  /** Every existing-pair overlap at/above the "overlapping" threshold — the
   * raw deterministic facts a recommendation's evidence refers back to,
   * always present regardless of LLM availability. */
  overlapPairs: IcpOverlapPairFact[];
}

interface ExistingIcpRow extends IcpProfileRowLike {
  id: string;
  name: string;
  status: "draft" | "approved" | "archived";
}

/** An overlap fact between two EXISTING profiles — unlike IcpOverlapResult
 * (which only names the "other" side, since findOverlappingIcps's caller
 * always knows its own candidate), a pairwise fact among existing profiles
 * needs both ids explicitly. */
export interface IcpOverlapPairFact extends IcpOverlapResult {
  candidateProfileId: string;
  candidateProfileName: string;
}

/** Every unique pair (i<j) among non-archived profiles whose overlap clears
 * ICP_OVERLAP_OVERLAPPING_THRESHOLD — the deterministic core this whole
 * feature exists to surface. */
function computeOverlapPairs(profiles: ExistingIcpRow[]): IcpOverlapPairFact[] {
  const normalized = profiles.map((p) => ({ row: p, profile: extractFirmographicProfile(p) }));
  const pairs: IcpOverlapPairFact[] = [];
  for (let i = 0; i < normalized.length; i++) {
    for (let j = i + 1; j < normalized.length; j++) {
      const result = computeIcpOverlap(normalized[i].profile, normalized[j].profile);
      if (result.overlapScore >= ICP_OVERLAP_OVERLAPPING_THRESHOLD) {
        pairs.push({ ...result, candidateProfileId: normalized[i].row.id, candidateProfileName: normalized[i].row.name });
      }
    }
  }
  return pairs.sort((a, b) => b.overlapScore - a.overlapScore);
}

/** The deterministic recommendation set — always computed, and what's
 * returned verbatim when no LLM is configured/available. */
function buildDeterministicRecommendations(
  profiles: ExistingIcpRow[],
  overlapPairs: IcpOverlapPairFact[],
  conversionByIcp: Map<string, { matchedLeads: number }>,
  discoveryByIcp: Map<string, { prospectsDiscovered: number }>,
): IcpRecommendation[] {
  const recommendations: IcpRecommendation[] = [];

  for (const pair of overlapPairs) {
    recommendations.push({
      type: "merge_or_archive",
      title: `Review overlap: possible duplicate segments`,
      reasoning: pair.reason,
      relatedIcpProfileIds: [pair.candidateProfileId, pair.otherProfileId].filter((v): v is string => Boolean(v)),
      evidence: pair.dimensions
        .filter((d) => d.applicable && d.score > 0)
        .map((d) => `${d.dimension.replace(/_/g, " ")}: ${d.score}% overlap`),
    });
  }

  for (const profile of profiles) {
    if (profile.status !== "approved") continue;
    const matchedLeads = conversionByIcp.get(profile.id)?.matchedLeads ?? 0;
    const prospectsDiscovered = discoveryByIcp.get(profile.id)?.prospectsDiscovered ?? 0;
    if (matchedLeads === 0 && prospectsDiscovered === 0) {
      recommendations.push({
        type: "improve_existing",
        title: `"${profile.name}" has no supporting evidence yet`,
        reasoning:
          "This ICP is approved and usable by weekly discovery automation, but no prospects have been discovered and no leads have matched it yet — either it hasn't had a discovery run yet, or its criteria may be too narrow/misaligned to surface real matches.",
        relatedIcpProfileIds: [profile.id],
        evidence: ["0 prospects discovered", "0 matched leads"],
      });
    }
  }

  return recommendations;
}

const recommendationSchema = z.object({
  type: z.enum(["improve_existing", "create_new", "merge_or_archive"]),
  title: z.string().trim().min(1).max(200),
  reasoning: z.string().trim().min(1).max(1500),
  relatedIcpProfileIds: z.array(z.string()).max(10),
  evidence: z.array(z.string().trim().max(500)).max(10),
});
const recommendationsArraySchema = z.array(recommendationSchema).max(15);

function buildSystemPrompt(): string {
  return `You are a B2B go-to-market strategist reviewing a business's EXISTING Ideal Customer Profile (ICP) portfolio.

CRITICAL RULES:
1. Output ONLY a JSON array of recommendation objects — no markdown fences, no prose before or after.
2. Each object: type ("improve_existing" | "create_new" | "merge_or_archive"), title (short), reasoning (2-4 sentences, must reference the REAL facts given below — never invent a company detail, metric, or ICP that wasn't listed), relatedIcpProfileIds (array of the exact ICP id strings from the list below that this recommendation is about — empty array for a genuinely new "create_new" suggestion), evidence (array of short strings, each a concrete real fact: a quoted overlap percentage already computed below, a real count, or a real product/service term from the business profile).
3. NEVER recommend "merge_or_archive" or "improve_existing" for an ICP id not in the list below. NEVER invent an ICP name/id.
4. Prioritize: real detected overlaps first, then ICPs with zero supporting evidence, then genuinely missing segments implied by the business's real products/services that no existing ICP covers.
5. If the existing portfolio already looks healthy (no real overlaps, every approved ICP has some evidence, no obvious gap), return an empty array — do not invent a recommendation just to have one.`;
}

function extractJsonArrayText(raw: string): string {
  let text = raw.trim();
  text = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start !== -1 && end !== -1 && end > start) return text.slice(start, end + 1);
  return text;
}

/**
 * Runs the full gap analysis for a project: always computes the
 * deterministic overlap/evidence facts, then (when an LLM is configured and
 * under budget) asks it to turn those real facts + the real business
 * profile into prioritized, explained recommendations — falling back to the
 * deterministic facts themselves on any LLM failure. Never writes to the
 * database.
 */
export async function analyzeIcpOpportunities(
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
): Promise<IcpGapAnalysisResult> {
  const profilesResult = await tenantDb.query(
    `SELECT id, name, segment, description, firmographics, decision_maker_titles, pain_points, buying_signals, status
     FROM icp_profiles WHERE project_id = $1 AND tenant_id = $2 AND status != 'archived'
     ORDER BY created_at ASC`,
    [projectId, tenantId],
  );
  const profiles = profilesResult.rows as ExistingIcpRow[];

  const [conversion, discovery] = await Promise.all([
    computeIcpConversionPerformance(tenantDb, tenantId, projectId),
    computeIcpDiscoveryPerformance(tenantDb, tenantId, projectId),
  ]);
  const conversionByIcp = new Map(conversion.map((c) => [c.icpProfileId, c]));
  const discoveryByIcp = new Map(discovery.map((d) => [d.icpProfileId, d]));

  const overlapPairs = computeOverlapPairs(profiles);
  const deterministicRecommendations = buildDeterministicRecommendations(profiles, overlapPairs, conversionByIcp, discoveryByIcp);

  const provider = getLlmProvider();
  if (!provider.isConfigured) {
    return {
      status: "ok",
      source: "deterministic_fallback",
      message: "No LLM provider is configured — showing deterministic duplicate/overlap and evidence-gap findings only.",
      recommendations: deterministicRecommendations,
      overlapPairs,
    };
  }
  if (await isLlmBudgetExceeded(tenantDb, tenantId)) {
    return {
      status: "ok",
      source: "deterministic_fallback",
      message: "This tenant's monthly LLM token budget has been reached — showing deterministic duplicate/overlap and evidence-gap findings only.",
      recommendations: deterministicRecommendations,
      overlapPairs,
    };
  }

  const businessContext = await gatherIcpGenerationContext(tenantDb, tenantId, projectId);
  const businessSummary = summarizeIcpGenerationContext(businessContext);

  const profileLines = profiles.map((p) => {
    const c = conversionByIcp.get(p.id);
    const d = discoveryByIcp.get(p.id);
    return `- id=${p.id} | name="${p.name}" | status=${p.status} | segment="${p.segment ?? "not set"}" | description="${p.description ?? "not set"}" | matchedLeads=${c?.matchedLeads ?? 0} | prospectsDiscovered=${d?.prospectsDiscovered ?? 0} | prospectsQualified=${d?.prospectsQualified ?? 0}`;
  });
  const overlapLines = overlapPairs.map(
    (o) => `- ${o.otherProfileName} <-> (paired ICP id ${o.otherProfileId}): ${o.overlapScore}% overlap — ${o.reason}`,
  );

  const prompt = `Real business profile:\n${businessSummary}\n\nReal existing ICP profiles for this project (${profiles.length} total):\n${
    profileLines.length > 0 ? profileLines.join("\n") : "(none yet)"
  }\n\nReal computed overlaps between existing ICPs (already flagged, >= ${ICP_OVERLAP_OVERLAPPING_THRESHOLD}% overlap):\n${
    overlapLines.length > 0 ? overlapLines.join("\n") : "(no significant overlaps detected)"
  }\n\nAnalyze this portfolio now and return the JSON array of recommendations per your system prompt.`;

  async function attempt(attemptPrompt: string): Promise<{ data: IcpRecommendation[] | null; parseError: string | null; inputTokens: number; outputTokens: number }> {
    const provider2 = getLlmProvider();
    const result = await provider2.complete(attemptPrompt, { maxTokens: 1800, temperature: 0.4, systemPrompt: buildSystemPrompt() });
    let candidate: unknown;
    try {
      candidate = JSON.parse(extractJsonArrayText(result.text) || "[]");
    } catch (err) {
      return { data: null, parseError: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`, inputTokens: result.inputTokens, outputTokens: result.outputTokens };
    }
    const parsed = recommendationsArraySchema.safeParse(candidate);
    if (!parsed.success) {
      return { data: null, parseError: parsed.error.message, inputTokens: result.inputTokens, outputTokens: result.outputTokens };
    }
    return { data: parsed.data, parseError: null, inputTokens: result.inputTokens, outputTokens: result.outputTokens };
  }

  try {
    let attemptResult = await attempt(prompt);
    let totalInputTokens = attemptResult.inputTokens;
    let totalOutputTokens = attemptResult.outputTokens;

    if (!attemptResult.data && attemptResult.parseError) {
      attemptResult = await attempt(
        `${prompt}\n\nYour previous response could not be parsed (${attemptResult.parseError}). Respond again with ONLY the corrected, valid JSON array — nothing else.`,
      );
      totalInputTokens += attemptResult.inputTokens;
      totalOutputTokens += attemptResult.outputTokens;
    }
    const parsed = attemptResult.data ? { success: true as const, data: attemptResult.data } : { success: false as const };

    await recordLlmUsage(
      tenantDb,
      tenantId,
      projectId,
      { text: "", inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
      { feature: "icp_gap_analysis" },
    );

    if (!parsed.success) {
      logger.warn({ tenantId, projectId }, "icpGapAnalysis: LLM output failed validation after retry — falling back to deterministic findings");
      return {
        status: "ok",
        source: "deterministic_fallback",
        message: "The AI provider's response could not be parsed — showing deterministic duplicate/overlap and evidence-gap findings only.",
        recommendations: deterministicRecommendations,
        overlapPairs,
      };
    }

    // Validate every relatedIcpProfileId the model returned is a REAL id
    // from this project — never pass through a hallucinated id reference.
    const realIds = new Set(profiles.map((p) => p.id));
    const sanitized = parsed.data.map((r) => ({ ...r, relatedIcpProfileIds: r.relatedIcpProfileIds.filter((id) => realIds.has(id)) }));

    return { status: "ok", source: "ai_generated", message: null, recommendations: sanitized, overlapPairs };
  } catch (err) {
    logger.warn({ err, tenantId, projectId }, "icpGapAnalysis: LLM call failed — falling back to deterministic findings");
    return {
      status: "ok",
      source: "deterministic_fallback",
      message: "The AI provider request failed — showing deterministic duplicate/overlap and evidence-gap findings only.",
      recommendations: deterministicRecommendations,
      overlapPairs,
    };
  }
}
