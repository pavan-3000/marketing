import type { LlmProvider } from "./llmProvider.js";

/**
 * llmEvalHarness.ts: Milestone 5 (P4) section 5, a minimal REAL eval
 * harness for LLM-generated text.
 *
 * HONESTY NOTE: no real LLM API key exists in this environment (same
 * statement as llmProvider.ts), so this harness has never been run against
 * a real completion. What IS real here: the harness logic itself (running
 * a list of fixed prompts through a provider and checking the response
 * shape) and its checks (JSON-parseability, a rough token/length ceiling,
 * absence of obvious unfilled-template placeholder text) are exercised for
 * real in test/llmEvals.test.ts, against a fake/injectable LlmProvider that
 * returns canned responses — that is a genuine test of the harness and its
 * parsing/checking logic, NOT a skipped test and NOT a real LLM
 * validation. test/llmRealApi.skip.test.ts documents, separately and
 * explicitly, what running this harness against a real provider would mean.
 */

export interface LlmEvalCheck {
  /** Short, human-readable name of what this check verifies. */
  name: string;
  /** Returns true when `text` passes this check. */
  run: (text: string) => boolean;
}

export interface LlmEvalCase {
  name: string;
  prompt: string;
  systemPrompt?: string;
  maxTokens?: number;
  checks: LlmEvalCheck[];
}

export interface LlmEvalCheckResult {
  name: string;
  passed: boolean;
}

export interface LlmEvalCaseResult {
  name: string;
  /** Empty when the provider call itself failed — see `providerError`. */
  text: string;
  inputTokens: number;
  outputTokens: number;
  checks: LlmEvalCheckResult[];
  allPassed: boolean;
  /** Set when the provider call itself threw (network/auth/rate-limit/etc.) — a real, honest failure, never silently skipped or treated as a passing case. */
  providerError: string | null;
}

/**
 * Runs every case in `cases` through `provider`, applying each case's own
 * checks to the real returned text.
 *
 * Core Hardening Sprint Priority 5: a provider failure on ONE case no longer
 * aborts the entire eval run (the previous behavior — an uncaught throw from
 * `provider.complete` would crash runLlmEvals entirely, discarding every
 * other case's real result). Each case's provider call is now isolated:
 * a thrown error becomes a real, honest case result with `allPassed: false`
 * and `providerError` set to the real error message — "do not claim AI
 * quality based only on successful API calls" cuts both ways: a provider
 * failure must be visible as a real failed case, not swallowed into a
 * crashed test run that silently reports nothing for it.
 */
export async function runLlmEvals(provider: LlmProvider, cases: LlmEvalCase[]): Promise<LlmEvalCaseResult[]> {
  const results: LlmEvalCaseResult[] = [];
  for (const evalCase of cases) {
    try {
      const completion = await provider.complete(evalCase.prompt, {
        maxTokens: evalCase.maxTokens,
        systemPrompt: evalCase.systemPrompt,
      });
      const checks = evalCase.checks.map((check) => ({ name: check.name, passed: check.run(completion.text) }));
      results.push({
        name: evalCase.name,
        text: completion.text,
        inputTokens: completion.inputTokens,
        outputTokens: completion.outputTokens,
        checks,
        allPassed: checks.every((c) => c.passed),
        providerError: null,
      });
    } catch (err) {
      results.push({
        name: evalCase.name,
        text: "",
        inputTokens: 0,
        outputTokens: 0,
        checks: evalCase.checks.map((check) => ({ name: check.name, passed: false })),
        allPassed: false,
        providerError: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return results;
}

// ---------------------------------------------------------------------------
// Reusable checks
// ---------------------------------------------------------------------------

/** Passes when `text` parses as valid JSON (any shape). */
export const isValidJsonCheck: LlmEvalCheck = {
  name: "parses as valid JSON",
  run: (text) => {
    try {
      JSON.parse(text);
      return true;
    } catch {
      return false;
    }
  },
};

/**
 * Passes when `text` is under a rough token-count ceiling, approximated as
 * `text.length / 4` (a commonly-used, documented rough English-text
 * heuristic — this is NOT a real tokenizer; it is a cheap, honestly
 * approximate ceiling check, not a precise count. A real precise count
 * comes from the provider's own `usage.output_tokens`, never estimated
 * from text length in llmBudget.ts itself).
 */
export function underApproxTokenLimitCheck(maxTokens: number): LlmEvalCheck {
  return {
    name: `under ~${maxTokens} tokens (approximated as text.length / 4)`,
    run: (text) => text.length / 4 <= maxTokens,
  };
}

const PLACEHOLDER_PATTERNS = [/\[insert[^\]]*\]/i, /\[your[^\]]*\]/i, /\[placeholder[^\]]*\]/i, /\{\{[^}]*\}\}/, /<[A-Z_]+>/, /\bTODO\b/, /\bFIXME\b/, /\bLOREM IPSUM\b/i];

/** Passes when `text` contains no obvious unfilled-template placeholder text. */
export const noPlaceholderTextCheck: LlmEvalCheck = {
  name: "contains no placeholder text (e.g. [INSERT], {{var}}, TODO)",
  run: (text) => !PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(text)),
};

/** Passes when `text` is non-empty after trimming. */
export const nonEmptyCheck: LlmEvalCheck = {
  name: "non-empty response",
  run: (text) => text.trim().length > 0,
};

// ---------------------------------------------------------------------------
// Grounding check (Core Hardening Sprint Priority 5)
// ---------------------------------------------------------------------------

const STATISTIC_PATTERNS = [
  /\d+(?:\.\d+)?\s?%/g, // percentages: "42%", "3.5 %"
  /\$\s?\d[\d,]*(?:\.\d+)?\s?(?:k|m|b|million|billion|thousand)?\b/gi, // dollar amounts: "$500k", "$1,200,000"
  /\b\d[\d,]*(?:\.\d+)?x\b/gi, // multipliers: "3x", "2.5x"
];

/**
 * Passes when every numeric statistic (percentage, dollar amount, or "Nx"
 * multiplier) in `text` also appears, verbatim, somewhere in `context` — the
 * one, narrow, objectively-checkable slice of "factual grounding" this
 * codebase's own generator prompts already explicitly demand (e.g.
 * onboarding.ts's prompt: "Never invent facts... that are not implied by the
 * business information above... say so plainly instead of fabricating
 * specifics").
 *
 * HONEST LIMITATION: this is NOT a general grounding/hallucination
 * detector — it cannot catch an invented company name, an unsupported
 * qualitative claim, or a statistic that merely happens to reuse a number
 * that's ALSO coincidentally present in the context but attached to a
 * different claim. It catches exactly one concrete, previously-untested
 * failure mode: the model stating a specific percentage/dollar-figure/
 * multiplier that was never in the provided context at all. Use alongside
 * (never instead of) the existing JSON/schema/placeholder checks — the
 * evaluation suites for icpGenerator.ts/sequenceGenerator.ts/
 * discoveryStrategyGenerator.ts/etc. should each add this check with their
 * own real input context when next extended, not just this harness's
 * generic plumbing checks.
 */
export function noUngroundedStatisticsCheck(context: string): LlmEvalCheck {
  return {
    name: "no percentage/dollar-amount/multiplier statistic appears that isn't present in the provided context",
    run: (text) => {
      const contextNormalized = context.replace(/\s+/g, " ");
      for (const pattern of STATISTIC_PATTERNS) {
        const matches = text.match(pattern) ?? [];
        for (const match of matches) {
          const normalized = match.replace(/\s+/g, " ").trim();
          if (!contextNormalized.includes(normalized)) return false;
        }
      }
      return true;
    },
  };
}
