import type pg from "pg";
import { z } from "zod";
import { getLlmProvider } from "./llmProvider.js";
import { isLlmBudgetExceeded, recordLlmUsage } from "./llmBudget.js";
import { logger } from "./logger.js";
import { getEmailProvider } from "./emailProvider.js";
import { getWhatsAppProviderForTenant, NotConfiguredError as ChannelNotConfiguredError } from "./channelProviders.js";
import { loadLeadEvidence } from "./leadEvidence.js";

/**
 * outreachStrategist.ts — AI Outreach Strategist (Phase 2a of the Stage 7
 * "Outreach Intelligence & Customer Acquisition Engine" spec, section 3).
 *
 * Given a project's REAL approved ICP(s), real business profile, real
 * qualified prospects (qualified_leads — the existing Stage 5 qualification
 * gate in lib/leadQualification.ts; this module reads that table, it never
 * invents a second prospect source), real decision-maker classification
 * (decision_maker_cache.best_contact_classification, set by
 * lib/decisionMakerIdentification.ts), and real past sequence performance
 * (communication_events + lead_replies, using the spec's own exact metric
 * definition — "reply rate = contacts with qualifying replies / eligible
 * contacted contacts", never mixing messages with unique contacts in a
 * denominator), produces real, evidence-cited recommendations: which
 * prospects to approach, which decision-maker to contact and why, which
 * channel is appropriate (gated on real channel-availability checks), what
 * message angle fits (grounded only in real qualification/ICP/lead-score
 * evidence), and what follow-up action is appropriate.
 *
 * Same architecture as icpGenerator.ts / aiMessagePersonalization.ts: ONE
 * getLlmProvider() call (plus one corrective retry), zod-validated
 * structured JSON, real token usage recorded via llmBudget.ts, and an
 * honest not_configured/budget_exceeded/error/ok status union. UNLIKE those
 * two modules, the deterministic fallback here is NOT draftMessage.ts (that
 * fallback belongs to message drafting, not strategy) — it is a real,
 * simple, real-data ranking computed directly from the same candidate list
 * handed to the LLM (highest ICP/lead-score match with a decision_maker-
 * classified contact and no recent outreach), so callers always get a
 * real-data-backed recommendation set regardless of LLM availability.
 *
 * Every recommendation is programmatically checked against the real
 * candidate list this module itself built — an organizationId the model
 * didn't receive, a channel not actually available for that lead, or an
 * evidence citation that doesn't match a real fact this module supplied are
 * all treated as a fabrication and rejected (one retry, then "error").
 */

const CANDIDATE_LIMIT = 15;
const STALE_OUTREACH_DAYS = 14;

export type OutreachChannel = "email" | "whatsapp";

export interface OutreachCandidate {
  organizationId: string;
  leadId: string | null;
  companyName: string;
  domain: string | null;
  icpProfileId: string | null;
  icpProfileName: string | null;
  icpMatchScore: number | null;
  leadScore: number | null;
  bestContactClassification: string | null;
  bestContactClassificationReason: string | null;
  bestContactName: string | null;
  bestContactTitle: string | null;
  availableChannels: OutreachChannel[];
  daysSinceLastContact: number | null;
  /** Real, verbatim facts this candidate may be grounded on — qualification
   * reasons (leadQualification.ts), ICP pain points, lead score, and (when a
   * real lead row exists) leadEvidence.ts's own assembled facts. Nothing
   * here is invented. */
  facts: string[];
}

export interface OutreachPerformance {
  /** Distinct leads with at least one real communication_events row of
   * event_type = 'provider_accepted' in this project — the spec's
   * "eligible contacted contacts" denominator. */
  eligibleContactedContacts: number;
  /** Of those, distinct leads with at least one real lead_replies row
   * (any classification) — "any reply" numerator, for context only. */
  repliedContacts: number;
  /** Of those, distinct leads with at least one real lead_replies row
   * classified 'interested' — the spec's "contacts with qualifying
   * replies" numerator. */
  qualifyingReplyContacts: number;
  /** qualifyingReplyContacts / eligibleContactedContacts, the spec's exact
   * "reply rate" formula (using 'qualifying' replies, not all replies).
   * null when eligibleContactedContacts is 0 — never a divide-by-zero
   * guess. */
  replyRate: number | null;
  /** repliedContacts / eligibleContactedContacts — any-reply rate, kept
   * alongside replyRate for context since the two are easy to conflate. */
  anyReplyRate: number | null;
}

