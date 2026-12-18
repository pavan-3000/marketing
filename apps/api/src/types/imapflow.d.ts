/**
 * Minimal ambient declaration for the `imapflow` package.
 *
 * imapflow ships its own real type definitions (node_modules/imapflow/lib/
 * types.d.ts), but its package.json has no "types"/"typings" field, so
 * TypeScript's normal node-module resolution never finds them (confirmed:
 * `npm view @types/imapflow` exists only as an empty, explicitly-deprecated
 * stub package whose own README says "imapflow provides its own type
 * definitions, so you don't need @types/imapflow installed" -- it ships no
 * index.d.ts at all). Rather than depend on that non-functional stub, or
 * reach into imapflow's internal file path (an implementation detail that
 * could move between versions), this is a small, honest, HAND-WRITTEN
 * declaration covering only the real surface apps/api/src/lib/
 * imapMailboxProvider.ts actually calls -- not a full re-typing of
 * imapflow's whole API.
 */
declare module "imapflow" {
  export interface ImapFlowOptions {
    host: string;
    port: number;
    secure: boolean;
    auth: { user: string; pass: string };
    logger?: false | Record<string, unknown>;
  }

  export interface MailboxLockObject {
    release(): void;
  }

  export interface FetchQueryObject {
    uid?: boolean;
    source?: boolean;
    envelope?: boolean;
  }

  export interface FetchMessageObject {
    uid: number;
    source?: Buffer;
  }

  export class ImapFlow {
    constructor(options: ImapFlowOptions);
    connect(): Promise<void>;
    logout(): Promise<void>;
    getMailboxLock(path: string): Promise<MailboxLockObject>;
    fetch(
      range: { uid: string } | string,
      query: FetchQueryObject,
    ): AsyncIterable<FetchMessageObject>;
  }
}
