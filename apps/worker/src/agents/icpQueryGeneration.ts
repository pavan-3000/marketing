/**
 * Sprint 1.6 Workstream 1 — ICP-aware search query + evidence-term
 * generation. Root cause this fixes: Sprint 1.5's live validation found
 * Tavily sources returning MBA-college rankings for an Engineering
 * Colleges & Placement Offices ICP, traced to one enabled source's stored
 * query falling back to the generic `${industry} ${geography}` join
 * ("college training and placement departments India" — no "engineering"
 * anywhere in that phrase, so Tavily correctly, but unhelpfully, matched
 * ANY college's placement department, MBA included).
 *
 * Deliberately NOT hardcoded to engineering colleges or any other single
 * vertical — every query/term is derived from the ICP's OWN stored fields
 * (name, firmographics.geography), so the same functions work for any
 * saved ICP. No LLM call, no new search/provider system — this only
 * constructs better INPUT strings for the existing Tavily connector.
 */

export interface IcpProfileForQueryGeneration {
  name: string;
  firmographics: { geography?: string | null } | null;
}

/** Strips a trailing parenthetical qualifier a human operator tacked onto
 * the ICP name for their own bookkeeping, e.g. "Engineering Colleges &
 * Placement Offices (Bulk Academy Seats)" -> "Engineering Colleges &
 * Placement Offices" — the parenthetical describes DevLauch's OWN offer,
 * not the prospect's identity, so it would only pollute a search query. */
function stripParenthetical(text: string): string {
  return text.replace(/\s*\([^)]*\)\s*$/, "").trim();
}

/** Splits a compound ICP name on "&"/" and " into its component target
 * types, e.g. "Engineering Colleges & Placement Offices" ->
 * ["Engineering Colleges", "Placement Offices"]. An ICP name with nothing
 * to split just returns itself as the one part. */
function splitCompoundName(text: string): string[] {
  const parts = text
    .split(/\s*(?:&|\band\b)\s*/i)
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : [text];
}

/**
 * Generates up to `maxQueries` real-English search queries from an ICP's
 * own saved name + target geography — the combined name first (the
 * broadest, most specific query), then each compound component on its own
 * (narrower, catches cases where the combined phrase is too long for a
 * search engine to match well). Never invents a vertical/category the ICP
 * itself didn't name.
 */
export function generateIcpSearchQueries(icp: IcpProfileForQueryGeneration, maxQueries = 4): string[] {
  const geography = icp.firmographics?.geography?.trim();
  const baseName = stripParenthetical(icp.name);
  const combined = geography ? `${baseName} in ${geography}` : baseName;
  const parts = splitCompoundName(baseName).map((part) => (geography ? `${part} in ${geography}` : part));

  const seen = new Set<string>();
  const queries: string[] = [];
  for (const q of [combined, ...parts]) {
    if (seen.has(q)) continue;
    seen.add(q);
    queries.push(q);
    if (queries.length >= maxQueries) break;
  }
  return queries;
}

/**
 * Derives lowercase evidence-matching terms from the SAME ICP name split
 * used for query generation — e.g. "engineering colleges", "placement
 * offices" — for checking whether a candidate's crawled official-site
 * content actually represents this ICP's target institution type. Returned
 * terms are meant to be UNIONED with (not replace) a category-specific
 * synonym list such as institutionEvidence.ts's engineering-education terms
 * — this generic derivation alone can't know synonyms like "polytechnic" or
 * "B.Tech" that the ICP name itself never spells out, but every ICP gets
 * at least this much, with zero hardcoding to one vertical.
 */
export function generateIcpEvidenceTerms(icp: IcpProfileForQueryGeneration): string[] {
  const baseName = stripParenthetical(icp.name);
  return splitCompoundName(baseName).map((part) => part.toLowerCase());
}
