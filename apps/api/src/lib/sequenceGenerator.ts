import type pg from "pg";
import { z } from "zod";
import { getLlmProvider } from "./llmProvider.js";
import { isLlmBudgetExceeded, recordLlmUsage } from "./llmBudget.js";
import { logger } from "./logger.js";
import type { CampaignIntelligence } from "./campaignIntelligence.js";

/**
 * sequenceGenerator.ts — "Generate with AI" path for the Outreach Automation
 * Workspace (Follow-up Sequences). Generates a sequence's STRUCTURE only
 * (name, objective, and an ordered list of steps: day offset, step type,
 * channel, and a short human-readable purpose/task guidance) — never the
 * actual message subject/body copy. Real per-lead message content is
 * produced by the existing, evidence-grounded message-drafting pipeline
 * (lib/draftMessage.ts + lib/leadEvidence.ts, exposed at
 * routes/messaging.ts's POST /message-drafts and already approval-gated)
 * once leads are enrolled — this generator does not duplicate that system
 * or invent static per-step copy that would bypass it.
 *
 * Mirrors campaignGenerator.ts's pattern exactly: one LLM call via the one
 * existing provider abstraction (llmProvider.ts), zod-validated JSON-only
 * output, at most one corrective retry, honest not_configured/
 * budget_exceeded/error statuses, real recorded token usage. Reuses
 * campaignIntelligence.ts's gatherCampaignIntelligence() for business/ICP/
 * website/competitor context rather than a second gatherer — that function
 * is project-wide business intelligence, not campaign-specific despite its
 * name (see its own header comment).
 */

export const SEQUENCE_STEP_TYPES = ["email", "call_task", "linkedin_task", "follow_up_email", "final_note", "whatsapp"] as const;
export const SEQUENCE_DRAFT_CHANNELS = ["email", "whatsapp", "call_script", "linkedin_note"] as const;
export const SEQUENCE_TONES = ["professional", "friendly", "consultative", "direct", "enthusiastic"] as const;

const sequenceStepProposalSchema = z.object({
  dayOffset: z.number().int().min(0).max(365),
  stepType: z.enum(SEQUENCE_STEP_TYPES),
  messageDraftVariantChannel: z.enum(SEQUENCE_DRAFT_CHANNELS).nullable(),
  /** Short human label for the builder UI, e.g. "Introduction", "Value message" — NOT the message's actual copy. */
  purpose: z.string().min(1).max(200),
  /** For call_task/linkedin_task: what the human should do/say. For whatsapp: guidance on which approved template to use (this codebase cannot invent a Meta-approved template name). Null for email/follow_up_email/final_note. */
  taskInstructions: z.string().max(2000).nullable(),
});

const sequenceProposalSchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().min(1).max(1000),
  objective: z.string().min(1).max(1000),
  steps: z.array(sequenceStepProposalSchema).min(1).max(20),
  whyRecommended: z.string().min(1).max(1000),
  confidence: z.enum(["low", "medium", "high"]),
});

export type SequenceStepProposal = z.infer<typeof sequenceStepProposalSchema>;
export type SequenceProposal = z.infer<typeof sequenceProposalSchema>;

export interface SequenceGenerationInput {
  objective: string;
  targetIcpProfileId?: string | null;
  preferredChannels: string[];
  stepCount: number;
  durationDays: number;
  tone?: string;
  mainOfferOrCta?: string;
}

export type SequenceGenerationStatus = "ok" | "not_configured" | "budget_exceeded" | "error";

export interface SequenceGenerationResult {
  status: SequenceGenerationStatus;
  proposal: SequenceProposal | null;
  providerName: string | null;
  message: string | null;
  modelUsed: string | null;
  usage: { inputTokens: number; outputTokens: number } | null;
}

