import type { DecisionMakerCandidate, DecisionMakerProvider, DecisionMakerLookupInput } from "./decisionMakerProvider.js";
import { getLocalPartAndDomain, isRoleBasedLocalPart } from "./emailVerification.js";

/**
 * decisionMakerIdentification.ts: Workstream G1 — extends (never replaces)
 * the existing decision-maker waterfall in decisionMakerProvider.ts /
 * providerWaterfall.ts. Nothing here calls a provider or touches the
 * network; it is a pure, deterministic ranking step applied AFTER real
 * candidates have already been returned by findDecisionMakers() (Hunter /
 * Clearbit / Apollo / the honest NotConfigured stub).
 *
 * Deliberately NOT ML / NOT LLM-based: this is simple, auditable
 * keyword/string matching between a contact's existing `title` field (a
 * real value a provider actually returned, per DecisionMakerCandidate's own
 * contract — "never fabricated") and a tenant-supplied list of target
 * roles (e.g. ["VP Sales", "Head of Growth", "CMO"]). Every score this
 * module produces is fully explained by `matchedKeywords` — nothing is a
 * black box.
 */

/** A contact ranked by relevance against a target-role list. Carries the
 * original candidate through unchanged (rankDecisionMakersByRelevance never
 * mutates/invents a name/title/email — it only adds a score on top of
 * whatever the provider waterfall already returned). */
export interface RankedContact {
  contact: DecisionMakerCandidate;
  /** 0 when the title didn't match any target role at all (still included
   * in the output — ranking, not filtering, is this function's job;
   * callers decide whether to drop zero-score contacts). */
  score: number;
  /** Which target-role keywords this contact's title actually matched,
   * for transparency ("why was this contact ranked here"). Empty when
   * score is 0. */
  matchedKeywords: string[];
  /** The single target role (from the input list) this contact's title
   * matched best, or null when nothing matched. */
  bestMatchedRole: string | null;
}

const STOP_WORDS = new Set(["of", "the", "and", "for", "at", "a", "an", "in", "to"]);

/** Splits a role/title string into lowercase, de-duplicated keyword tokens,
 * dropping punctuation and common stop words so "Head of Growth" tokenizes
 * to ["head", "growth"] rather than also matching every "of"/"the" in any
 * unrelated title. */
function tokenize(value: string): string[] {
  const tokens = value
    .toLowerCase()
    .replace(/[^a-z0-9\s&/-]/g, " ")
    .split(/[\s/&-]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !STOP_WORDS.has(t));
  return Array.from(new Set(tokens));
}

/**
 * Scores one contact's title against one target role string. Scoring is
 * simple and explainable, highest-confidence match first:
 *   - exact match (case-insensitive, trimmed) of title === targetRole: 100
 *   - title contains the full targetRole phrase (e.g. title "Senior VP
 *     Sales, EMEA" contains "VP Sales" only if the whole phrase is a
 *     substring — handled by the exact-phrase check below): 80
 *   - every keyword token of targetRole appears somewhere in the title's
 *     tokens (e.g. target "Head of Growth" tokens [head, growth] both
 *     present in title "Growth Lead" only if both tokens present — here
 *     "head" would be missing, so this branch needs ALL tokens): 60
 *   - at least one keyword token overlaps (e.g. target "VP Sales" and
 *     title "Sales Director" share "sales"): 30 per matched token, capped
 *     at 59 so a partial overlap never outranks a full-token match.
 *   - no overlap at all: 0.
 */
function scoreTitleAgainstRole(title: string, targetRole: string): { score: number; matched: boolean } {
  const normalizedTitle = title.trim().toLowerCase();
  const normalizedRole = targetRole.trim().toLowerCase();
  if (normalizedTitle.length === 0 || normalizedRole.length === 0) return { score: 0, matched: false };

  if (normalizedTitle === normalizedRole) return { score: 100, matched: true };
  if (normalizedTitle.includes(normalizedRole)) return { score: 80, matched: true };

  const roleTokens = tokenize(targetRole);
  const titleTokens = new Set(tokenize(title));
  if (roleTokens.length === 0) return { score: 0, matched: false };

  const overlap = roleTokens.filter((t) => titleTokens.has(t));
  if (overlap.length === roleTokens.length) return { score: 60, matched: true };
  if (overlap.length > 0) return { score: Math.min(30 * overlap.length, 59), matched: true };

  return { score: 0, matched: false };
}