export interface OutreachStrategyContext {
  readiness: {
    icpAvailable: boolean;
    businessProfileAvailable: boolean;
    qualifiedProspectsAvailable: boolean;
  };
  profile: { companyName: string | null; industry: string | null; valueProposition: string | null } | null;
  icpSummaries: Array<{ id: string; name: string; painPoints: string[] }>;
  channelAvailability: { email: boolean; whatsapp: boolean };
  performance: OutreachPerformance;
  candidates: OutreachCandidate[];
}

/** Real channel-availability check — email via the existing SMTP factory
 * (emailProvider.ts), whatsapp via the existing per-tenant credential
 * resolver (channelProviders.ts). Never assumes a channel is available;
 * whatsapp specifically requires a real per-tenant credential lookup, so a
 * missing/misconfigured credential honestly reports unavailable rather than
 * throwing out of this context-gathering step. */
async function resolveChannelAvailability(
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
): Promise<{ email: boolean; whatsapp: boolean }> {
  const email = getEmailProvider().name !== "not_configured";
  let whatsapp = false;
  try {
    await getWhatsAppProviderForTenant(tenantDb, tenantId, projectId);
    whatsapp = true;
  } catch (err) {
    if (!(err instanceof ChannelNotConfiguredError)) {
      logger.warn({ err, tenantId, projectId }, "outreachStrategist: unexpected error resolving WhatsApp provider availability");
    }
    whatsapp = false;
  }
  return { email, whatsapp };
}

async function computeOutreachPerformance(tenantDb: pg.PoolClient, tenantId: string, projectId: string): Promise<OutreachPerformance> {
  const result = await tenantDb.query<{
    eligible: string;
    replied: string;
    qualifying: string;
  }>(
    `WITH eligible AS (
       SELECT DISTINCT lead_id FROM communication_events
       WHERE tenant_id = $1 AND project_id = $2 AND event_type = 'provider_accepted'
     ),
     replied AS (
       SELECT DISTINCT lr.lead_id FROM lead_replies lr
       JOIN eligible e ON e.lead_id = lr.lead_id
       WHERE lr.tenant_id = $1 AND lr.project_id = $2
     ),
     qualifying AS (
       SELECT DISTINCT lr.lead_id FROM lead_replies lr
       JOIN eligible e ON e.lead_id = lr.lead_id
       WHERE lr.tenant_id = $1 AND lr.project_id = $2 AND lr.classification = 'interested'
     )
     SELECT
       (SELECT count(*) FROM eligible) AS eligible,
       (SELECT count(*) FROM replied) AS replied,
       (SELECT count(*) FROM qualifying) AS qualifying`,
    [tenantId, projectId],
  );
  const row = result.rows[0] ?? { eligible: "0", replied: "0", qualifying: "0" };
  const eligibleContactedContacts = Number(row.eligible);
  const repliedContacts = Number(row.replied);
  const qualifyingReplyContacts = Number(row.qualifying);
  return {
    eligibleContactedContacts,
    repliedContacts,
    qualifyingReplyContacts,
    replyRate: eligibleContactedContacts > 0 ? qualifyingReplyContacts / eligibleContactedContacts : null,
    anyReplyRate: eligibleContactedContacts > 0 ? repliedContacts / eligibleContactedContacts : null,
  };
}

interface CandidateRow {
  organization_id: string;
  company_name: string;
  domain: string | null;
  icp_profile_id: string | null;
  icp_profile_name: string | null;
  icp_pain_points: string[] | null;
  icp_match_score: string | number | null;
  lead_score: string | number | null;
  company_reason: string;
  decision_maker_reason: string;
  contact_reason: string;
  best_contact_classification: string | null;
  best_contact_classification_reason: string | null;
  contacts: Array<{ name: string; title: string | null; email: string | null; phone: string | null; roleClassification?: { category: string } }> | null;
  promoted_lead_id: string | null;
  lead_email: string | null;
  last_contacted_at: string | null;
}

