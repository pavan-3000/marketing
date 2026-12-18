/**
 * Decision-maker search: given a discovered_organizations row, find likely
 * decision-maker contacts (name/title/email/phone) at that organization.
 *
 * There is no authorized paid data-provider API key available in this
 * environment (Apollo, ZoomInfo, Clearbit, etc. all require one). This
 * mirrors the exact NotConfiguredError / NotConfiguredRankingProvider
 * pattern in keywordRankingStub.ts (itself modeled on
 * NotConfiguredDirectoryApiClient in
 * packages/agent-sdk/src/connectors/publicDirectoryConnector.ts):
 *
 *   1. `DecisionMakerProvider` — the stable pluggable interface a real
 *      provider client implements later, without any caller needing to
 *      change (see providerWaterfall.ts for how multiple providers,
 *      including a future real one, are tried in priority order).
 *   2. `NotConfiguredDecisionMakerProvider` — the one concrete
 *      implementation available today. It throws rather than ever
 *      returning a fabricated name/title/email — there is nothing honest
 *      it can return.
 *
 * Swapping in a real provider later is a drop-in: implement
 * `DecisionMakerProvider` against Apollo/ZoomInfo/etc, and either replace or
 * prepend it in the waterfall built by `findDecisionMakers` below.
 */

import type { PoolClient } from "pg";
import { runProviderWaterfall } from "./providerWaterfall.js";
import { ApolloDecisionMakerProvider, type ApolloDecisionMakerFilters } from "./apolloDecisionMakerProvider.js";
import { resolveApolloApiKey } from "./providerCredentials.js";
import { withRelevanceFilter, DEFAULT_ICP_DECISION_MAKER_TITLES } from "./decisionMakerIdentification.js";

export class NotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotConfiguredError";
  }
}

/** A single candidate decision-maker. Never fabricated — every field here
 * must trace back to something a real provider actually returned. */
export interface DecisionMakerCandidate {
  name: string;
  title: string | null;
  email: string | null;
  phone: string | null;
  /** Where this candidate came from (a profile URL, a directory listing,
   * etc.), when the provider exposes one. */
  sourceUrl: string | null;
  /** How this candidate's data was obtained. A direct, provider-confirmed
   * record is 'verified'; a provider's best-guess match (e.g. "likely the
   * person holding this title, inferred from a title/seniority heuristic")
   * is 'inferred'. Never 'verified' unless the provider itself stands
   * behind the record. */
  sourceConfidence: "verified" | "inferred" | "unconfirmed";
}

export interface DecisionMakerLookupInput {
  organizationName: string;
  domain: string | null;
}

/** Pluggable backend for decision-maker search. Implement this against a
 * real provider (Apollo, ZoomInfo, Clearbit, etc.) to back decision-maker
 * lookup with that provider — the rest of the app only ever depends on this
 * interface. */
export interface DecisionMakerProvider {
  /** Stable, human-readable provider name, recorded in the waterfall's
   * `answeredBy` / in decision_maker_cache.provider. */
  readonly name: string;
  findDecisionMakers(input: DecisionMakerLookupInput): Promise<DecisionMakerCandidate[]>;
}

/**
 * Honest stand-in for a licensed decision-maker data provider we don't have
 * credentials for in this environment. Always throws — never returns a
 * fabricated name/title/email, and never silently returns an empty array
 * pretending that's a confirmed "no decision-makers found" result (an empty
 * array from a provider implies it genuinely looked and found nothing;
 * "not configured" is a different, honest outcome and is surfaced as such).
 */
export class NotConfiguredDecisionMakerProvider implements DecisionMakerProvider {
  constructor(private readonly providerName = "decision-maker data provider (e.g. Apollo/ZoomInfo/Clearbit)") {}

  readonly name = "not_configured";

  async findDecisionMakers(_input: DecisionMakerLookupInput): Promise<never> {
    throw new NotConfiguredError(
      `${this.providerName} is not configured (no API key available in this environment). ` +
        `Implement DecisionMakerProvider against a real provider and add it to the waterfall ` +
        `once credentials are available. Refusing to fabricate a decision-maker contact.`,
    );
  }
}