/**
 * Ranks existing contact records (already returned by the real provider
 * waterfall — see decisionMakerProvider.ts's findDecisionMakers) by how
 * well their `title` matches a tenant-supplied list of target roles.
 *
 * Deterministic and pure: no network call, no randomness, no fabrication —
 * a contact with `title: null` (a provider that found the person but not
 * their title) always scores 0 and is never guessed at. Contacts are
 * returned in descending score order (ties keep their original relative
 * order — stable sort).
 */
export function rankDecisionMakersByRelevance(
  contacts: readonly DecisionMakerCandidate[],
  targetRoles: readonly string[],
): RankedContact[] {
  const ranked: RankedContact[] = contacts.map((contact) => {
    if (!contact.title || targetRoles.length === 0) {
      return { contact, score: 0, matchedKeywords: [], bestMatchedRole: null };
    }

    let bestScore = 0;
    let bestRole: string | null = null;
    const matchedKeywords = new Set<string>();

    for (const role of targetRoles) {
      const { score, matched } = scoreTitleAgainstRole(contact.title, role);
      if (matched) {
        for (const token of tokenize(role)) {
          if (new Set(tokenize(contact.title)).has(token)) matchedKeywords.add(token);
        }
      }
      if (score > bestScore) {
        bestScore = score;
        bestRole = role;
      }
    }

    return {
      contact,
      score: bestScore,
      matchedKeywords: Array.from(matchedKeywords),
      bestMatchedRole: bestRole,
    };
  });

  // Stable sort descending by score (Array.prototype.sort is specified as
  // stable since ES2019 — Node's engine here guarantees this).
  return ranked
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => b.entry.score - a.entry.score || a.index - b.index)
    .map(({ entry }) => entry);
}

/**
 * Sprint 1.3: reasonable, product-agnostic default list of buyer-persona
 * titles — used ONLY as a fallback when no tenant-specific target-role list
 * is available (no approved `icp_profiles.decision_maker_titles` configured
 * yet for this project, and no caller-supplied Apollo titleGroups/jobTitles
 * filter either). Includes apolloDecisionMakerProvider.ts's existing
 * DEFAULT_DECISION_MAKER_TITLES small-business defaults plus the spec's own
 * named example personas (CTO, Head of Sales/Marketing, and the
 * training-institute-specific "Placement Head"/"Training & Placement
 * Officer" roles) — a narrowing DEFAULT, never a forced single ICP; any real
 * targetRoles list passed to rankDecisionMakersByRelevance/
 * filterRelevantCandidates always takes priority over this.
 */
export const DEFAULT_ICP_DECISION_MAKER_TITLES: readonly string[] = [
  "owner",
  "founder",
  "co-founder",
  "ceo",
  "president",
  "managing director",
  "general manager",
  "director",
  "vp",
  "vice president",
  "head of",
  "cto",
  "chief technology officer",
  "coo",
  "chief operating officer",
  "cio",
  "chief information officer",
  "head of sales",
  "sales director",
  "vp sales",
  "cro",
  "chief revenue officer",
  "head of marketing",
  "marketing director",
  "cmo",
  "placement head",
  "head of placements",
  "placement officer",
  "training and placement officer",
  "training & placement officer",
  "tpo",
  // Gap closed (docs/PROSPECT_DISCOVERY_PRODUCTION_READINESS.md): these were
  // already treated as authority-level language by this file's own
  // AUTHORITY_TOKENS/classifyDecisionMakerRole, but were never searchable/
  // filterable TARGET roles here — the upstream relevance filter
  // (filterRelevantCandidates/withRelevanceFilter, applied in
  // decisionMakerProvider.ts's buildDecisionMakerWaterfallForTenant) runs
  // BEFORE classification, so a real Hunter-returned contact titled exactly
  // "Principal" or "Registrar" scored 0 against every entry above and was
  // silently dropped before classification ever saw it — a real,
  // self-inconsistent bug, not a provider/data limitation. These titles are
  // also the exact education-institution leadership roles this spec names.
  "dean",
  "principal",
  "vice principal",
  "chairman",
  "chairperson",
  "registrar",
  "provost",
  "head of partnerships",
  "partnerships director",
  "vp partnerships",
  "admissions head",
  "head of admissions",
  "admissions director",
  "admissions officer",
];

