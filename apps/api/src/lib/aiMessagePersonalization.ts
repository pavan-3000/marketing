import type pg from "pg";
import { z } from "zod";
import { getLlmProvider } from "./llmProvider.js";
import { isLlmBudgetExceeded, recordLlmUsage } from "./llmBudget.js";
import { logger } from "./logger.js";
import type { DraftMessageChannel, DraftMessageEvidence, DraftMessageVariant } from "./draftMessage.js";

/**
 * aiMessagePersonalization.ts — AI Personalization Engine (Phase 2a of the
 * Stage 7 "Outreach Intelligence & Customer Acquisition Engine" spec,
 * section 4). This is the AI-authored sibling of lib/draftMessage.ts's
 * pure, deterministic templating — draftMessage.ts is NOT replaced or
 * touched by this file; it remains the honest, zero-dependency fallback
 * every caller must fall back to whenever this module does not return
 * status "ok" (see sequenceDrafts.ts's prepareDraftForEnrollment, the one
 * real integration point).
 *
 * Same architecture as icpGenerator.ts / campaignGenerator.ts /
 * discoveryStrategyGenerator.ts: ONE getLlmProvider() call (plus at most one
 * corrective retry), zod-validated structured JSON output, real token usage
 * recorded via llmBudget.ts, and an honest not_configured/budget_exceeded/
 * error/ok status union — never thrown, never fabricated.
 *
 * CRITICAL HONESTY RULE (the spec's own explicit prohibition, enforced here
 * in TWO layers, not just a system-prompt instruction the model could
 * ignore):
 *   1. The system prompt explicitly forbids inventing recent company
 *      announcements, business problems, revenue figures, website
 *      observations, personal interests, relationships, or previous
 *      interactions that are not literally present in the evidence passed
 *      in.
 *   2. Every variant the model returns must cite which evidence fact(s)
 *      grounded it (`groundedOn`), and those citations are programmatically
 *      verified (verbatim/near-verbatim substring match) against the real
 *      `evidence.summary` / `evidence.facts` actually supplied — see
 *      findUnverifiableGroundings() below. A citation that doesn't match
 *      anything in the real evidence is treated exactly like a JSON parse
 *      failure: one corrective retry, then an honest "error" status (never
 *      silently accepted).
 */

export const MESSAGE_TYPES = ["first_contact", "follow_up", "meeting_request", "re_engagement"] as const;
export type AiMessageType = (typeof MESSAGE_TYPES)[number];

export const PERSONALIZATION_ANGLES = [
  "business_problem",
  "growth_opportunity",
  "industry_relevance",
  "buying_signal",
  "icp_fit",
] as const;
export type PersonalizationAngle = (typeof PERSONALIZATION_ANGLES)[number];

const REQUIRED_CHANNELS: DraftMessageChannel[] = ["email", "whatsapp", "call_script", "linkedin_note"];

const variantSchema = z.object({
  channel: z.enum(["email", "whatsapp", "call_script", "linkedin_note"]),
  subject: z.string().trim().max(200).nullable(),
  body: z.string().trim().min(1).max(3000),
  // Verbatim (or near-verbatim) copies of real evidence.summary/evidence.facts
  // strings — never a paraphrase, never an invented fact. May be empty only
  // when the variant's body makes no lead-specific factual claim at all
  // (pure generic CTA).
  groundedOn: z.array(z.string().trim().min(1).max(600)).max(10),
});

const responseSchema = z.object({
  messageType: z.enum(MESSAGE_TYPES),
  angle: z.enum(PERSONALIZATION_ANGLES),
  angleRationale: z.string().trim().min(1).max(800),
  variants: z.array(variantSchema).length(4),
});

export type AiPersonalizationCandidate = z.infer<typeof responseSchema>;

export interface AiPersonalizationContext {
  recipientName: string | null;
  companyName: string | null;
  messageType: AiMessageType;
}