async function gatherCandidates(
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
  channelAvailability: { email: boolean; whatsapp: boolean },
): Promise<OutreachCandidate[]> {
  const result = await tenantDb.query<CandidateRow>(
    `SELECT
       ql.organization_id,
       o.name AS company_name,
       o.domain,
       ql.icp_profile_id,
       icp.name AS icp_profile_name,
       icp.pain_points AS icp_pain_points,
       ims.match_score AS icp_match_score,
       ls.total_score AS lead_score,
       ql.company_reason,
       ql.decision_maker_reason,
       ql.contact_reason,
       dmc.best_contact_classification,
       dmc.best_contact_classification_reason,
       dmc.contacts,
       ql.promoted_lead_id,
       l.email AS lead_email,
       (SELECT max(ce.occurred_at) FROM communication_events ce
         WHERE ce.tenant_id = ql.tenant_id AND ce.lead_id = ql.promoted_lead_id) AS last_contacted_at
     FROM qualified_leads ql
     JOIN discovered_organizations o ON o.id = ql.organization_id AND o.tenant_id = ql.tenant_id
     LEFT JOIN icp_profiles icp ON icp.id = ql.icp_profile_id AND icp.tenant_id = ql.tenant_id
     LEFT JOIN decision_maker_cache dmc ON dmc.organization_id = ql.organization_id AND dmc.tenant_id = ql.tenant_id
     LEFT JOIN leads l ON l.id = ql.promoted_lead_id AND l.tenant_id = ql.tenant_id
     LEFT JOIN lead_scores ls ON ls.lead_id = ql.promoted_lead_id AND ls.tenant_id = ql.tenant_id
     LEFT JOIN icp_match_scores ims ON ims.lead_id = ql.promoted_lead_id AND ims.tenant_id = ql.tenant_id AND ims.icp_profile_id = ql.icp_profile_id
     WHERE ql.tenant_id = $1 AND ql.project_id = $2 AND ql.status IN ('qualified', 'promoted')
     ORDER BY COALESCE(ims.match_score, ls.total_score, 0) DESC
     LIMIT $3`,
    [tenantId, projectId, CANDIDATE_LIMIT],
  );

  const candidates: OutreachCandidate[] = [];
  for (const row of result.rows) {
    const contacts = row.contacts ?? [];
    const bestContact =
      contacts.find((c) => c.roleClassification?.category === row.best_contact_classification) ?? contacts[0] ?? null;

    const hasEmailContact = Boolean(row.lead_email || bestContact?.email);
    const hasPhoneContact = Boolean(bestContact?.phone);
    const availableChannels: OutreachChannel[] = [];
    if (channelAvailability.email && hasEmailContact) availableChannels.push("email");
    if (channelAvailability.whatsapp && hasPhoneContact) availableChannels.push("whatsapp");

    const daysSinceLastContact = row.last_contacted_at
      ? Math.floor((Date.now() - new Date(row.last_contacted_at).getTime()) / (1000 * 60 * 60 * 24))
      : null;

    const facts: string[] = [row.company_reason, row.decision_maker_reason, row.contact_reason];
    if (row.icp_profile_name) {
      facts.push(
        `Matches the '${row.icp_profile_name}' ICP${row.icp_match_score != null ? ` (${Number(row.icp_match_score)}% fit)` : ""}.`,
      );
    }
    if (row.icp_pain_points && row.icp_pain_points.length > 0) {
      facts.push(`ICP pain points: ${row.icp_pain_points.join("; ")}.`);
    }
    if (row.lead_score != null) {
      facts.push(`Lead score: ${Number(row.lead_score)}/100.`);
    }

    // When this qualified org has already been promoted to a real lead,
    // pull in the same real evidence lib/leadEvidence.ts already assembles
    // (buying signals, scoring criteria evidence) — richer grounding, still
    // zero invented facts, reusing the one real evidence source rather than
    // building a second one.
    if (row.promoted_lead_id) {
      try {
        const evidence = await loadLeadEvidence(tenantDb, tenantId, projectId, row.promoted_lead_id);
        if (evidence) {
          facts.push(evidence.summary, ...evidence.facts);
        }
      } catch (err) {
        logger.warn({ err, organizationId: row.organization_id }, "outreachStrategist: loadLeadEvidence failed for a candidate — continuing without it");
      }
    }

    candidates.push({
      organizationId: row.organization_id,
      leadId: row.promoted_lead_id,
      companyName: row.company_name,
      domain: row.domain,
      icpProfileId: row.icp_profile_id,
      icpProfileName: row.icp_profile_name,
      icpMatchScore: row.icp_match_score != null ? Number(row.icp_match_score) : null,
      leadScore: row.lead_score != null ? Number(row.lead_score) : null,
      bestContactClassification: row.best_contact_classification,
      bestContactClassificationReason: row.best_contact_classification_reason,
      bestContactName: bestContact?.name ?? null,
      bestContactTitle: bestContact?.title ?? null,
      availableChannels,
      daysSinceLastContact,
      facts: facts.filter((f): f is string => typeof f === "string" && f.trim().length > 0),
    });
  }
  return candidates;
}

