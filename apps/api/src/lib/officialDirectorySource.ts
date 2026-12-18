// Moved to packages/agent-sdk/src/connectors/officialDirectorySource.ts so
// apps/worker's weeklyDiscoveryCron.ts (where organization verification
// actually runs) can depend on it too, without apps/worker needing a build
// dependency on apps/api. This file is a thin re-export shim for backwards
// compatibility with this app's existing imports/tests — see
// aisheDirectoryConnector.ts/educationDirectoryEvidence.ts for the same
// pattern, and @devlaunch/agent-sdk's index.ts header comment for the
// precedent (the lead-discovery connectors made the same move earlier).
export type {
  DirectoryRecordFields,
  DirectoryLookupStatus,
  DirectoryLookupOutcome,
  DirectoryLookupGeography,
  OfficialDirectorySource,
} from "@devlaunch/agent-sdk";