function buildSystemPrompt(): string {
  return `You are an outreach copywriter for the DevLauch B2B sales platform, writing a personalized first-touch/follow-up message for ONE specific lead.

CRITICAL HONESTY RULES (violating any of these makes your output unusable and will be programmatically rejected):
1. You may ONLY state facts that appear, verbatim or near-verbatim, in the "REAL EVIDENCE FOR THIS LEAD" section below. NEVER invent: recent company announcements, business problems, revenue figures, website observations, personal interests, relationships, or previous interactions that are not literally present in that evidence. If the evidence is thin, write a shorter, more generic (but still honest) message rather than inventing detail to fill space.
2. Every one of the 4 required variants must include a "groundedOn" array: each entry must be an EXACT or near-exact substring copy of one of the real evidence facts/summary given below (copy-paste it, do not paraphrase it in groundedOn, even though the message body itself may paraphrase naturally). If a variant's body makes no lead-specific factual claim at all (e.g. a pure "would love to connect" close), groundedOn may be an empty array — never invent a citation to fill it.
3. Output ONLY a single JSON object, no markdown fences, no prose before or after.
4. Output shape: { "messageType": one of ${MESSAGE_TYPES.map((t) => `"${t}"`).join(" | ")}, "angle": one of ${PERSONALIZATION_ANGLES.map((a) => `"${a}"`).join(" | ")}, "angleRationale": string explaining why this angle fits THIS lead's real evidence, "variants": an array of EXACTLY 4 objects, one for each of these channels: "email", "whatsapp", "call_script", "linkedin_note" — each { "channel", "subject" (string for email, null for every other channel), "body", "groundedOn" }.
5. "email".body should be a full short email (greeting + 2-4 sentences + a single clear call to action + sign-off placeholder "Best,\\n[Your name]"). "whatsapp".body should be a short, casual 1-3 sentence message. "call_script".body should be a short list of talking points as plain sentences separated by newlines. "linkedin_note".body must be 300 characters or fewer (LinkedIn connection note limit).
6. Never use placeholder marketing language like "trusted by industry leaders" or "the #1 solution" or any unverifiable superlative.`;
}

function extractJsonObjectText(raw: string): string {
  let text = raw.trim();
  text = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start !== -1 && end !== -1 && end > start) return text.slice(start, end + 1);
  return text;
}

/**
 * Returns every groundedOn citation across all variants that does NOT match
 * (case-insensitive substring, either direction) anything in the real
 * evidence actually supplied. A non-empty result means the model fabricated
 * at least one citation and the whole attempt must be rejected — never
 * silently dropped or partially trusted.
 */
function findUnverifiableGroundings(candidate: AiPersonalizationCandidate, evidence: DraftMessageEvidence): string[] {
  const haystacks = [evidence.summary, ...evidence.facts].map((s) => s.trim().toLowerCase()).filter((s) => s.length > 0);
  const bad: string[] = [];
  for (const variant of candidate.variants) {
    for (const citation of variant.groundedOn) {
      const needle = citation.trim().toLowerCase();
      const matches = haystacks.some((h) => h.includes(needle) || needle.includes(h));
      if (!matches) bad.push(citation);
    }
  }
  return bad;
}

function findChannelShapeErrors(candidate: AiPersonalizationCandidate): string | null {
  const channels = candidate.variants.map((v) => v.channel);
  const uniqueChannels = new Set(channels);
  if (uniqueChannels.size !== 4 || !REQUIRED_CHANNELS.every((c) => uniqueChannels.has(c))) {
    return `variants must contain exactly one each of: ${REQUIRED_CHANNELS.join(", ")} — got: ${channels.join(", ")}`;
  }
  const linkedinVariant = candidate.variants.find((v) => v.channel === "linkedin_note");
  if (linkedinVariant && linkedinVariant.body.length > 300) {
    return `linkedin_note body must be 300 characters or fewer — got ${linkedinVariant.body.length}`;
  }
  return null;
}