/**
 * True when a candidate's ONLY identity is a generic/shared-inbox email
 * (info@, contact@, support@, sales@, etc. — emailVerification.ts's existing
 * `isRoleBasedLocalPart`, reused rather than re-implemented) with no real
 * person name ever resolved — i.e. the provider adapter fell back to the
 * email address itself as `name` (HunterProvider's/ClearbitProvider's own
 * documented "no first/last name, no fabrication" convention: `name: c.email`
 * when nothing better was returned). A candidate like this must never
 * satisfy the "relevant decision-maker found" requirement on its own, no
 * matter what score a stray `title` string produced — a shared team inbox is
 * not a decision-maker, named or otherwise.
 */
export function isGenericOnlyCandidate(contact: DecisionMakerCandidate): boolean {
  if (!contact.email || contact.name !== contact.email) return false;
  const parts = getLocalPartAndDomain(contact.email);
  return parts !== null && isRoleBasedLocalPart(parts.localPart);
}

/**
 * Minimum rankDecisionMakersByRelevance score a candidate must clear to
 * count as a genuinely relevant decision-maker (not merely "ranked above
 * zero"). Sprint 1.3 live end-to-end validation (real Hunter domain-search
 * data, real DB) surfaced the exact failure mode this guards against: a
 * weak single-generic-word partial-token-overlap match (scoreTitleAgainstRole's
 * 30-59 band, e.g. target "General Manager" vs. an unrelated title like
 * "Partner Sales Manager" sharing only the generic word "manager") let a
 * real-but-WRONG person through — in that live case, an employee of the
 * directory site (yelp.com) the organization's domain happened to be, not
 * anyone at the actual organization. rankDecisionMakersByRelevance's own doc
 * comment already describes that band as weaker evidence ("never outranks
 * a full-token match") — fine for ranking/display, not solid enough to
 * single-handedly satisfy the qualification gate's "relevant decision-maker
 * found" requirement. 60 (scoreTitleAgainstRole's "every keyword token of
 * the target role present" full-overlap tier) is the floor: an exact match
 * (100) or a title containing the full target phrase (80) also clear it.
 */
const MIN_RELEVANCE_SCORE = 60;

/**
 * Filters (not merely ranks) a provider's raw candidate list down to the
 * ones that are actually relevant to the given buyer-persona target roles:
 * a relevance score clearing MIN_RELEVANCE_SCORE (reusing
 * rankDecisionMakersByRelevance's scoring unchanged) AND not a bare
 * generic-inbox-only candidate. This is the piece that turns "a provider
 * found SOMEONE" into "a provider found a RELEVANT decision-maker" per the
 * qualification spec's requirement #2 — used by withRelevanceFilter below
 * to wrap a raw DecisionMakerProvider.
 */
export function filterRelevantCandidates(
  candidates: readonly DecisionMakerCandidate[],
  targetRoles: readonly string[],
): DecisionMakerCandidate[] {
  return rankDecisionMakersByRelevance(candidates, targetRoles)
    .filter((ranked) => ranked.score >= MIN_RELEVANCE_SCORE && !isGenericOnlyCandidate(ranked.contact))
    .map((ranked) => ranked.contact);
}

