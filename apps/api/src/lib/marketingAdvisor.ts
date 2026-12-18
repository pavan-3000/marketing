import type { PoolClient } from "pg";
import { recommendNextActions } from "./nextBestAction.js";
import { runOptional, firstCount } from "./pgOptional.js";
import { getLlmProvider } from "./llmProvider.js";
import { isLlmBudgetExceeded, recordLlmUsage } from "./llmBudget.js";
import { logger } from "./logger.js";

/**
 * AI Marketing Advisor (spec section 8) — a shared intelligence layer
 * aggregating what this codebase ALREADY computes elsewhere (nextBestAction
 * .ts's rule-based recommendations, real campaign/content approval queues,
 * persisted audience segments, real workflow automation activity) into one
 * answer set for the spec's named questions. No new extraction/scoring
 * logic lives here — this is a read-only rollup + optional LLM-polish
 * layer, same two-tier honesty convention as growthIntelligenceSummary.ts:
 * try the real configured LLM provider to turn the real facts into a
 * narrative; on ANY failure/no-credentials, fall back to the deterministic
 * facts themselves, tagged honestly.
 */

export interface MarketingAdvisorFacts {
  nextBestActions: string[];
  pendingCampaignApprovals: number;
  pendingContentItems: number;
  segmentCounts: Array<{ segmentKey: string; memberCount: number }>;
  activeWorkflowAutomations: number;
  recentWorkflowExecutions7d: number;
}

export interface MarketingAdvisorResponse {
  facts: MarketingAdvisorFacts;
  narrative: { text: string; source: "ai_generated" | "deterministic_fallback" };
}

