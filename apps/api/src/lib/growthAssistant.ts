import type { PoolClient } from "pg";
import { answerQuestion, INTENTS } from "./marketingQa.js";
import { runAgent } from "./agentPlatform/core/agentRunner.js";
import { growthAdvisorLlmAgent } from "./agentPlatform/agents/index.js";
import { getLlmProvider } from "./llmProvider.js";
import { logger } from "./logger.js";

/**
 * growthAssistant.ts: the "AI Growth Assistant" unified-workspace request
 * router (devlaunch-coming-soon roadmap item "Merge Ask DevLauch + AI Agent
 * Center"). This is a THIN ORCHESTRATION LAYER — it does not reimplement any
 * matching, querying, or LLM-calling logic. It composes two services that
 * already exist and already work:
 *
 *   1. marketingQa.ts's `answerQuestion` — the real, deterministic,
 *      SQL-backed intent classifier ("Ask DevLauch").
 *   2. agentPlatform's `runAgent` against the one general-purpose,
 *      project-grounded LLM agent in the registry (`growth_advisor_llm`,
 *      agentPlatform/agents/growthAdvisorLlmAgent.ts) — reused, not
 *      duplicated, as the fallback for questions the deterministic matcher
 *      doesn't recognize.
 *
 * Routing order (mirrors the spec's "intelligent request routing"):
 *   deterministic match → return it, tagged "deterministic".
 *   no match + no LLM provider configured → honest "unavailable", still
 *     returns the deterministic fallback text (the "try asking..." list)
 *     so the caller never sees an empty response.
 *   no match + LLM provider configured → run growth_advisor_llm for this
 *     project and return its real output, tagged "llm_agent" — NEVER
 *     mislabeled as a direct answer to the free-text question, since this
 *     agent's actual job is explaining this project's real, already-stored
 *     growth_advisor_recommendations rows. The response always says plainly
 *     which of the two actually produced the answer.
 */

export type GrowthAssistantProvenance = "deterministic" | "llm_agent" | "unavailable";

export interface GrowthAssistantAnswer {
  /** What actually produced `answer` — never fabricated, always one of these three. */
  provenanceType: GrowthAssistantProvenance;
  /** Set only when provenanceType === "deterministic". */
  matchedIntent: string | null;
  /** Set only when provenanceType === "llm_agent" (or an attempted-but-failed llm_agent call). */
  agentKey: string | null;
  answer: string;
  /** Grounding evidence strings, only ever present for an llm_agent answer. */
  evidence: string[] | null;
  tokensUsed: number | null;
  /** The fixed list of deterministic question types this project can answer today — always included so an unmatched/unavailable question still offers a next step. */
  suggestedQuestions: string[];
}

function suggestedQuestionList(): string[] {
  return INTENTS.map((i) => i.summary);
}

export async function routeQuestion(
  tenantDb: PoolClient,
  tenantId: string,
  projectId: string,
  question: string,
): Promise<GrowthAssistantAnswer> {
  const deterministic = await answerQuestion(tenantDb, tenantId, projectId, question);
  const suggestedQuestions = suggestedQuestionList();

  if (deterministic.matchedIntent) {
    return {
      provenanceType: "deterministic",
      matchedIntent: deterministic.matchedIntent,
      agentKey: null,
      answer: deterministic.answer,
      evidence: null,
      tokensUsed: null,
      suggestedQuestions,
    };
  }

  const provider = getLlmProvider();
  if (!provider.isConfigured) {
    return {
      provenanceType: "unavailable",
      matchedIntent: null,
      agentKey: null,
      answer: deterministic.answer,
      evidence: null,
      tokensUsed: null,
      suggestedQuestions,
    };
  }

  try {
    const result = await runAgent(
      growthAdvisorLlmAgent,
      {},
      { tenantDb, tenantId, projectId, actorUserId: null },
    );

    if (result.status === "budget_exceeded") {
      return {
        provenanceType: "unavailable",
        matchedIntent: null,
        agentKey: growthAdvisorLlmAgent.key,
        answer:
          "This project's monthly LLM budget is already used up, so the Growth Advisor agent can't run right now. " +
          deterministic.answer,
        evidence: null,
        tokensUsed: result.tokensUsed ?? null,
        suggestedQuestions,
      };
    }

    if (result.status !== "ok" || !result.output) {
      return {
        provenanceType: "unavailable",
        matchedIntent: null,
        agentKey: growthAdvisorLlmAgent.key,
        answer: result.error
          ? `The Growth Advisor agent couldn't answer that: ${result.error}. ${deterministic.answer}`
          : deterministic.answer,
        evidence: null,
        tokensUsed: result.tokensUsed ?? null,
        suggestedQuestions,
      };
    }

    const output = result.output as { summary?: string };
    return {
      provenanceType: "llm_agent",
      matchedIntent: null,
      agentKey: growthAdvisorLlmAgent.key,
      answer:
        output.summary ??
        "The Growth Advisor agent ran but didn't return a summary — see its full output in the AI Agents tab.",
      evidence: result.evidence ?? null,
      tokensUsed: result.tokensUsed,
      suggestedQuestions,
    };
  } catch (err) {
    logger.warn({ err, tenantId, projectId }, "growthAssistant: llm_agent fallback failed, returning deterministic fallback only");
    return {
      provenanceType: "unavailable",
      matchedIntent: null,
      agentKey: growthAdvisorLlmAgent.key,
      answer: deterministic.answer,
      evidence: null,
      tokensUsed: null,
      suggestedQuestions,
    };
  }
}