/**
 * Discrete, product-facing classification of how much buying-decision
 * authority a contact's title indicates. Built ENTIRELY on top of the
 * existing scoreTitleAgainstRole/rankDecisionMakersByRelevance machinery
 * above (reused, never re-implemented) — this only turns that numeric score
 * plus a couple of extra title-language signals into one labeled category
 * with a stated, string-grounded reason:
 *   - decision_maker: a high-confidence title match against a real ICP
 *     target role, PLUS a corroborating signal that the role carries actual
 *     authority (an exact/near-exact match to the target title itself, or
 *     department-head/executive-level language in the title). A raw
 *     high-similarity score ALONE is never sufficient — see the `score >= 60`
 *     branch below, which still falls through to 'influencer' when no
 *     second signal is present.
 *   - influencer: a real but weaker/adjacent title match — either a
 *     full-keyword match lacking authority-level language, a partial
 *     keyword overlap, or a subordinate/assistant-level variant of a
 *     matched role (coordinator/assistant/deputy/etc., which always caps
 *     the result here regardless of raw score).
 *   - department_contact: no target-role match at all, but the title shares
 *     vocabulary with caller-supplied department/industry context (e.g. an
 *     ICP's own `segment`/`description` text) — "works in the relevant
 *     area" is a materially different, weaker claim than "title maps to a
 *     target role", so this is never collapsed into 'influencer'.
 *   - unrelated_employee: a title was captured, but it shares no vocabulary
 *     with any target role or supplied department context.
 *   - unknown: no title was captured at all. Never defaulted to
 *     'unrelated_employee' — "no information" and "confirmed no relevance"
 *     are different claims.
 */
export type DecisionMakerRoleCategory =
  | "decision_maker"
  | "influencer"
  | "department_contact"
  | "unrelated_employee"
  | "unknown";

export interface RoleClassification {
  category: DecisionMakerRoleCategory;
  /** Always grounded in the real title/role/department strings actually
   * compared — never an invented justification. */
  reason: string;
  /** The underlying scoreTitleAgainstRole-derived relevance score (0-100,
   * same scale/tiers as rankDecisionMakersByRelevance), carried through for
   * transparency/debugging — never the sole basis for `category` at the
   * decision_maker tier (see doc comment above). */
  score: number;
  /** The single target role (from targetRoles) this contact's title matched
   * best, or null when nothing matched. */
  bestMatchedRole: string | null;
}

/** Title-language tokens that, when present in a contact's OWN title,
 * corroborate real buying-decision authority (department-head/executive
 * level language) — used only as a SECOND signal layered on top of an
 * already-matched target role; never sufficient by itself to produce any
 * classification (a title containing only one of these words with no
 * target-role match at all is still 'unrelated_employee' or
 * 'department_contact', never 'decision_maker'). */
const AUTHORITY_TOKENS = new Set([
  "head", "director", "dean", "principal", "chief", "president", "vp",
  "vice", "owner", "founder", "cto", "ceo", "coo", "cmo", "cro", "cio",
  "chairman", "chairperson", "registrar", "provost",
]);

/** Title-language tokens indicating a subordinate/limited-scope variant of
 * a matched role (reports to, assists, or coordinates under whoever
 * actually holds the role) — presence of one of these CAPS a classification
 * at 'influencer' even when the raw title-overlap score is high, per the
 * spec's own example: "a coordinator/assistant/deputy variant of a target
 * role... suggests input-but-not-final-authority". Deliberately excludes
 * "executive" — "Executive Director" is itself a senior/decision-making
 * title in many organizations (nonprofits, colleges), so that single word
 * is not a safe subordinate signal on its own and would misclassify a real
 * decision-maker; AUTHORITY_TOKENS' "director"/"chief"/etc. already handle
 * that case correctly without it. */
const SUBORDINATE_TOKENS = new Set([
  "assistant", "associate", "deputy", "coordinator", "junior", "trainee",
  "intern", "clerk",
]);

function titleTokenSet(title: string): Set<string> {
  return new Set(tokenize(title));
}

function hasToken(titleTokens: ReadonlySet<string>, tokens: ReadonlySet<string>): string | null {
  for (const t of titleTokens) {
    if (tokens.has(t)) return t;
  }
  return null;
}

/**
 * Classifies one contact's captured title against a tenant's ICP target
 * roles. Pure and deterministic — no network call, no fabrication: a
 * `title` of null/empty always returns 'unknown', never a guessed category.
 *
 * `departmentContext` is optional free text (e.g. an ICP's own `segment`/
 * `description` field) used ONLY to detect 'department_contact' — when
 * omitted, a title with no target-role match at all is classified
 * 'unrelated_employee' rather than fabricating a department match from
 * nothing.
 */
