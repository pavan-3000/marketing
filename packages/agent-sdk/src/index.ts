export type {
  AgentDefinition,
  AgentRunRequest,
  AgentRunResult,
  EvidenceItem,
  AgentRunJobData,
  ReportGenerationJobData,
} from "./types.js";
export { AGENT_RUN_QUEUE_NAME, REPORT_GENERATION_QUEUE_NAME } from "./types.js";
export { AgentRegistry } from "./registry.js";

// Lead-discovery source connectors (moved here from apps/worker/src/connectors
// so both apps/worker and apps/api can depend on the same connector
// framework/registry without apps/api depending on the apps/worker process
// itself, which has top-level side effects (Redis connection) on import.
// apps/worker/src/connectors/*.ts are now thin re-export shims over this
// package for backwards compatibility with its existing tests/imports.
export type {
  ConnectorConfig,
  ConnectorDiscoveryResult,
  DiscoveredContact,
  DiscoveredOrganization,
  SourceConnector,
} from "./connectors/types.js";
export { SlidingWindowRateLimiter } from "./connectors/rateLimiter.js";
export {
  CsvUploadConnector,
  CsvFormatError,
  CSV_REQUIRED_HEADER,
  parseCsvRecords,
  type CsvConnectorInput,
} from "./connectors/csvConnector.js";
export {
  PublicDirectoryConnector,
  OverpassDirectoryApiClient,
  NotConfiguredDirectoryApiClient,
  NotConfiguredError,
  UnsupportedIndustryError,
  INDUSTRY_TO_OSM_TAG,
  type DirectoryApiClient,
  type RawDirectoryListing,
  type PublicDirectorySearchInput,
} from "./connectors/publicDirectoryConnector.js";
// Milestone 3 Phase 2 port: Google Programmable Search + Apollo.io
// connectors. Each module defines its own NotConfiguredError/
// RateLimitedError (same per-module convention as
// publicDirectoryConnector.ts/decisionMakerProvider.ts — these are
// intentionally distinct classes, not shared, so they're re-exported here
// under distinct aliases to avoid colliding with publicDirectoryConnector's
// NotConfiguredError above.
export {
  GoogleSearchConnector,
  NotConfiguredError as GoogleSearchNotConfiguredError,
  RateLimitedError as GoogleSearchRateLimitedError,
  MalformedResponseError as GoogleSearchMalformedResponseError,
  type GoogleSearchConnectorInput,
} from "./connectors/googleSearchConnector.js";
export {
  ApolloConnector,
  NotConfiguredError as ApolloNotConfiguredError,
  RateLimitedError as ApolloRateLimitedError,
  MalformedResponseError as ApolloMalformedResponseError,
  type ApolloConnectorInput,
} from "./connectors/apolloConnector.js";
export {
  TavilySearchConnector,
  NotConfiguredError as TavilyNotConfiguredError,
  RateLimitedError as TavilyRateLimitedError,
  MalformedResponseError as TavilyMalformedResponseError,
  type TavilySearchConnectorInput,
} from "./connectors/tavilySearchConnector.js";
export {
  ExaSearchConnector,
  NotConfiguredError as ExaNotConfiguredError,
  RateLimitedError as ExaRateLimitedError,
  MalformedResponseError as ExaMalformedResponseError,
  type ExaSearchConnectorInput,
} from "./connectors/exaSearchConnector.js";
export {
  SerpApiSearchConnector,
  NotConfiguredError as SerpApiNotConfiguredError,
  RateLimitedError as SerpApiRateLimitedError,
  MalformedResponseError as SerpApiMalformedResponseError,
  type SerpApiSearchConnectorInput,
} from "./connectors/serpApiSearchConnector.js";
export {
  SerperSearchConnector,
  NotConfiguredError as SerperNotConfiguredError,
  RateLimitedError as SerperRateLimitedError,
  MalformedResponseError as SerperMalformedResponseError,
  type SerperSearchConnectorInput,
} from "./connectors/serperSearchConnector.js";
export {
  SearxngSearchConnector,
  NotConfiguredError as SearxngNotConfiguredError,
  RateLimitedError as SearxngRateLimitedError,
  MalformedResponseError as SearxngMalformedResponseError,
  type SearxngSearchConnectorInput,
} from "./connectors/searxngSearchConnector.js";
export { getConnector, listConnectors } from "./connectors/registry.js";
// Official-directory evidence (Stage 5 Phase 6: education directory
// discovery) — moved here from apps/api/src/lib so apps/worker's
// weeklyDiscoveryCron.ts (where organization verification actually runs)
// can call it directly, same reasoning as the connectors above.
export type {
  DirectoryRecordFields,
  DirectoryLookupStatus,
  DirectoryLookupOutcome,
  DirectoryLookupGeography,
  OfficialDirectorySource,
} from "./connectors/officialDirectorySource.js";
export {
  AisheDirectoryConnector,
  AISHE_DIRECTORY_SOURCE_URL,
  AISHE_DATASET_PAGE_URL,
  type AisheDirectoryConnectorOptions,
} from "./connectors/aisheDirectoryConnector.js";
export {
  recordDirectoryEvidence,
  recordDirectoryEvidenceIfApplicable,
  type QueryableDb,
  type OrganizationIdentity,
} from "./lib/educationDirectoryEvidence.js";
export {
  searchCacheKey,
  getCachedSearchResult,
  setCachedSearchResult,
  clearSearchResultCache,
} from "./lib/searchResultCache.js";
export { isKnownListingHost } from "./lib/sourceClassification.js";