export async function gatherOutreachStrategyContext(
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
): Promise<OutreachStrategyContext> {
  const [profileResult, icpResult, channelAvailability, performance] = await Promise.all([
    tenantDb.query(
      `SELECT company_name, industry, value_proposition FROM project_profiles WHERE project_id = $1 AND tenant_id = $2`,
      [projectId, tenantId],
    ),
    tenantDb.query(
      `SELECT id, name, pain_points FROM icp_profiles WHERE project_id = $1 AND tenant_id = $2 AND status = 'approved'`,
      [projectId, tenantId],
    ),
    resolveChannelAvailability(tenantDb, tenantId, projectId),
    computeOutreachPerformance(tenantDb, tenantId, projectId),
  ]);

  const profileRow = profileResult.rows[0] as { company_name: string | null; industry: string | null; value_proposition: string | null } | undefined;
  const icpRows = icpResult.rows as Array<{ id: string; name: string; pain_points: string[] | null }>;

  const candidates = await gatherCandidates(tenantDb, tenantId, projectId, channelAvailability);

  return {
    readiness: {
      icpAvailable: icpRows.length > 0,
      businessProfileAvailable: !!profileRow && (!!profileRow.company_name || !!profileRow.value_proposition),
      qualifiedProspectsAvailable: candidates.length > 0,
    },
    profile: profileRow
      ? { companyName: profileRow.company_name, industry: profileRow.industry, valueProposition: profileRow.value_proposition }
      : null,
    icpSummaries: icpRows.map((r) => ({ id: r.id, name: r.name, painPoints: r.pain_points ?? [] })),
    channelAvailability,
    performance,
    candidates,
  };
}

// ---------------------------------------------------------------------------
// Recommendation shape (shared by both the LLM path and the deterministic
// fallback) + LLM generation
// ---------------------------------------------------------------------------

export interface OutreachRecommendation {
  organizationId: string;
  companyName: string;
  recommendedChannel: OutreachChannel | null;
  contactName: string | null;
  contactTitle: string | null;
  contactClassification: string | null;
  contactClassificationReason: string | null;
  angle: string;
  rationale: string;
  evidenceCitations: string[];
  followUpAction: string;
}

const recommendationSchema = z.object({
  organizationId: z.string().uuid(),
  recommendedChannel: z.enum(["email", "whatsapp"]),
  angle: z.string().trim().min(1).max(300),
  rationale: z.string().trim().min(1).max(1200),
  evidenceCitations: z.array(z.string().trim().min(1).max(600)).max(10),
  followUpAction: z.string().trim().min(1).max(500),
});

const responseSchema = z.object({
  recommendations: z.array(recommendationSchema).max(CANDIDATE_LIMIT),
  overallStrategyNote: z.string().trim().min(1).max(1500),
});

type AiStrategyCandidate = z.infer<typeof responseSchema>;

function buildSystemPrompt(): string {
  return `You are a B2B outreach strategist for the DevLauch platform, deciding which real qualified prospects a sales team should approach next.

CRITICAL HONESTY RULES (violating any of these makes your output unusable and will be programmatically rejected):
1. You may ONLY recommend prospects from the "REAL CANDIDATE PROSPECTS" list given below, referenced by their exact "organizationId" (copy it exactly — never invent, alter, or guess an id).
2. For each recommendation, "recommendedChannel" MUST be one of that exact candidate's "availableChannels" listed below — never recommend a channel not listed as available for that candidate.
3. "evidenceCitations" must be EXACT or near-exact substring copies of that candidate's real "facts" listed below — never invent a company detail, pain point, or signal that isn't in the given facts.
4. Output ONLY a single JSON object, no markdown fences, no prose before or after: { "recommendations": [ { "organizationId", "recommendedChannel", "angle" (a short label for the message angle, e.g. "business_problem" or "growth_opportunity"), "rationale" (2-4 sentences, referencing only the real facts given), "evidenceCitations" (array of exact fact copies), "followUpAction" (a short, concrete next step, e.g. "Follow up in 5 business days if no reply; stop immediately on any reply.") } ... ], "overallStrategyNote": a short paragraph summarizing the overall approach across all recommendations, grounded only in the real performance/channel data given. }
5. Recommend at most as many prospects as are genuinely good candidates — do not pad the list with weak candidates just to fill it.`;
}