/**
 * The decision-maker provider waterfall used in production. When a tenant's
 * Apollo credential resolves (via `providerCredentials.ts#resolveApolloApiKey`
 * — tenant's own stored credential first, `env.apolloApiKey` fallback second,
 * same convention as every other real provider in this codebase), a real
 * `ApolloDecisionMakerProvider` is prepended ahead of the honest stub; when it
 * doesn't resolve (or no tenant context is supplied at all, e.g. a caller with
 * no request scope), the stub alone is returned exactly as before. Callers
 * with tenant context (discoveryRun.ts) pass it; `findDecisionMakers`'s own
 * no-args default below deliberately does not, since it has no tenant scope
 * to resolve a credential against.
 *
 * `filters` (spec Phase 6: "let the user choose relevant titles based on
 * the product being sold") is optional and passed straight through to
 * ApolloDecisionMakerProvider's constructor — when omitted, that provider
 * falls back to its own small-business-generic DEFAULT_DECISION_MAKER_TITLES,
 * exactly as before this parameter existed. Callers resolve named title
 * groups (Executive/Sales/Marketing/Technology) via
 * apolloDecisionMakerProvider.ts's `resolveDecisionMakerJobTitles` before
 * building this object — this function itself stays provider-agnostic.
 */
export async function buildDecisionMakerWaterfall(
  tenantDb?: Pick<PoolClient, "query">,
  tenantId?: string,
  projectId?: string,
  filters?: ApolloDecisionMakerFilters,
): Promise<DecisionMakerProvider[]> {
  const providers: DecisionMakerProvider[] = [];
  if (tenantDb && tenantId && projectId) {
    const apiKey = await resolveApolloApiKey(tenantDb, tenantId, projectId);
    if (apiKey) {
      providers.push(new ApolloDecisionMakerProvider(apiKey, undefined, undefined, undefined, filters ?? {}));
    }
  }
  providers.push(new NotConfiguredDecisionMakerProvider());
  return providers;
}