export function classifyDecisionMakerRole(
  title: string | null,
  targetRoles: readonly string[],
  departmentContext?: readonly string[],
): RoleClassification {
  const trimmedTitle = title?.trim() ?? "";
  if (!trimmedTitle) {
    return {
      category: "unknown",
      reason: "No title was captured for this contact by any provider — there is no evidence to classify, positive or negative.",
      score: 0,
      bestMatchedRole: null,
    };
  }

  if (targetRoles.length === 0) {
    return {
      category: "unknown",
      reason: `Title "${trimmedTitle}" was captured, but no ICP target decision-maker roles are configured to compare it against.`,
      score: 0,
      bestMatchedRole: null,
    };
  }

  let bestScore = 0;
  let bestRole: string | null = null;
  for (const role of targetRoles) {
    const { score } = scoreTitleAgainstRole(trimmedTitle, role);
    if (score > bestScore) {
      bestScore = score;
      bestRole = role;
    }
  }

  const titleTokens = titleTokenSet(trimmedTitle);
  const authorityToken = hasToken(titleTokens, AUTHORITY_TOKENS);
  const subordinateToken = hasToken(titleTokens, SUBORDINATE_TOKENS);

  // Tier 1: strong title match (exact-match / contains-full-phrase /
  // every-keyword-overlap — scoreTitleAgainstRole's 60-100 band).
  if (bestScore >= 60 && bestRole) {
    if (subordinateToken) {
      return {
        category: "influencer",
        score: bestScore,
        bestMatchedRole: bestRole,
        reason: `Title "${trimmedTitle}" matches target role "${bestRole}", but contains a subordinate-level qualifier ("${subordinateToken}") — real input into this decision, not confirmed final authority over it.`,
      };
    }
    if (bestScore >= 80) {
      return {
        category: "decision_maker",
        score: bestScore,
        bestMatchedRole: bestRole,
        reason: `Title "${trimmedTitle}" is an exact or near-exact match for ICP target role "${bestRole}" — a direct match to a tenant-approved buyer-persona title is strong corroborating evidence of real authority, not just a bare keyword overlap.`,
      };
    }
    if (authorityToken) {
      return {
        category: "decision_maker",
        score: bestScore,
        bestMatchedRole: bestRole,
        reason: `Title "${trimmedTitle}" fully overlaps every keyword of target role "${bestRole}" AND contains department-head/executive-level language ("${authorityToken}") — two independent signals corroborating real decision authority, not just string similarity alone.`,
      };
    }
    return {
      category: "influencer",
      score: bestScore,
      bestMatchedRole: bestRole,
      reason: `Title "${trimmedTitle}" matches every keyword of target role "${bestRole}", but contains no department-head/executive-level language corroborating final decision authority — a real match without a second authority signal, so treated as influence rather than confirmed decision-making power.`,
    };
  }

  // Tier 2: partial keyword overlap with a target role (scoreTitleAgainstRole's
  // 30-59 band) — a real but weaker/adjacent match.
  if (bestScore > 0 && bestRole) {
    return {
      category: "influencer",
      score: bestScore,
      bestMatchedRole: bestRole,
      reason: `Title "${trimmedTitle}" partially overlaps target role "${bestRole}" (shares some, not all, of its keywords) — adjacent to the target role, not a confirmed match.`,
    };
  }

  // Tier 3: no target-role overlap at all. Only caller-supplied department
  // context (never the target-role tokens themselves, which were already
  // ruled out above) can distinguish 'department_contact' from
  // 'unrelated_employee' here.
  const departmentVocabulary = new Set((departmentContext ?? []).flatMap((c) => tokenize(c)));
  if (departmentVocabulary.size > 0) {
    const sharedTokens = Array.from(titleTokens).filter((t) => departmentVocabulary.has(t));
    if (sharedTokens.length > 0) {
      return {
        category: "department_contact",
        score: 0,
        bestMatchedRole: null,
        reason: `Title "${trimmedTitle}" does not match any target decision-maker role, but shares context vocabulary ("${sharedTokens.join('", "')}") with the configured ICP's segment/description — likely works in a relevant department without holding a target role.`,
      };
    }
  }

  return {
    category: "unrelated_employee",
    score: 0,
    bestMatchedRole: null,
    reason: `Title "${trimmedTitle}" shares no keywords with any configured ICP target role${departmentVocabulary.size > 0 ? " and no department-context vocabulary either" : ""} — no evidence this contact has influence over this buying decision.`,
  };
}