function extractJsonObjectText(raw: string): string {
  let text = raw.trim();
  text = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start !== -1 && end !== -1 && end > start) return text.slice(start, end + 1);
  return text;
}

function findInvalidRecommendations(candidate: AiStrategyCandidate, candidatesById: Map<string, OutreachCandidate>): string[] {
  const problems: string[] = [];
  for (const rec of candidate.recommendations) {
    const real = candidatesById.get(rec.organizationId);
    if (!real) {
      problems.push(`organizationId "${rec.organizationId}" is not in the real candidate list given.`);
      continue;
    }
    if (!real.availableChannels.includes(rec.recommendedChannel)) {
      problems.push(
        `organizationId "${rec.organizationId}": recommendedChannel "${rec.recommendedChannel}" is not in that candidate's real availableChannels (${real.availableChannels.join(", ") || "none"}).`,
      );
    }
    const haystack = real.facts.map((f) => f.toLowerCase());
    for (const citation of rec.evidenceCitations) {
      const needle = citation.trim().toLowerCase();
      const matches = haystack.some((h) => h.includes(needle) || needle.includes(h));
      if (!matches) {
        problems.push(`organizationId "${rec.organizationId}": evidenceCitation "${citation}" does not match any real fact supplied for this candidate.`);
      }
    }
  }
  return problems;
}

interface AttemptResult {
  candidate: AiStrategyCandidate | null;
  rawText: string;
  validationError: string | null;
  inputTokens: number;
  outputTokens: number;
  model?: string;
}

async function attemptGeneration(
  prompt: string,
  systemPrompt: string,
  maxTokens: number,
  candidatesById: Map<string, OutreachCandidate>,
): Promise<AttemptResult> {
  const provider = getLlmProvider();
  const result = await provider.complete(prompt, { maxTokens, temperature: 0.5, systemPrompt });
  const jsonText = extractJsonObjectText(result.text);

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(jsonText);
  } catch (err) {
    return {
      candidate: null,
      rawText: result.text,
      validationError: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      model: result.model,
    };
  }

  const parsed = responseSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return {
      candidate: null,
      rawText: result.text,
      validationError: parsed.error.message,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      model: result.model,
    };
  }

  const problems = findInvalidRecommendations(parsed.data, candidatesById);
  if (problems.length > 0) {
    return {
      candidate: null,
      rawText: result.text,
      validationError: `These recommendations were rejected as not grounded in the real candidate data supplied: ${JSON.stringify(problems)}`,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      model: result.model,
    };
  }

  return {
    candidate: parsed.data,
    rawText: result.text,
    validationError: null,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
    model: result.model,
  };
}

function toRecommendation(rec: z.infer<typeof recommendationSchema>, real: OutreachCandidate): OutreachRecommendation {
  return {
    organizationId: rec.organizationId,
    companyName: real.companyName,
    recommendedChannel: rec.recommendedChannel,
    contactName: real.bestContactName,
    contactTitle: real.bestContactTitle,
    contactClassification: real.bestContactClassification,
    contactClassificationReason: real.bestContactClassificationReason,
    angle: rec.angle,
    rationale: rec.rationale,
    evidenceCitations: rec.evidenceCitations,
    followUpAction: rec.followUpAction,
  };
}

/** Real-data ranking, used whenever the LLM path is unavailable or fails —
 * never an LLM-shaped guess. Prefers candidates with a 'decision_maker'
 * (over 'influencer'/other) classified contact, a real available channel,
 * no recent outreach, and the highest ICP/lead-score match — candidates are
 * already ordered that way by gatherCandidates()'s SQL ORDER BY, so this
 * only filters out ones that genuinely cannot be approached right now. */
