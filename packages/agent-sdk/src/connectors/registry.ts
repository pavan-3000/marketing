import type { SourceConnector } from "./types.js";
import { CsvUploadConnector } from "./csvConnector.js";
import { PublicDirectoryConnector } from "./publicDirectoryConnector.js";
import { GoogleSearchConnector } from "./googleSearchConnector.js";
import { ApolloConnector } from "./apolloConnector.js";
import { TavilySearchConnector } from "./tavilySearchConnector.js";
import { ExaSearchConnector } from "./exaSearchConnector.js";
import { SerpApiSearchConnector } from "./serpApiSearchConnector.js";
import { SerperSearchConnector } from "./serperSearchConnector.js";
import { SearxngSearchConnector } from "./searxngSearchConnector.js";

/**
 * Registry of lead-SOURCE connectors (public directories, website crawls,
 * CSV uploads, licensed APIs). This is a separate, parallel concept to
 * `apps/worker/src/agents/registry.ts` (the agent-run registry) — do not
 * conflate the two. A tenant's `discovery_sources` row references a
 * connector by `id` here; the API/worker layer looks it up via
 * `getConnector` before invoking `discover`.
 */
const connectors: Map<string, SourceConnector> = new Map();

function register(connector: SourceConnector): void {
  connectors.set(connector.id, connector);
}

register(new CsvUploadConnector());
register(new PublicDirectoryConnector());
// Milestone 3 Phase 2 port: real, paid/quota-limited licensed_api
// connectors. Both are self-contained (read their own API key from
// process.env, exactly like OverpassDirectoryApiClient needs no key at all)
// and honestly report NotConfiguredError via their `discover()` when unset,
// rather than ever being skipped from registration — the registry always
// has one entry per known connector id so getConnector() reliably resolves
// it. Credential resolution is currently a raw process.env read in both
// classes; wiring these through the tenant credential-encryption system
// (credentialEncryption.ts/integrations.ts) is tracked separately.
register(new GoogleSearchConnector());
register(new ApolloConnector());
// Sprint 1.1 ("Restore Reliable Live Company Discovery"): a THIRD licensed_api
// connector, added because this environment's Overpass mirrors and Google
// Programmable Search key were both confirmed live-unreachable/misconfigured
// (see tavilySearchConnector.ts's own doc comment) while TAVILY_API_KEY was
// confirmed live and working — provider resilience requires at least one
// real path to a live-working provider, not just more honest NotConfigured
// stubs for already-broken ones.
register(new TavilySearchConnector());
// Prospect Discovery provider expansion: reuses the real adapter contracts
// already proven live/working (against injected fake-fetch tests) for
// Competitor Discovery / Buying-Intent Signals
// (apps/api/src/lib/searchProviderManager.ts's ExaSearchAdapter/
// SerpApiSearchAdapter, apps/api/src/lib/webSearchProvider.ts's
// SerperSearchProvider) for Prospect Discovery's own licensed_api waterfall
// — see each connector's own header comment for why these are
// self-contained rather than importing those apps/api classes directly
// (wrong cross-package dependency direction).
register(new ExaSearchConnector());
register(new SerpApiSearchConnector());
register(new SerperSearchConnector());
// SearXNG is registered under its own 'self_hosted_search' connector_type
// (migration 738), not 'licensed_api' — it is self-hosted, free
// infrastructure the operator controls, not a paid/licensed third-party API.
register(new SearxngSearchConnector());

export function getConnector(id: string): SourceConnector | undefined {
  return connectors.get(id);
}

export function listConnectors(): SourceConnector[] {
  return Array.from(connectors.values());
}