function summarizeIntelligence(intelligence: CampaignIntelligence, targetIcpName: string | null): string {
  const lines: string[] = [];

  lines.push("=== BUSINESS PROFILE (fact) ===");
  if (intelligence.profile) {
    lines.push(`Company: ${intelligence.profile.companyName ?? "unknown"}`);
    lines.push(`Industry: ${intelligence.profile.industry ?? "unknown"}`);
    lines.push(`Value proposition: ${intelligence.profile.valueProposition ?? "not recorded"}`);
  } else {
    lines.push("Not available — no business profile saved yet.");
  }

  lines.push("\n=== TARGET ICP (fact) ===");
  const targetIcp = targetIcpName ? intelligence.icpProfiles.find((i) => i.name === targetIcpName) : null;
  if (targetIcp) {
    lines.push(`"${targetIcp.name}": segment=${targetIcp.segment ?? "n/a"}; pain points=${targetIcp.painPoints.join("; ") || "none recorded"}; channels=${targetIcp.channels.join(", ") || "none recorded"}`);
  } else if (intelligence.icpProfiles.length > 0) {
    lines.push(`No specific ICP selected. Known ICPs: ${intelligence.icpProfiles.map((i) => i.name).join(", ")}`);
  } else {
    lines.push("Not available — no ICP profile exists for this project yet.");
  }

  lines.push("\n=== APPROVED CAMPAIGN / CONTEXT (fact) ===");
  if (intelligence.historicalCampaigns.totalCampaigns > 0) {
    lines.push(`${intelligence.historicalCampaigns.totalCampaigns} past campaign(s): ${JSON.stringify(intelligence.historicalCampaigns.byStatus)}`);
  } else {
    lines.push("Not available — no past campaigns exist yet.");
  }

  lines.push("\n=== WEBSITE ANALYSIS (fact) ===");
  if (intelligence.websiteAnalysis) {
    if (intelligence.websiteAnalysis.valuePropositions.length > 0) {
      lines.push(`Value propositions found on-site: ${intelligence.websiteAnalysis.valuePropositions.join(" | ")}`);
    }
  } else {
    lines.push("Not available.");
  }

  lines.push("\n=== EXISTING OUTREACH PERFORMANCE (fact) ===");
  lines.push(
    `${intelligence.prospects.totalLeads} total lead(s), ${intelligence.prospects.scoredLeads} scored, average score ${intelligence.prospects.avgLeadScore ?? "n/a"}.`,
  );

  return lines.join("\n");
}

function buildSystemPrompt(input: SequenceGenerationInput): string {
  return `You are a B2B outreach strategist designing a multi-step follow-up sequence's STRUCTURE for a small business using the DevLauch platform.

CRITICAL RULES (violating any of these makes your output unusable):
1. Output ONLY one JSON object (no markdown fences, no prose before/after) matching this exact shape: {"name": string, "description": string, "objective": string, "steps": [{"dayOffset": integer, "stepType": one of ${SEQUENCE_STEP_TYPES.join("|")}, "messageDraftVariantChannel": one of ${SEQUENCE_DRAFT_CHANNELS.join("|")} or null (null only for call_task/linkedin_task/final_note), "purpose": short string label like "Introduction" or "Value message", "taskInstructions": string or null (required guidance for call_task/linkedin_task steps; for whatsapp steps, guidance on template selection since this platform can only send pre-approved WhatsApp templates; null for email/follow_up_email/final_note)}], "whyRecommended": string, "confidence": "low"|"medium"|"high"}.
2. Design approximately ${input.stepCount} step(s) spread across approximately ${input.durationDays} day(s) total, using dayOffset values that make sense for the objective (earlier steps closer together, later ones more spaced out is a common pattern but not mandatory).
3. Preferred channels: ${input.preferredChannels.length > 0 ? input.preferredChannels.join(", ") : "no preference given — choose reasonable channels for a B2B sequence"}. Only use step types this platform actually supports (the enum above) — never invent a channel like "SMS" or "direct mail".
4. Do NOT write the actual message subject or body copy — that is handled separately by an evidence-grounded per-lead drafting system once leads are enrolled. Each step's "purpose" is a short structural label only (e.g. "Introduction", "Follow-up", "Value message", "Final follow-up"), not real message text.
5. Tone: ${input.tone ?? "professional"}. Main offer/CTA to keep in mind when choosing step purposes: ${input.mainOfferOrCta ?? "not specified — use the business's own value proposition from the data below"}.
6. Never invent facts about the business, its competitors, or its customers beyond what is given in the data below — base objective/description on the real data provided; if a section says "Not available", acknowledge that honestly in whyRecommended rather than inventing specifics.`;
}

function extractJsonObjectText(raw: string): string {
  let text = raw.trim();
  text = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start !== -1 && end !== -1 && end > start) {
    return text.slice(start, end + 1);
  }
  return text;
}

