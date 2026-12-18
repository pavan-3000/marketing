// Moved to packages/agent-sdk/src/connectors/aisheDirectoryConnector.ts —
// see officialDirectorySource.ts's own shim comment in this same directory
// for why. Thin re-export shim for backwards compatibility with this app's
// existing imports/tests.
export {
  AisheDirectoryConnector,
  AISHE_DIRECTORY_SOURCE_URL,
  AISHE_DATASET_PAGE_URL,
  type AisheDirectoryConnectorOptions,
} from "@devlaunch/agent-sdk";