/**
 * Tenant-aware waterfall (Milestone 6 / P5): composes the real providers
 * this codebase has built so far — Hunter (hunterProvider.ts), Clearbit
 * (clearbitProvider.ts), Apollo (apolloProvider.ts, Phase 2 provider
 * validation), then People Data Labs (peopleDataLabsProvider.ts, added as a
 * fourth, additive company/person data option) — ahead of the honest
 * NotConfiguredDecisionMakerProvider stub, each resolved per-tenant via
 * integrationCredentials.ts. Each entry independently falls back to its own
 * NotConfigured* stub when that specific provider has no credential for
 * this tenant/project, so a waterfall run always has at least one real
 * attempt recorded even when every provider is unconfigured (all "not
 * configured" errors, same `findDecisionMakers()` classification as
 * before).
 *
 * People Data Labs is placed LAST among the real providers (before the
 * NotConfigured stub), not interleaved with Hunter/Clearbit/Apollo: its
 * `findDecisionMakers` adapter honestly never attempts a network call for
 * this waterfall's input shape (see peopleDataLabsProvider.ts's
 * `PeopleDataLabsProvider` doc comment — PDL's Person Enrichment API
 * requires a person-identifying field `DecisionMakerLookupInput` never
 * supplies), so it only ever produces a `no_result` attempt here today.
 * Keeping it last means Hunter/Clearbit/Apollo — which can all genuinely
 * answer from domain/organization name alone — are always tried first.
 *
 * This is additive — `buildDecisionMakerWaterfall()` above is unchanged and
 * still used wherever a synchronous, env-only waterfall is wanted (e.g.
 * tests). Callers that have a tenantDb/tenantId/projectId in hand (the
 * discovery/enrichment pipeline) should prefer this function instead.
 *
 * Sprint 1.3 ("Complete Decision-Maker Discovery and Qualification
 * Waterfall"): this function existed but was never actually called from the
 * real discovery-to-qualification persistence path (discoveryRun.ts's
 * lookupAndCacheDecisionMakers used the Apollo-only buildDecisionMakerWaterfall
 * above exclusively) — a live test found 7 genuinely-discovered, verified
 * organizations all failing qualification on decision_maker_found=false
 * because of exactly that gap, compounded by APOLLO_API_KEY resolving to an
 * empty string (see config/env.ts's optionalSecret / providerCredentials.ts's
 * nonEmpty fix) while a REAL Hunter credential sat unused. Two changes here
 * close that gap:
 *   1. `buildApolloProvider` (apolloProvider.ts's People ENRICHMENT adapter,
 *      which needs a name/email/linkedin to match anything and is
 *      effectively a no-op for a bare company+domain lookup) is replaced
 *      with `ApolloDecisionMakerProvider` (apolloDecisionMakerProvider.ts's
 *      People SEARCH adapter) — the same Apollo credential, but the
 *      endpoint actually suited to "find a decision-maker at this company",
 *      with full jobTitles/seniority/department filter support.
 *   2. Each real provider is wrapped in `withRelevanceFilter`
 *      (decisionMakerIdentification.ts) against `targetRoles` — reusing the
 *      EXISTING `rankDecisionMakersByRelevance` ranking logic (previously
 *      only consumed by companyIntelligence.ts/prospectResearchSummary.ts,
 *      never by this waterfall) so a provider's raw hit list is narrowed to
 *      people who actually match an approved ICP's buyer personas (or this
 *      module's own sensible default list) before anything is ever
 *      classified "found" — a provider that returns contacts with no
 *      relevant title, or nothing but a generic info@/contact@ inbox, now
 *      correctly falls through to the next provider (or to a genuine
 *      "no_result") instead of satisfying the decision-maker requirement.
 * PDL is NOT wrapped — see its own doc comment above, it never produces a
 * real result for this input shape regardless of filtering.
 */
export async function buildDecisionMakerWaterfallForTenant(
  tenantDb: Parameters<typeof import("./hunterProvider.js").buildHunterProvider>[0],
  tenantId: string,
  projectId: string,
  targetRoles?: readonly string[],
): Promise<DecisionMakerProvider[]> {
  const { buildHunterProvider } = await import("./hunterProvider.js");
  const { buildClearbitProvider } = await import("./clearbitProvider.js");
  const { buildPeopleDataLabsProvider } = await import("./peopleDataLabsProvider.js");

  const roles = targetRoles && targetRoles.length > 0 ? targetRoles : DEFAULT_ICP_DECISION_MAKER_TITLES;

  const [hunter, clearbit, peopleDataLabs, apolloApiKey] = await Promise.all([
    buildHunterProvider(tenantDb, tenantId, projectId),
    buildClearbitProvider(tenantDb, tenantId, projectId),
    buildPeopleDataLabsProvider(tenantDb, tenantId, projectId),
    resolveApolloApiKey(tenantDb as PoolClient, tenantId, projectId),
  ]);

  const providers: DecisionMakerProvider[] = [
    withRelevanceFilter(hunter, roles),
    withRelevanceFilter(clearbit, roles),
  ];
  if (apolloApiKey) {
    providers.push(
      withRelevanceFilter(
        new ApolloDecisionMakerProvider(apolloApiKey, undefined, undefined, undefined, { jobTitles: [...roles] }),
        roles,
      ),
    );
  }
  providers.push(peopleDataLabs, new NotConfiguredDecisionMakerProvider());
  return providers;
}

/** Named failure categories a caller (decision_maker_cache persistence, the
 * Progress Center, an eventual ops dashboard) can bucket by, instead of
 * string-matching `error`. Derived from the thrown error's own class name
 * (`errorKind`, see providerWaterfall.ts) — "unknown" covers a provider that
 * only ever throws a plain Error, or a genuinely new/unclassified failure
 * shape, rather than forcing every provider to adopt these exact classes. */
