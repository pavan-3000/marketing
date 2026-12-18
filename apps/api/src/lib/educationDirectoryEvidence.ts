// Moved to packages/agent-sdk/src/lib/educationDirectoryEvidence.ts — see
// officialDirectorySource.ts's own shim comment in this same directory for
// why. Thin re-export shim for backwards compatibility with this app's
// existing imports/tests.
export {
  recordDirectoryEvidence,
  recordDirectoryEvidenceIfApplicable,
  type QueryableDb,
  type OrganizationIdentity,
} from "@devlaunch/agent-sdk";
