/**
 * promptVersions.ts — Core Hardening Sprint Priority 5: this codebase had NO
 * prompt-version tracking anywhere (confirmed via a repo-wide audit: no
 * `prompts` table, no PROMPT_VERSION constant, no versioned system-prompt
 * text in any of the ~15 real LLM-generation call sites). Every generated
 * prompt is a plain inline string literal per generator file.
 *
 * This is the minimal, additive seam: ONE named constant per generator's
 * prompt, threaded into that call's recordLlmUsage() metadata (llmBudget.ts)
 * so a later change to a prompt's wording is attributable in the real,
 * persisted usage_events row it produced — without a new table, a new
 * migration, or rewriting any generator's actual prompt logic.
 *
 * Scope note: only the generator touched by this sprint (onboarding.ts's
 * GET /ai-recommendations) is wired to this file today. Retrofitting the
 * other ~14 recordLlmUsage call sites (icpGenerator.ts, sequenceGenerator.ts,
 * discoveryStrategyGenerator.ts, campaignGenerator.ts, growthAssistant's
 * agent definitions, etc.) is deliberately left as a separate, larger
 * follow-up — doing all of them in one pass here would be exactly the kind
 * of scope expansion this sprint was explicitly told not to do. Each one
 * should add its own entry here and pass `promptVersion: PROMPT_VERSIONS.x`
 * in its own recordLlmUsage metadata when it is next touched.
 *
 * Bump a value here whenever that prompt's actual wording changes materially
 * (not for a typo fix) — it is a plain string, not a semver, so "v2",
 * "2026-12-02", or a short slug are all valid; the only contract is that it
 * changes when the prompt does.
 */
export const PROMPT_VERSIONS = {
  onboardingAiRecommendations: "v1",
} as const;

export type PromptVersionKey = keyof typeof PROMPT_VERSIONS;