export type DecisionMakerAttemptErrorCategory =
  | "missing_credentials"
  | "unauthorized"
  | "rate_limited"
  | "timeout"
  | "invalid_response"
  | "provider_unavailable"
  | "unknown";

/** Matched by substring, not exact equality — each provider in this
 * waterfall (Hunter, Clearbit, PeopleDataLabs, Apollo) names its error
 * classes with its own prefix (e.g. "ClearbitTimeoutError",
 * "HunterNotConfiguredError", plain "TimeoutError" for Apollo), so this maps
 * every provider's convention onto the same small set of named categories
 * without requiring any provider's class names to be renamed. Falls back to
 * matching `message` text (e.g. "X is not configured") for a provider stub
 * that only ever throws a plain `Error` with no distinct class at all — the
 * pre-existing `NotConfiguredDecisionMakerProvider`/test-stub convention
 * this codebase already used before errorKind existed. */
function categorizeAttemptErrorKind(errorKind: string | undefined, message: string | undefined): DecisionMakerAttemptErrorCategory {
  if (errorKind) {
    if (errorKind.includes("NotConfigured")) return "missing_credentials";
    if (errorKind.includes("Authentication") || errorKind.includes("Unauthorized")) return "unauthorized";
    if (errorKind.includes("RateLimit")) return "rate_limited";
    if (errorKind.includes("Timeout")) return "timeout";
    if (errorKind.includes("MalformedResponse") || errorKind.includes("ApiError")) return "invalid_response";
    if (errorKind.includes("ProviderUnavailable") || errorKind.includes("Network")) return "provider_unavailable";
  }
  if (message?.toLowerCase().includes("not configured")) return "missing_credentials";
  return "unknown";
}

export interface DecisionMakerAttempt {
  provider: string;
  status: "success" | "no_result" | "error";
  error?: string;
  errorKind?: string;
  /** Present only when status === "error" — see categorizeAttemptErrorKind. */
  errorCategory?: DecisionMakerAttemptErrorCategory;
}

export interface DecisionMakerLookupOutcome {
  status: "found" | "not_configured" | "no_result";
  provider: string | null;
  contacts: DecisionMakerCandidate[];
  attempts: DecisionMakerAttempt[];
}

/**
 * Runs the decision-maker provider waterfall (see buildDecisionMakerWaterfall)
 * against one organization and classifies the outcome for persistence into
 * decision_maker_cache:
 *   - "found": a provider actually returned one or more candidates.
 *   - "not_configured": every provider that was tried failed with
 *     NotConfiguredError (i.e. nothing real was ever consulted) — distinct
 *     from a provider genuinely looking and finding nobody.
 *   - "no_result": at least one provider ran without a NotConfiguredError
 *     and still came back empty (a genuine "looked, found nothing").
 */
export async function findDecisionMakers(
  input: DecisionMakerLookupInput,
  providers?: DecisionMakerProvider[],
): Promise<DecisionMakerLookupOutcome> {
  const resolvedProviders = providers ?? (await buildDecisionMakerWaterfall());
  const outcome = await runProviderWaterfall(
    resolvedProviders.map((p) => ({
      name: p.name,
      run: (i: DecisionMakerLookupInput) => p.findDecisionMakers(i),
    })),
    input,
  );

  const attempts: DecisionMakerAttempt[] = outcome.attempts.map((a) => ({
    provider: a.provider,
    status: a.status,
    error: a.error,
    errorKind: a.errorKind,
    errorCategory: a.status === "error" ? categorizeAttemptErrorKind(a.errorKind, a.error) : undefined,
  }));

  if (outcome.result && outcome.answeredBy) {
    return { status: "found", provider: outcome.answeredBy, contacts: outcome.result, attempts };
  }

  const allNotConfigured =
    attempts.length > 0 && attempts.every((a) => a.status === "error" && a.errorCategory === "missing_credentials");

  return {
    status: allNotConfigured ? "not_configured" : "no_result",
    provider: null,
    contacts: [],
    attempts,
  };
}