async function attemptGeneration(
  prompt: string,
  systemPrompt: string,
  maxTokens: number,
): Promise<{
  proposal: SequenceProposal | null;
  rawText: string;
  parseError: string | null;
  inputTokens: number;
  outputTokens: number;
  model?: string;
}> {
  const provider = getLlmProvider();
  const result = await provider.complete(prompt, { maxTokens, temperature: 0.6, systemPrompt });
  const jsonText = extractJsonObjectText(result.text);
  let candidate: unknown;
  try {
    candidate = JSON.parse(jsonText);
  } catch (err) {
    return {
      proposal: null,
      rawText: result.text,
      parseError: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      model: result.model,
    };
  }
  const parsed = sequenceProposalSchema.safeParse(candidate);
  if (!parsed.success) {
    return {
      proposal: null,
      rawText: result.text,
      parseError: parsed.error.message,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      model: result.model,
    };
  }
  return {
    proposal: parsed.data,
    rawText: result.text,
    parseError: null,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
    model: result.model,
  };
}

const MAX_OUTPUT_TOKENS = 2500;

/**
 * Generates one structured sequence proposal (name/description/objective +
 * ordered steps) from real gathered business intelligence, in one LLM call
 * plus at most one corrective retry. Never throws — every failure mode
 * resolves to an honest non-"ok" status.
 */
export async function generateSequenceProposal(
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
  intelligence: CampaignIntelligence,
  input: SequenceGenerationInput,
  targetIcpName: string | null,
): Promise<SequenceGenerationResult> {
  const provider = getLlmProvider();
  if (!provider.isConfigured) {
    return {
      status: "not_configured",
      proposal: null,
      providerName: null,
      message: "No LLM provider is configured, so AI sequence generation is unavailable. Use manual sequence creation instead.",
      modelUsed: null,
      usage: null,
    };
  }

  if (await isLlmBudgetExceeded(tenantDb, tenantId)) {
    return {
      status: "budget_exceeded",
      proposal: null,
      providerName: provider.name,
      message: "This tenant's monthly LLM token budget has been reached. AI sequence generation is paused until next month, or use manual creation.",
      modelUsed: null,
      usage: null,
    };
  }

  const intelligenceSummary = summarizeIntelligence(intelligence, targetIcpName);
  const prompt = `Here is the real, gathered business intelligence for this project:\n\n${intelligenceSummary}\n\nSequence objective requested by the user: ${input.objective}\n\nGenerate the sequence structure now, as one JSON object, following every rule in your system prompt exactly.`;
  const systemPrompt = buildSystemPrompt(input);

  try {
    let attempt = await attemptGeneration(prompt, systemPrompt, MAX_OUTPUT_TOKENS);
    let totalInputTokens = attempt.inputTokens;
    let totalOutputTokens = attempt.outputTokens;
    if (!attempt.proposal && attempt.parseError) {
      const correctivePrompt = `${prompt}\n\nYour previous response could not be parsed: ${attempt.parseError}\nYour previous response was:\n${attempt.rawText}\n\nRespond again with ONLY the corrected, valid JSON object — nothing else.`;
      attempt = await attemptGeneration(correctivePrompt, systemPrompt, MAX_OUTPUT_TOKENS);
      totalInputTokens += attempt.inputTokens;
      totalOutputTokens += attempt.outputTokens;
    }

    await recordLlmUsage(
      tenantDb,
      tenantId,
      projectId,
      { text: "", inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
      { feature: "sequence_generation" },
    );
    const usage = totalInputTokens > 0 || totalOutputTokens > 0 ? { inputTokens: totalInputTokens, outputTokens: totalOutputTokens } : null;

    if (!attempt.proposal) {
      logger.warn({ tenantId, projectId, parseError: attempt.parseError }, "sequenceGenerator: LLM output failed validation after retry");
      return {
        status: "error",
        proposal: null,
        providerName: provider.name,
        message: "The AI provider's response could not be parsed into a valid sequence after a retry. Try again, or build manually.",
        modelUsed: attempt.model ?? null,
        usage,
      };
    }

    return {
      status: "ok",
      proposal: attempt.proposal,
      providerName: provider.name,
      message: null,
      modelUsed: attempt.model ?? null,
      usage,
    };
  } catch (err) {
    logger.warn({ err, tenantId, projectId }, "sequenceGenerator: LLM sequence generation failed");
    return {
      status: "error",
      proposal: null,
      providerName: provider.name,
      message: "AI sequence generation failed unexpectedly. Try again, or build manually.",
      modelUsed: null,
      usage: null,
    };
  }
}
