/**
 * imapMailboxProvider: the real inbound-mailbox read surface for Stage 7
 * Phase 1 ("Outreach foundation") -- bounce/complaint detection and live
 * reply ingestion.
 *
 * ARCHITECTURAL NOTE (why IMAP polling, not a webhook): this environment's
 * outbound email is raw SMTP (apps/api/src/lib/emailProvider.ts's
 * SmtpEmailProvider), not a transactional email API (SendGrid/Postmark/
 * SES). Raw SMTP has NO native bounce/complaint webhook -- a hard bounce
 * comes back as an NDR/DSN report delivered to whatever mailbox the sending
 * address uses, as an ordinary inbound email, not an HTTP callback. The
 * only real way to observe that is to read the sending mailbox itself, so
 * this module polls it over IMAP. A genuine human reply arrives in the
 * exact same mailbox, indistinguishable at the protocol level from a bounce
 * until classified (see bounceClassification.ts) -- this module's job is
 * only to fetch new messages since the last poll; apps/worker/src/jobs/
 * inboxPollingCron.ts (the caller) does the classification and routing.
 *
 * This mirrors the exact NotConfiguredError idiom already used elsewhere
 * in this codebase (emailProvider.ts's NotConfiguredEmailProvider,
 * channelProviders.ts's NotConfiguredWhatsAppCloudApiProvider):
 *
 *   1. `ImapMailboxProvider` -- the stable pluggable interface.
 *   2. `NotConfiguredImapMailboxProvider` -- the honest stand-in used
 *      whenever IMAP_HOST/IMAP_PORT/IMAP_USER/IMAP_PASS are not ALL set.
 *      It always throws NotConfiguredError -- it NEVER returns a fabricated
 *      "no new messages" result that could be mistaken for a real,
 *      successful empty poll.
 *   3. `ImapFlowMailboxProvider` -- the one real implementation, using the
 *      `imapflow` + `mailparser` packages against a real IMAP server.
 *
 * getImapMailboxProvider() is the single factory callers should use; it
 * reads env vars fresh on every call (same convention as
 * emailProvider.ts's getEmailProvider()) so tests can set/unset them per
 * case without a process restart.
 */

import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";

export class NotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotConfiguredError";
  }
}

export interface InboundMailboxMessage {
  /** The mailbox's own UID for this message -- the durable cursor unit (see inbox_poll_cursors). */
  uid: number;
  messageId: string | null;
  from: string | null;
  subject: string | null;
  /** Raw header values this codebase's bounce heuristics need, lower-cased header names. */
  headers: Record<string, string>;
  /** In-Reply-To / References header values, parsed into individual message-ids (angle brackets kept, as sent). */
  inReplyTo: string[];
  references: string[];
  textBody: string | null;
  receivedAt: Date | null;
}

/** Pluggable backend for reading new messages from one configured inbound mailbox. */
export interface ImapMailboxProvider {
  readonly name: string;
  /**
   * Fetches every message with UID greater than `sinceUid` (0 means "from
   * the start of the mailbox" -- in practice only relevant the very first
   * poll ever run against a given mailbox). Returns messages in ascending
   * UID order. Never deletes/marks messages -- this is a read-only poll;
   * the durable "last seen UID" cursor lives in inbox_poll_cursors, owned
   * by the caller (inboxPollingCron.ts), not this provider.
   */
  fetchNewMessages(sinceUid: number): Promise<InboundMailboxMessage[]>;
}

/**
 * Honest stand-in for when no IMAP mailbox is configured in this
 * environment. Always throws -- never returns a fabricated "no new
 * messages" result, which a caller could otherwise mistake for a real,
 * successful empty poll (and e.g. wrongly advance the cursor or report
 * "0 bounces" as if bounce detection were actually running).
 */
export class NotConfiguredImapMailboxProvider implements ImapMailboxProvider {
  readonly name = "not_configured";

  async fetchNewMessages(_sinceUid: number): Promise<never> {
    throw new NotConfiguredError(
      "No IMAP mailbox is configured in this environment (IMAP_HOST/IMAP_PORT/IMAP_USER/IMAP_PASS must all be " +
        "set). Refusing to fabricate an empty poll result. Set those env vars and getImapMailboxProvider() will " +
        "return a real ImapFlowMailboxProvider instead.",
    );
  }
}

export interface ImapFlowMailboxProviderConfig {
  host: string;
  port: number;
  user: string;
  pass: string;
  /** true = implicit TLS (port 993, the IMAP convention); false = plaintext or STARTTLS, per imapflow's own `secure` option. */
  secure: boolean;
}

function headerValueToString(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((v) => headerValueToString(v)).filter(Boolean).join(", ");
  if (typeof value === "object" && "text" in (value as Record<string, unknown>)) {
    return String((value as Record<string, unknown>).text);
  }
  return String(value);
}

