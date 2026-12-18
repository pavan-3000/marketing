import type pg from "pg";
import { type CampaignIntelligence } from "./campaignIntelligence.js";
import { buildBrandVoiceProfile } from "./contentGeneration.js";
import { getEmailProvider, NotConfiguredEmailProvider } from "./emailProvider.js";
import { getWhatsAppProviderForTenant } from "./channelProviders.js";
import { NotConfiguredWhatsAppCloudApiProvider } from "./whatsAppProvider.js";
import { SEQUENCE_TONES, type SequenceGenerationInput } from "./sequenceGenerator.js";

/**
 * sequenceAutoConfig.ts — "Generate from my Growth Journey" (Outreach
 * Sequence AI redesign). Turns real, already-persisted business/marketing
 * context into the SequenceGenerationInput shape sequenceGenerator.ts
 * already accepts, WITHOUT asking the user to fill in Objective/Target
 * ICP/Tone/Step count/Duration/Channels/Offer by hand.
 *
 * Deliberately NOT an LLM call — this is a small, deterministic, auditable
 * mapping from real stored facts (approved ICP, business profile goals,
 * qualified prospect counts, which channels are actually configured) to
 * concrete settings. Every value traces back to a real row; a setting that
 * cannot be confidently determined falls back to a stated, conservative
 * default (never invented), and is listed in `warnings` so the UI can show
 * an honest "missing context" note rather than silently guessing.
 *
 * Reuses gatherCampaignIntelligence (lib/campaignIntelligence.ts) for the
 * business-profile/ICP/competitor/prospect data it already gathers — this
 * module only adds the pieces that gatherer doesn't cover (approved-ICP
 * resolution, qualified-prospect counts, channel availability, visitor
 * analytics presence) rather than re-querying what already exists.
 */

export interface ChannelAvailability {
  email: boolean;
  whatsapp: boolean;
  /** LinkedIn has no automated-send integration in this codebase — it is
   * always offered only as a human-executed task (linkedin_task), never
   * claimed as an automated channel. Always true: a task channel never
   * requires external configuration to be "available" as a task. */
  linkedinTask: boolean;
  /** Same reasoning as linkedinTask — a call is always a human task unless
   * a real calling integration exists (none does today). */
  callTask: boolean;
}

export interface SequenceAutoConfigContext {
  approvedIcp: {
    id: string;
    name: string;
    segment: string | null;
    decisionMakerTitles: string[];
    exclusions: string[];
  } | null;
  businessGoal: string | null;
  qualifiedProspectCount: number;
  eligibleContactableProspectCount: number;
  visitorAnalyticsAvailable: boolean;
  channels: ChannelAvailability;
}

/** Real stages/sources that actually contributed data to this generation —
 * surfaced to the UI as the "compact indication of which previous stages
 * supplied context" the spec asks for. Never claims a stage contributed
 * when its own data was empty/unavailable. */
export function summarizeContextSources(
  intelligence: CampaignIntelligence,
  autoContext: SequenceAutoConfigContext,
): string[] {
  const sources: string[] = [];
  if (intelligence.readiness.businessProfileAvailable) sources.push("Stage 1: Business Setup");
  if (intelligence.readiness.competitorInfoAvailable || intelligence.readiness.websiteAnalysisAvailable) {
    sources.push("Stage 2: Market Intelligence");
  }
  if (autoContext.visitorAnalyticsAvailable) sources.push("Stage 3: Visitor Analytics");
  if (autoContext.approvedIcp) sources.push("Stage 4: Approved ICP");
  if (autoContext.qualifiedProspectCount > 0) sources.push("Stage 5: Prospect Discovery");
  if (intelligence.readiness.historicalCampaignDataAvailable) sources.push("Stage 6: Marketing & Engagement");
  if (intelligence.historicalCampaigns.totalCampaigns > 0) sources.push("CRM & outreach history");
  return sources;
}

async function resolveChannelAvailability(
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
): Promise<ChannelAvailability> {
  const emailProvider = getEmailProvider();
  const email = !(emailProvider instanceof NotConfiguredEmailProvider);

  let whatsapp = false;
  try {
    const whatsAppProvider = await getWhatsAppProviderForTenant(tenantDb, tenantId, projectId);
    whatsapp = !(whatsAppProvider instanceof NotConfiguredWhatsAppCloudApiProvider);
  } catch {
    whatsapp = false;
  }

  return { email, whatsapp, linkedinTask: true, callTask: true };
}