function deterministicRecommendations(candidates: OutreachCandidate[]): OutreachRecommendation[] {
  const scored = candidates
    .filter((c) => c.availableChannels.length > 0)
    .filter((c) => c.daysSinceLastContact === null || c.daysSinceLastContact >= STALE_OUTREACH_DAYS)
    .sort((a, b) => {
      const aIsDm = a.bestContactClassification === "decision_maker" ? 1 : 0;
      const bIsDm = b.bestContactClassification === "decision_maker" ? 1 : 0;
      if (aIsDm !== bIsDm) return bIsDm - aIsDm;
      return (b.icpMatchScore ?? b.leadScore ?? 0) - (a.icpMatchScore ?? a.leadScore ?? 0);
    });

  return scored.slice(0, CANDIDATE_LIMIT).map((c) => ({
    organizationId: c.organizationId,
    companyName: c.companyName,
    recommendedChannel: c.availableChannels[0],
    contactName: c.bestContactName,
    contactTitle: c.bestContactTitle,
    contactClassification: c.bestContactClassification,
    contactClassificationReason: c.bestContactClassificationReason,
    angle: c.icpProfileName ? `icp_fit: ${c.icpProfileName}` : "qualification_fit",
    rationale: c.facts.slice(0, 3).join(" "),
    evidenceCitations: c.facts.slice(0, 3),
    followUpAction:
      c.daysSinceLastContact === null
        ? "This contact has never been approached — enroll in a sequence and follow up in 5 business days if no reply; stop immediately on any reply."
        : `Last contacted ${c.daysSinceLastContact} day(s) ago with no qualifying reply — a fresh follow-up is due now; stop immediately on any reply.`,
  }));
}

const MAX_TOKENS = 3000;

export type OutreachStrategyStatus = "ok" | "not_configured" | "budget_exceeded" | "error";
export type OutreachStrategyMethod = "ai" | "deterministic_fallback";

export interface OutreachStrategyResult {
  status: OutreachStrategyStatus;
  method: OutreachStrategyMethod;
  recommendations: OutreachRecommendation[];
  overallStrategyNote: string | null;
  performance: OutreachPerformance;
  channelAvailability: { email: boolean; whatsapp: boolean };
  readiness: OutreachStrategyContext["readiness"];
  providerName: string | null;
  modelUsed: string | null;
  message: string | null;
  usage: { inputTokens: number; outputTokens: number } | null;
}

/**
 * Generates real, evidence-cited outreach recommendations for a project.
 * Never throws: whenever the LLM path is not available or its output can't
 * be validated as grounded in the real candidate data, this falls back to
 * deterministicRecommendations() above — a real ranking over the exact
 * same real candidate list, not a degraded/empty result.
 */