/** A DecisionMakerCandidate with its classifyDecisionMakerRole result
 * attached — additive only (every original field is passed through
 * unchanged, nothing is mutated/invented), suitable for persisting straight
 * into decision_maker_cache.contacts. */
export interface ClassifiedDecisionMakerCandidate extends DecisionMakerCandidate {
  roleClassification: RoleClassification;
}

/**
 * Classifies a whole contact list in one pass — the function the
 * discovery/caching pipeline actually calls before persisting
 * decision_maker_cache.contacts. Order/content of the input array is never
 * changed (ranking is rankDecisionMakersByRelevance's job, already applied
 * upstream via withRelevanceFilter); this only adds the classification.
 */
export function classifyDecisionMakerCandidates(
  contacts: readonly DecisionMakerCandidate[],
  targetRoles: readonly string[],
  departmentContext?: readonly string[],
): ClassifiedDecisionMakerCandidate[] {
  return contacts.map((contact) => ({
    ...contact,
    roleClassification: classifyDecisionMakerRole(contact.title, targetRoles, departmentContext),
  }));
}

/** Priority order used by summarizeBestClassification below — mirrors the
 * real-world question "is there at least one contact at this organization
 * who clears bar X", checked from the strongest bar down. */
const CATEGORY_PRIORITY: readonly DecisionMakerRoleCategory[] = [
  "decision_maker",
  "influencer",
  "department_contact",
  "unrelated_employee",
  "unknown",
];

/**
 * Picks the single best classification across a set of already-classified
 * contacts, for cheap SQL-filterable summary columns on decision_maker_cache
 * (see 745_add_role_classification_to_decision_maker_cache.sql). Returns
 * null only when given an empty list — never invents a classification for
 * contacts that don't exist.
 */
export function summarizeBestClassification(
  contacts: readonly ClassifiedDecisionMakerCandidate[],
): { category: DecisionMakerRoleCategory; reason: string } | null {
  if (contacts.length === 0) return null;
  for (const category of CATEGORY_PRIORITY) {
    const match = contacts.find((c) => c.roleClassification.category === category);
    if (match) return { category, reason: match.roleClassification.reason };
  }
  return null;
}

/**
 * Wraps an existing DecisionMakerProvider (Hunter/Clearbit/Apollo/etc. —
 * decisionMakerProvider.ts's own interface, unchanged) so every candidate it
 * returns is first passed through filterRelevantCandidates above. The
 * wrapper's `name` is passed through unchanged (so persisted
 * decision_maker_cache.provider / waterfall `attempts` still show the real
 * provider name, e.g. "hunter", not a synthetic wrapper name), and any error
 * the inner provider throws (including NotConfiguredError) propagates
 * unchanged — this never catches/masks a real failure, it only narrows a
 * SUCCESSFUL result.
 *
 * Why this matters for the waterfall specifically: providerWaterfall.ts's
 * runProviderWaterfall treats an empty array as "no_result" and falls
 * through to the next provider — so filtering irrelevant/generic-only
 * candidates down to [] here (rather than only after the whole waterfall
 * has already committed to whichever provider answered first) correctly
 * lets a later provider in the list get a real chance when an earlier one's
 * raw answer wasn't actually relevant.
 */
export function withRelevanceFilter(
  provider: DecisionMakerProvider,
  targetRoles: readonly string[],
): DecisionMakerProvider {
  return {
    name: provider.name,
    async findDecisionMakers(input: DecisionMakerLookupInput): Promise<DecisionMakerCandidate[]> {
      const candidates = await provider.findDecisionMakers(input);
      return filterRelevantCandidates(candidates, targetRoles);
    },
  };
}