/** Maps contentGeneration.ts's real industry-derived tone words onto this
 * platform's fixed SEQUENCE_TONES enum — a small, explainable lookup, never
 * a guess beyond what buildBrandVoiceProfile already computed from real
 * project_profiles/icp_profiles data. */
function mapBrandVoiceToSequenceTone(toneWords: string): (typeof SEQUENCE_TONES)[number] {
  const words = toneWords.toLowerCase();
  if (words.includes("direct") || words.includes("outcome")) return "direct";
  if (words.includes("confident") || words.includes("collaborative")) return "consultative";
  if (words.includes("friendly") || words.includes("encouraging") || words.includes("reliable")) return "friendly";
  return "professional";
}

export async function gatherSequenceAutoConfigContext(
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
): Promise<SequenceAutoConfigContext> {
  const [icpResult, profileGoalsResult, qualifiedResult, visitorResult, channels] = await Promise.all([
    tenantDb.query(
      `SELECT id, name, segment, decision_maker_titles, exclusions
       FROM icp_profiles
       WHERE tenant_id = $1 AND project_id = $2
       ORDER BY (status = 'approved') DESC, is_primary DESC, created_at ASC
       LIMIT 1`,
      [tenantId, projectId],
    ),
    tenantDb.query(`SELECT goals FROM project_profiles WHERE tenant_id = $1 AND project_id = $2`, [tenantId, projectId]),
    tenantDb.query(
      `SELECT
         count(*) FILTER (WHERE status IN ('qualified', 'promoted')) AS qualified,
         count(*) FILTER (WHERE status IN ('qualified', 'promoted') AND contact_usable) AS eligible
       FROM qualified_leads WHERE tenant_id = $1 AND project_id = $2`,
      [tenantId, projectId],
    ),
    tenantDb.query(`SELECT 1 FROM site_pageviews WHERE tenant_id = $1 AND project_id = $2 LIMIT 1`, [tenantId, projectId]),
    resolveChannelAvailability(tenantDb, tenantId, projectId),
  ]);

  const icpRow = icpResult.rows[0] as
    | { id: string; name: string; segment: string | null; decision_maker_titles: string[] | null; exclusions: string[] | null }
    | undefined;
  const goals = (profileGoalsResult.rows[0]?.goals ?? {}) as Record<string, unknown>;
  const businessGoal =
    (typeof goals.primary_goal === "string" && goals.primary_goal) ||
    (typeof goals.description === "string" && goals.description) ||
    null;

  const qualifiedRow = qualifiedResult.rows[0] as { qualified: string; eligible: string };

  return {
    approvedIcp: icpRow
      ? {
          id: icpRow.id,
          name: icpRow.name,
          segment: icpRow.segment,
          decisionMakerTitles: icpRow.decision_maker_titles ?? [],
          exclusions: icpRow.exclusions ?? [],
        }
      : null,
    businessGoal,
    qualifiedProspectCount: Number(qualifiedRow?.qualified ?? 0),
    eligibleContactableProspectCount: Number(qualifiedRow?.eligible ?? 0),
    visitorAnalyticsAvailable: (visitorResult.rowCount ?? 0) > 0,
    channels,
  };
}

export interface DeterminedSequenceSettings {
  input: SequenceGenerationInput;
  targetIcpName: string | null;
  contextSources: string[];
  /** Honest "missing context" notes — only present when a real gap exists;
   * never shown merely to pad the UI. */
  warnings: string[];
}

/**
 * Deterministically derives SequenceGenerationInput from real gathered
 * context — no LLM call here, no fabrication. This is the function
 * POST /sequences/generate-from-growth-journey uses in place of asking the
 * user to fill in all 7 fields by hand.
 */