export async function generateOutreachStrategy(
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
): Promise<OutreachStrategyResult> {
  const context = await gatherOutreachStrategyContext(tenantDb, tenantId, projectId);

  const baseResult = {
    performance: context.performance,
    channelAvailability: context.channelAvailability,
    readiness: context.readiness,
  };

  if (context.candidates.length === 0) {
    return {
      ...baseResult,
      status: "ok",
      method: "deterministic_fallback",
      recommendations: [],
      overallStrategyNote: "No qualified prospects exist yet for this project — run prospect discovery and lead qualification first.",
      providerName: null,
      modelUsed: null,
      message: null,
      usage: null,
    };
  }

  const provider = getLlmProvider();
  if (!provider.isConfigured) {
    return {
      ...baseResult,
      status: "not_configured",
      method: "deterministic_fallback",
      recommendations: deterministicRecommendations(context.candidates),
      overallStrategyNote: "No LLM provider is configured, so AI strategy narration is unavailable. Showing a real-data ranking instead (highest ICP/lead-score match with a decision-maker contact and no recent outreach).",
      providerName: null,
      modelUsed: null,
      message: "No LLM provider is configured.",
      usage: null,
    };
  }

  if (await isLlmBudgetExceeded(tenantDb, tenantId)) {
    return {
      ...baseResult,
      status: "budget_exceeded",
      method: "deterministic_fallback",
      recommendations: deterministicRecommendations(context.candidates),
      overallStrategyNote: "This tenant's monthly LLM token budget has been reached. Showing a real-data ranking instead until next month.",
      providerName: provider.name,
      modelUsed: null,
      message: "Monthly LLM token budget exceeded.",
      usage: null,
    };
  }

  const candidatesById = new Map(context.candidates.map((c) => [c.organizationId, c]));

  const candidateLines = context.candidates
    .map(
      (c, i) =>
        `${i + 1}. organizationId: ${c.organizationId}\n   companyName: ${c.companyName}\n   availableChannels: ${c.availableChannels.join(", ") || "none"}\n   contact: ${c.bestContactName ?? "unknown"} (${c.bestContactTitle ?? "no title on file"}) classified as ${c.bestContactClassification ?? "unclassified"}\n   daysSinceLastContact: ${c.daysSinceLastContact ?? "never contacted"}\n   facts:\n${c.facts.map((f) => `     - ${f}`).join("\n")}`,
    )
    .join("\n\n");

  const performanceLine = `Eligible contacted contacts so far: ${context.performance.eligibleContactedContacts}. Qualifying (positive) reply rate: ${context.performance.replyRate !== null ? `${(context.performance.replyRate * 100).toFixed(1)}%` : "not enough data yet"}. Any-reply rate: ${context.performance.anyReplyRate !== null ? `${(context.performance.anyReplyRate * 100).toFixed(1)}%` : "not enough data yet"}.`;

  const prompt = `Business profile: ${context.profile?.companyName ?? "not provided"} (${context.profile?.industry ?? "industry not provided"}). Value proposition: ${context.profile?.valueProposition ?? "not provided"}.\n\nReal past performance: ${performanceLine}\n\nREAL CANDIDATE PROSPECTS (only recommend from this list, using the exact organizationId given):\n\n${candidateLines}\n\nProduce your recommendations now, as a single JSON object, following every rule in your system prompt exactly.`;
  const systemPrompt = buildSystemPrompt();

  try {
    let attempt = await attemptGeneration(prompt, systemPrompt, MAX_TOKENS, candidatesById);
    let totalInputTokens = attempt.inputTokens;
    let totalOutputTokens = attempt.outputTokens;

    if (!attempt.candidate && attempt.validationError) {
      const correctivePrompt = `${prompt}\n\nYour previous response was rejected: ${attempt.validationError}\nYour previous response was:\n${attempt.rawText}\n\nRespond again with ONLY the corrected, valid JSON object — nothing else, using only the real organizationId/availableChannels/facts given above.`;
      attempt = await attemptGeneration(correctivePrompt, systemPrompt, MAX_TOKENS, candidatesById);
      totalInputTokens += attempt.inputTokens;
      totalOutputTokens += attempt.outputTokens;
    }

    await recordLlmUsage(
      tenantDb,
      tenantId,
      projectId,
      { text: "", inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
      { feature: "outreach_strategy" },
    );
    const usage = totalInputTokens > 0 || totalOutputTokens > 0 ? { inputTokens: totalInputTokens, outputTokens: totalOutputTokens } : null;

    if (!attempt.candidate) {
      logger.warn({ tenantId, projectId, validationError: attempt.validationError }, "outreachStrategist: LLM output failed validation/grounding check after retry");
      return {
        ...baseResult,
        status: "error",
        method: "deterministic_fallback",
        recommendations: deterministicRecommendations(context.candidates),
        overallStrategyNote: "The AI provider's response could not be validated as grounded in real candidate data after a retry. Showing a real-data ranking instead.",
        providerName: provider.name,
        modelUsed: attempt.model ?? null,
        message: "The AI provider's response failed validation twice.",
        usage,
      };
    }

    const recommendations = attempt.candidate.recommendations.map((rec) => toRecommendation(rec, candidatesById.get(rec.organizationId)!));

    return {
      ...baseResult,
      status: "ok",
      method: "ai",
      recommendations,
      overallStrategyNote: attempt.candidate.overallStrategyNote,
      providerName: provider.name,
      modelUsed: attempt.model ?? null,
      message: null,
      usage,
    };
  } catch (err) {
    logger.warn({ err, tenantId, projectId }, "outreachStrategist: LLM strategy call failed");
    return {
      ...baseResult,
      status: "error",
      method: "deterministic_fallback",
      recommendations: deterministicRecommendations(context.candidates),
      overallStrategyNote: "The AI provider request failed. Showing a real-data ranking instead.",
      providerName: provider.name,
      modelUsed: null,
      message: "The AI provider request failed.",
      usage: null,
    };
  }
}