/** Splits a raw In-Reply-To/References header value into individual `<id>` tokens. */
function splitMessageIds(raw: string | null): string[] {
  if (!raw) return [];
  const matches = raw.match(/<[^<>]+>/g);
  return matches ?? [];
}

/**
 * Real IMAP implementation, using imapflow (connection/protocol) +
 * mailparser (RFC 822 message parsing). Genuinely connects to the
 * configured IMAP server and reads real mail -- this is the one concrete,
 * non-stub provider in this module, mirroring emailProvider.ts's
 * SmtpEmailProvider on the send side.
 */
export class ImapFlowMailboxProvider implements ImapMailboxProvider {
  readonly name = "imap";
  private readonly config: ImapFlowMailboxProviderConfig;

  constructor(config: ImapFlowMailboxProviderConfig) {
    this.config = config;
  }

  async fetchNewMessages(sinceUid: number): Promise<InboundMailboxMessage[]> {
    const client = new ImapFlow({
      host: this.config.host,
      port: this.config.port,
      secure: this.config.secure,
      auth: { user: this.config.user, pass: this.config.pass },
      logger: false,
    });

    const messages: InboundMailboxMessage[] = [];
    await client.connect();
    try {
      const lock = await client.getMailboxLock("INBOX");
      try {
        // UID range "(sinceUid+1):*" -- imapflow's documented UID search
        // range syntax; sinceUid is the last UID this cursor already
        // processed, so the range starts strictly after it. "*" means "the
        // highest UID currently in the mailbox" per RFC 3501.
        const rangeStart = sinceUid + 1;
        for await (const message of client.fetch(
          { uid: `${rangeStart}:*` },
          { uid: true, source: true, envelope: true },
        )) {
          // imapflow's range fetch can include the boundary message again
          // when the mailbox is genuinely empty of anything newer -- guard
          // explicitly rather than relying on range-syntax edge cases.
          if (message.uid <= sinceUid) continue;
          if (!message.source) continue;

          const parsed = await simpleParser(message.source);
          const headers: Record<string, string> = {};
          for (const [key, value] of parsed.headers) {
            const stringValue = headerValueToString(value);
            if (stringValue !== null) headers[key.toLowerCase()] = stringValue;
          }

          messages.push({
            uid: message.uid,
            messageId: parsed.messageId ?? null,
            from: parsed.from?.text ?? null,
            subject: parsed.subject ?? null,
            headers,
            inReplyTo: splitMessageIds(headerValueToString(parsed.headers.get("in-reply-to"))),
            references: splitMessageIds(headerValueToString(parsed.headers.get("references"))),
            textBody: parsed.text ?? null,
            receivedAt: parsed.date ?? null,
          });
        }
      } finally {
        lock.release();
      }
    } finally {
      await client.logout().catch(() => undefined);
    }

    return messages.sort((a, b) => a.uid - b.uid);
  }
}

/**
 * Reads IMAP_HOST/IMAP_PORT/IMAP_USER/IMAP_PASS/IMAP_SECURE fresh from
 * process.env and returns a real ImapFlowMailboxProvider only when
 * host/port/user/pass are all set; otherwise returns the honest
 * NotConfiguredImapMailboxProvider. This is the single factory
 * inboxPollingCron.ts should call -- never construct either class directly
 * outside of tests. IMAP_SECURE defaults to "true" (implicit TLS on port
 * 993, the standard IMAP-over-TLS convention) since nearly every real
 * mailbox provider requires TLS; set IMAP_SECURE=false only for a
 * plaintext/STARTTLS test mailbox.
 */
export function getImapMailboxProvider(): ImapMailboxProvider {
  const host = process.env.IMAP_HOST;
  const port = process.env.IMAP_PORT;
  const user = process.env.IMAP_USER;
  const pass = process.env.IMAP_PASS;

  if (!host || !port || !user || !pass) {
    return new NotConfiguredImapMailboxProvider();
  }

  const parsedPort = Number(port);
  if (!Number.isFinite(parsedPort) || parsedPort <= 0) {
    return new NotConfiguredImapMailboxProvider();
  }

  const secure = (process.env.IMAP_SECURE ?? "true") !== "false";

  return new ImapFlowMailboxProvider({ host, port: parsedPort, user, pass, secure });
}

/**
 * The mailbox identity used as inbox_poll_cursors.mailbox's primary key --
 * a stable, deterministic identifier for "which mailbox is this cursor
 * for" that does not require a second lookup of IMAP_USER by the caller.
 * Returns null when IMAP is not configured (no cursor is meaningful for an
 * unconfigured mailbox).
 */
export function getConfiguredMailboxIdentity(): string | null {
  const host = process.env.IMAP_HOST;
  const user = process.env.IMAP_USER;
  if (!host || !user) return null;
  return `${user}@${host}`;
}