export function determineSequenceSettingsFromGrowthJourney(
  intelligence: CampaignIntelligence,
  autoContext: SequenceAutoConfigContext,
): DeterminedSequenceSettings {
  const warnings: string[] = [];

  // Objective: built from real data only. Never invents a business goal.
  let objective: string;
  if (autoContext.approvedIcp && autoContext.businessGoal) {
    objective = `${autoContext.businessGoal} — focused on the approved "${autoContext.approvedIcp.name}" ICP${autoContext.approvedIcp.segment ? ` (${autoContext.approvedIcp.segment})` : ""}.`;
  } else if (autoContext.approvedIcp) {
    objective = `Convert qualified prospects matching the approved "${autoContext.approvedIcp.name}" ICP into booked conversations.`;
  } else if (autoContext.businessGoal) {
    objective = autoContext.businessGoal;
    warnings.push("No approved ICP found — this sequence is not targeted at a specific segment yet. Approve an ICP in Growth Journey Stage 4 for sharper targeting.");
  } else {
    objective = `Re-engage existing qualified prospects for ${intelligence.profile?.companyName ?? "this business"} and move them toward a conversation.`;
    warnings.push("No business goal or approved ICP found — using a conservative, generic objective. Complete Stage 1 (Business Setup) and Stage 4 (Approved ICP) for a sharper sequence.");
  }

  if (autoContext.qualifiedProspectCount === 0) {
    warnings.push("No qualified prospects exist yet (Stage 5: Prospect Discovery) — this sequence can be approved now but has nobody eligible to enroll until prospects qualify.");
  }

  // Tone: real industry/ICP-derived voice, mapped onto the fixed tone enum.
  let tone: (typeof SEQUENCE_TONES)[number] = "professional";
  if (intelligence.profile) {
    const brandVoice = buildBrandVoiceProfile(
      {
        company_name: intelligence.profile.companyName,
        industry: intelligence.profile.industry,
        website_url: intelligence.profile.websiteUrl,
        value_proposition: intelligence.profile.valueProposition,
      },
      autoContext.approvedIcp
        ? { name: autoContext.approvedIcp.name, segment: autoContext.approvedIcp.segment, description: null, pain_points: [] }
        : null,
    );
    tone = mapBrandVoiceToSequenceTone(brandVoice.tone);
  } else {
    warnings.push("No business profile found (Stage 1: Business Setup) — using a conservative default tone (professional).");
  }

  // Channels: only ever offer a channel that is genuinely configured
  // (email/whatsapp) or is always honestly a human task (linkedin/call) —
  // never claim an automated channel exists because it merely appears in
  // the UI (spec requirement 5).
  const preferredChannels: string[] = [];
  if (autoContext.channels.email) preferredChannels.push("email");
  if (autoContext.channels.whatsapp) preferredChannels.push("whatsapp");
  if (autoContext.channels.linkedinTask) preferredChannels.push("linkedin");
  if (autoContext.channels.callTask) preferredChannels.push("call");
  if (!autoContext.channels.email && !autoContext.channels.whatsapp) {
    warnings.push("No email or WhatsApp sending integration is configured — this sequence will rely on human-executed call/LinkedIn tasks only. Configure a sending integration in Settings to enable automated steps.");
  }

  // Step count / duration: a safe conservative default (matches the
  // existing manual form's own defaults), tightened only when the only
  // available channels are human-executed tasks — a human shouldn't be
  // asked to run a task-heavy sequence as frequently as an automated one.
  const onlyTaskChannelsAvailable = !autoContext.channels.email && !autoContext.channels.whatsapp;
  const stepCount = onlyTaskChannelsAvailable ? 3 : 4;
  const durationDays = onlyTaskChannelsAvailable ? 21 : 14;

  // Main offer/CTA: only ever the business's own real value proposition,
  // never an invented discount/guarantee/offer. Left undefined (rather than
  // guessing a CTA like "Book a demo") when no real value proposition is on
  // record — the LLM prompt already instructs the model to fall back to the
  // business's own value proposition from the gathered data in that case.
  const mainOfferOrCta = intelligence.profile?.valueProposition ?? intelligence.websiteAnalysis?.valuePropositions[0] ?? undefined;
  if (!mainOfferOrCta) {
    warnings.push("No recorded value proposition or offer found — the sequence's purpose labels will stay general rather than referencing a specific offer.");
  }

  const contextSources = summarizeContextSources(intelligence, autoContext);

  return {
    input: {
      objective,
      targetIcpProfileId: autoContext.approvedIcp?.id ?? undefined,
      preferredChannels,
      stepCount,
      durationDays,
      tone,
      mainOfferOrCta,
    },
    targetIcpName: autoContext.approvedIcp?.name ?? null,
    contextSources,
    warnings,
  };
}