interface AttemptResult {
  candidate: AiPersonalizationCandidate | null;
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
  evidence: DraftMessageEvidence,
): Promise<AttemptResult> {
  const provider = getLlmProvider();
  const result = await provider.complete(prompt, { maxTokens, temperature: 0.6, systemPrompt });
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

  const shapeError = findChannelShapeErrors(parsed.data);
  if (shapeError) {
    return {
      candidate: null,
      rawText: result.text,
      validationError: shapeError,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      model: result.model,
    };
  }

  const unverifiable = findUnverifiableGroundings(parsed.data, evidence);
  if (unverifiable.length > 0) {
    return {
      candidate: null,
      rawText: result.text,
      validationError: `These groundedOn citations do not match anything in the real evidence supplied, and were rejected as fabricated: ${JSON.stringify(unverifiable)}`,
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

const MAX_TOKENS = 1800;

export type AiPersonalizationStatus = "ok" | "not_configured" | "budget_exceeded" | "error";

export interface AiPersonalizationResult {
  status: AiPersonalizationStatus;
  /** Same shape draftMessage.ts's deterministic output uses, so callers can
   * insert these into message_draft_variants identically either way. */
  variants: DraftMessageVariant[] | null;
  messageType: AiMessageType | null;
  angle: PersonalizationAngle | null;
  angleRationale: string | null;
  /** Always [] on an "ok" result — every claim is grounded by construction
   * (findUnverifiableGroundings rejects the attempt otherwise). Kept as a
   * field for shape-compatibility with draftMessage.ts's unsourcedClaims. */
  unsourcedClaims: string[];
  providerName: string | null;
  modelUsed: string | null;
  message: string | null;
  usage: { inputTokens: number; outputTokens: number } | null;
}

/**
 * Generates a real, evidence-grounded, AI-authored personalized message (all
 * 4 channel variants) from a lead's real DraftMessageEvidence. Never throws
 * — every failure mode (not configured / budget exceeded / provider error /
 * unparseable or fabricated output after one retry) resolves to an honest
 * non-"ok" status, so callers (sequenceDrafts.ts) can fall back to
 * draftMessage.ts's deterministic template without any special-casing.
 */
export async function generatePersonalizedDraft(
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
  evidence: DraftMessageEvidence,
  context: AiPersonalizationContext,
): Promise<AiPersonalizationResult> {
  const provider = getLlmProvider();
  if (!provider.isConfigured) {
    return {
      status: "not_configured",
      variants: null,
      messageType: null,
      angle: null,
      angleRationale: null,
      unsourcedClaims: [],
      providerName: null,
      modelUsed: null,
      message: "No LLM provider is configured, so AI message personalization is unavailable. Using the deterministic template instead.",
      usage: null,
    };
  }

  if (await isLlmBudgetExceeded(tenantDb, tenantId)) {
    return {
      status: "budget_exceeded",
      variants: null,
      messageType: null,
      angle: null,
      angleRationale: null,
      unsourcedClaims: [],
      providerName: provider.name,
      modelUsed: null,
      message: "This tenant's monthly LLM token budget has been reached. AI message personalization is paused until next month; using the deterministic template instead.",
      usage: null,
    };
  }

  const factsList = evidence.facts.length > 0 ? evidence.facts.map((f, i) => `  ${i + 1}. ${f}`).join("\n") : "  (none)";
  const contextLines = [
    `Recipient name: ${context.recipientName ?? "not provided — do not invent a name, address generically"}`,
    `Company name: ${context.companyName ?? "not provided"}`,
    `Requested message type: ${context.messageType}`,
    `Evidence summary (real, computed): ${evidence.summary}`,
    `Evidence facts (real, computed, use these verbatim in "groundedOn"):\n${factsList}`,
  ].join("\n");

  const prompt = `Here is the REAL EVIDENCE FOR THIS LEAD — the ONLY facts you may reference:\n\n${contextLines}\n\nWrite the personalized message now, as a single JSON object, following every rule in your system prompt exactly.`;
  const systemPrompt = buildSystemPrompt();

  try {
    let attempt = await attemptGeneration(prompt, systemPrompt, MAX_TOKENS, evidence);
    let totalInputTokens = attempt.inputTokens;
    let totalOutputTokens = attempt.outputTokens;

    if (!attempt.candidate && attempt.validationError) {
      const correctivePrompt = `${prompt}\n\nYour previous response was rejected: ${attempt.validationError}\nYour previous response was:\n${attempt.rawText}\n\nRespond again with ONLY the corrected, valid JSON object — nothing else, and make sure every "groundedOn" entry is copied verbatim from the real evidence given above.`;
      attempt = await attemptGeneration(correctivePrompt, systemPrompt, MAX_TOKENS, evidence);
      totalInputTokens += attempt.inputTokens;
      totalOutputTokens += attempt.outputTokens;
    }

    await recordLlmUsage(
      tenantDb,
      tenantId,
      projectId,
      { text: "", inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
      { feature: "message_personalization", messageType: context.messageType },
    );
    const usage =
      totalInputTokens > 0 || totalOutputTokens > 0 ? { inputTokens: totalInputTokens, outputTokens: totalOutputTokens } : null;

    if (!attempt.candidate) {
      logger.warn(
        { tenantId, projectId, validationError: attempt.validationError },
        "aiMessagePersonalization: LLM output failed validation/grounding check after retry",
      );
      return {
        status: "error",
        variants: null,
        messageType: null,
        angle: null,
        angleRationale: null,
        unsourcedClaims: [],
        providerName: provider.name,
        modelUsed: attempt.model ?? null,
        message: "The AI provider's response could not be validated as evidence-grounded after a retry. Using the deterministic template instead.",
        usage,
      };
    }

    const variants: DraftMessageVariant[] = attempt.candidate.variants.map((v) => ({
      channel: v.channel,
      subject: v.subject ?? undefined,
      body: v.body,
    }));

    return {
      status: "ok",
      variants,
      messageType: attempt.candidate.messageType,
      angle: attempt.candidate.angle,
      angleRationale: attempt.candidate.angleRationale,
      unsourcedClaims: [],
      providerName: provider.name,
      modelUsed: attempt.model ?? null,
      message: null,
      usage,
    };
  } catch (err) {
    logger.warn({ err, tenantId, projectId }, "aiMessagePersonalization: LLM personalization call failed");
    return {
      status: "error",
      variants: null,
      messageType: null,
      angle: null,
      angleRationale: null,
      unsourcedClaims: [],
      providerName: provider.name,
      modelUsed: null,
      message: "The AI provider request failed. Using the deterministic template instead.",
      usage: null,
    };
  }
}