export async function gatherMarketingAdvisorFacts(
  tenantDb: PoolClient,
  tenantId: string,
  projectId: string,
): Promise<MarketingAdvisorFacts> {
  const nextBestActions = await recommendNextActions(tenantDb, tenantId, projectId);

  const pendingCampaignsResult = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count FROM campaigns WHERE tenant_id = $1 AND project_id = $2 AND status = 'pending_approval'`,
    [tenantId, projectId],
    "campaigns",
  );
  const pendingContentResult = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count FROM content_calendar_items cci
     JOIN content_calendars cc ON cc.id = cci.calendar_id
     WHERE cc.tenant_id = $1 AND cc.project_id = $2 AND cci.status = 'draft'`,
    [tenantId, projectId],
    "content_calendar_items",
  );
  const segmentsResult = await runOptional<{ segment_key: string; count: number }>(
    tenantDb,
    `SELECT segment_key, count(*)::int AS count FROM audience_segment_memberships
     WHERE tenant_id = $1 AND project_id = $2 GROUP BY segment_key`,
    [tenantId, projectId],
    "audience_segment_memberships",
  );
  const activeWorkflowsResult = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count FROM workflow_definitions WHERE tenant_id = $1 AND project_id = $2 AND status = 'active'`,
    [tenantId, projectId],
    "workflow_definitions",
  );
  const recentExecutionsResult = await runOptional<{ count: number }>(
    tenantDb,
    `SELECT count(*)::int AS count FROM workflow_executions
     WHERE tenant_id = $1 AND project_id = $2 AND started_at >= now() - interval '7 days'`,
    [tenantId, projectId],
    "workflow_executions",
  );

  return {
    nextBestActions,
    pendingCampaignApprovals: pendingCampaignsResult.degraded ? 0 : firstCount(pendingCampaignsResult),
    pendingContentItems: pendingContentResult.degraded ? 0 : firstCount(pendingContentResult),
    segmentCounts: segmentsResult.degraded ? [] : segmentsResult.rows.map((r) => ({ segmentKey: r.segment_key, memberCount: r.count })),
    activeWorkflowAutomations: activeWorkflowsResult.degraded ? 0 : firstCount(activeWorkflowsResult),
    recentWorkflowExecutions7d: recentExecutionsResult.degraded ? 0 : firstCount(recentExecutionsResult),
  };
}

function buildDeterministicNarrative(facts: MarketingAdvisorFacts): string {
  const parts: string[] = [];
  if (facts.nextBestActions.length > 0) {
    parts.push(...facts.nextBestActions);
  } else {
    parts.push("No rule-based marketing recommendations are currently flagged.");
  }
  if (facts.pendingCampaignApprovals > 0) {
    parts.push(`${facts.pendingCampaignApprovals} campaign(s) are waiting for approval.`);
  }
  if (facts.pendingContentItems > 0) {
    parts.push(`${facts.pendingContentItems} content item(s) are still in draft.`);
  }
  const topSegment = [...facts.segmentCounts].sort((a, b) => b.memberCount - a.memberCount)[0];
  if (topSegment && topSegment.memberCount > 0) {
    parts.push(`Your largest real audience segment is "${topSegment.segmentKey.replace(/_/g, " ")}" with ${topSegment.memberCount} member(s).`);
  }
  if (facts.activeWorkflowAutomations === 0) {
    parts.push("No marketing automation workflows are active yet.");
  } else {
    parts.push(`${facts.activeWorkflowAutomations} automation workflow(s) are active, with ${facts.recentWorkflowExecutions7d} run(s) in the last 7 days.`);
  }
  return parts.join(" ");
}

function factsToPromptContext(facts: MarketingAdvisorFacts): string {
  return [
    `Rule-based recommendations: ${facts.nextBestActions.length > 0 ? facts.nextBestActions.join(" | ") : "none"}`,
    `Campaigns pending approval: ${facts.pendingCampaignApprovals}`,
    `Content items still in draft: ${facts.pendingContentItems}`,
    `Audience segment counts: ${facts.segmentCounts.map((s) => `${s.segmentKey}=${s.memberCount}`).join(", ") || "none computed yet"}`,
    `Active marketing automation workflows: ${facts.activeWorkflowAutomations}`,
    `Workflow runs in the last 7 days: ${facts.recentWorkflowExecutions7d}`,
  ].join("\n");
}

export async function getMarketingAdvisorResponse(
  tenantDb: PoolClient,
  tenantId: string,
  projectId: string,
): Promise<MarketingAdvisorResponse> {
  const facts = await gatherMarketingAdvisorFacts(tenantDb, tenantId, projectId);

  if (
    facts.nextBestActions.length === 0 &&
    facts.pendingCampaignApprovals === 0 &&
    facts.pendingContentItems === 0 &&
    facts.segmentCounts.length === 0 &&
    facts.activeWorkflowAutomations === 0
  ) {
    return { facts, narrative: { text: buildDeterministicNarrative(facts), source: "deterministic_fallback" } };
  }

  try {
    const provider = getLlmProvider();
    if (!provider.isConfigured) {
      return { facts, narrative: { text: buildDeterministicNarrative(facts), source: "deterministic_fallback" } };
    }
    if (await isLlmBudgetExceeded(tenantDb, tenantId)) {
      return { facts, narrative: { text: buildDeterministicNarrative(facts), source: "deterministic_fallback" } };
    }
    const context = factsToPromptContext(facts);
    const prompt = `You are a B2B marketing advisor. Based ONLY on the real facts below, write 2-4 sentences recommending what this business should do next to generate demand. Never invent a fact, number or name not present below.

Facts:
${context}

Respond with plain prose only (no markdown, no JSON).`;
    const completion = await provider.complete(prompt, {
      maxTokens: 400,
      systemPrompt: "Respond with a short plain-prose marketing recommendation only. No markdown, no JSON, no preamble.",
    });
    await recordLlmUsage(tenantDb, tenantId, projectId, completion, { feature: "marketing_advisor" });
    const text = completion.text.trim();
    if (!text) return { facts, narrative: { text: buildDeterministicNarrative(facts), source: "deterministic_fallback" } };
    return { facts, narrative: { text, source: "ai_generated" } };
  } catch (err) {
    logger.error({ err }, "marketing advisor: LLM provider call failed, falling back to deterministic narrative");
    return { facts, narrative: { text: buildDeterministicNarrative(facts), source: "deterministic_fallback" } };
  }
}
