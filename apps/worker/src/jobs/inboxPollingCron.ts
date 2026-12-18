import type { Pool, PoolClient } from "pg";
import { withTenantContext } from "../db.js";
import { logger } from "../logger.js";

/**
 * inboxPollingCron: Stage 7 Phase 1 ("Outreach foundation") -- the real
 * recurring IMAP poller that closes two confirmed gaps (docs/
 * NINE_STAGE_FULL_ASSESSMENT.md's Stage 7 section): "no SMTP bounce/
 * complaint webhook exists anywhere" and "reply ingestion has no live
 * inbox".
 *
 * WHY IMAP POLLING, NOT A WEBHOOK: this environment's outbound email is
 * raw SMTP (apps/api/src/lib/emailProvider.ts's SmtpEmailProvider), not a
 * transactional email API (SendGrid/Postmark/SES). Raw SMTP has no native
 * bounce/complaint webhook -- a hard bounce comes back as an NDR/DSN report
 * delivered to the sending mailbox as an ordinary inbound email, not an
 * HTTP callback. A genuine human reply arrives in that exact same mailbox.
 * Polling that one mailbox over IMAP, then classifying each new message
 * (apps/api/src/lib/bounceClassification.ts), is the only real way to
 * observe either signal with this provider.
 *
 * CROSS-APP IMPORT NOTE: this follows the EXACT same pattern
 * sequenceSchedulerCron.ts already established in this codebase (see that
 * file's own header comment for the full rationale) -- the real
 * imapMailboxProvider.ts / bounceClassification.ts / communicationEvents.ts
 * / replyIngestion.ts implementations all live in apps/api (a different
 * app/package than this one), and this module dynamically imports them
 * straight from apps/api's compiled output (apps/api/dist/lib/*.js) at
 * runtime, through the loadXxx() helpers below. This REQUIRES apps/api to
 * have been built before apps/worker starts -- true for every deploy/build
 * path already (the root "build" script builds @devlaunch/api first).
 *
 * CORRELATION: a message arrives in the shared inbox with no tenant
 * context at all (one mailbox serves every tenant's outbound send). Its
 * In-Reply-To/References headers are matched, candidate by candidate,
 * against communication_events.provider_message_id via the real
 * SECURITY DEFINER function find_communication_event_by_provider_message_id_cross_tenant()
 * (migration 756_add_bounce_events_and_inbox_poll_state.sql -- same
 * RLS-crossing pattern migration 748's five functions already established,
 * see that migration's own header comment). A match gives the exact
 * tenant_id/project_id/lead_id/sequence_enrollment_id this message belongs
 * to, BEFORE any tenant-scoped read/write is attempted -- every subsequent
 * action opens a real withTenantContext(tenantId, ...), same as every
 * other worker cron in this codebase.
 *
 * CURSOR: inbox_poll_cursors (migration 756) tracks the last IMAP UID
 * processed for the one configured mailbox, so a worker restart neither
 * reprocesses already-handled messages nor skips ones that arrived between
 * polls. The cursor advances past every message fetched this tick
 * (including ones this tick failed to act on, logged as an error) so one
 * malformed/unhandleable message can never permanently wedge the whole
 * mailbox -- same "never fail the whole batch" principle
 * advanceDueEnrollments.ts follows internally.
 *
 * A bounce correlated to a real sent message gets a real 'bounced'
 * communication_events row AND a real suppression_list row (reason
 * 'bounced', channel 'all') -- reusing suppression.ts's existing
 * enforcement surface, not a second mechanism. A bounce-shaped message
 * that does NOT correlate to any sent message this environment recognizes
 * cannot be attributed to a tenant at all (communication_events is
 * tenant-scoped and FORCE ROW LEVEL SECURITY) -- it is logged, counted,
 * and left alone, never guessed into a tenant.
 *
 * A genuine reply (classifyMailboxMessage only ever returns "reply" when a
 * sent-message correlation was found -- see bounceClassification.ts) is
 * routed through lib/replyIngestion.ts's ingestClassifiedReply(), the
 * EXACT same function routes/replies.ts's POST handler calls -- not a
 * second, parallel implementation.
 *
 * An unclassifiable message (no bounce signal, no sent-message
 * correlation) is logged and left alone, per this task's own explicit
 * requirement -- "never silently dropped without a trace, never guessed
 * into a wrong category."
 */

export interface InboxPollTickResult {
  configured: boolean;
  messagesFetched: number;
  bouncesRecorded: number;
  bouncesUnattributable: number;
  repliesIngested: number;
  unclassifiable: number;
  errors: number;
}

interface ImapMailboxProviderModule {
  getImapMailboxProvider: () => {
    name: string;
    fetchNewMessages: (sinceUid: number) => Promise<
      Array<{
        uid: number;
        messageId: string | null;
        from: string | null;
        subject: string | null;
        headers: Record<string, string>;
        inReplyTo: string[];
        references: string[];
        textBody: string | null;
        receivedAt: Date | null;
      }>
    >;
  };
  getConfiguredMailboxIdentity: () => string | null;
  NotConfiguredError: new (message: string) => Error;
}

interface BounceClassificationModule {
  classifyMailboxMessage: (input: {
    from: string | null;
    subject: string | null;
    headers: Record<string, string>;
    textBody?: string | null;
    correlatesToSentMessage: boolean;
  }) => {
    classification: "bounce" | "reply" | "unclassifiable";
    confidence: "high" | "medium" | "low";
    bounceSeverity?: "hard" | "soft";
    reasons: string[];
  };
}

interface CommunicationEventsModule {
  recordCommunicationEvent: (
    tenantDb: Pick<PoolClient, "query">,
    input: {
      tenantId: string;
      projectId: string;
      leadId: string;
      sequenceEnrollmentId?: string | null;
      channel: "email" | "whatsapp";
      eventType: string;
      provider: string;
      providerMessageId?: string | null;
      detail?: Record<string, unknown>;
    },
  ) => Promise<void>;
}

interface ReplyIngestionModule {
  ingestClassifiedReply: (
    db: Pick<PoolClient, "query">,
    lead: { id: string; name: string | null; email: string | null },
    input: {
      tenantId: string;
      projectId: string;
      leadId: string;
      channel: "email";
      content: string;
      userId?: string | null;
    },
  ) => Promise<unknown>;
}

const IMAP_PROVIDER_MODULE_PATH = "../../../api/dist/lib/imapMailboxProvider.js";
const BOUNCE_CLASSIFICATION_MODULE_PATH = "../../../api/dist/lib/bounceClassification.js";
const COMMUNICATION_EVENTS_MODULE_PATH = "../../../api/dist/lib/communicationEvents.js";
const REPLY_INGESTION_MODULE_PATH = "../../../api/dist/lib/replyIngestion.js";

async function loadImapModule(): Promise<ImapMailboxProviderModule> {
  return (await import(IMAP_PROVIDER_MODULE_PATH)) as ImapMailboxProviderModule;
}
async function loadBounceClassificationModule(): Promise<BounceClassificationModule> {
  return (await import(BOUNCE_CLASSIFICATION_MODULE_PATH)) as BounceClassificationModule;
}
async function loadCommunicationEventsModule(): Promise<CommunicationEventsModule> {
  return (await import(COMMUNICATION_EVENTS_MODULE_PATH)) as CommunicationEventsModule;
}
async function loadReplyIngestionModule(): Promise<ReplyIngestionModule> {
  return (await import(REPLY_INGESTION_MODULE_PATH)) as ReplyIngestionModule;
}

interface CorrelatedSend {
  tenantId: string;
  projectId: string;
  leadId: string;
  sequenceEnrollmentId: string | null;
}

async function findSentMessageCorrelation(
  dbPool: Pick<Pool, "query">,
  candidateMessageIds: string[],
): Promise<CorrelatedSend | null> {
  for (const candidate of candidateMessageIds) {
    const result = await dbPool.query<{
      tenant_id: string;
      project_id: string;
      lead_id: string;
      sequence_enrollment_id: string | null;
    }>(`SELECT * FROM find_communication_event_by_provider_message_id_cross_tenant($1, $2)`, ["smtp", candidate]);
    if ((result.rowCount ?? 0) > 0) {
      const row = result.rows[0];
      return {
        tenantId: row.tenant_id,
        projectId: row.project_id,
        leadId: row.lead_id,
        sequenceEnrollmentId: row.sequence_enrollment_id,
      };
    }
  }
  return null;
}

async function getCursor(dbPool: Pick<Pool, "query">, mailbox: string): Promise<number> {
  const result = await dbPool.query<{ last_seen_uid: number }>(
    `SELECT last_seen_uid FROM inbox_poll_cursors WHERE mailbox = $1`,
    [mailbox],
  );
  return result.rows[0]?.last_seen_uid ?? 0;
}

async function saveCursor(dbPool: Pick<Pool, "query">, mailbox: string, lastSeenUid: number): Promise<void> {
  await dbPool.query(
    `INSERT INTO inbox_poll_cursors (mailbox, last_seen_uid, last_polled_at, updated_at)
     VALUES ($1, $2, now(), now())
     ON CONFLICT (mailbox) DO UPDATE SET last_seen_uid = $2, last_polled_at = now(), updated_at = now()`,
    [mailbox, lastSeenUid],
  );
}

/**
 * Runs one poll tick against the one configured mailbox. Returns
 * { configured: false } (never throws) when IMAP is not configured in
 * this environment -- the honest "nothing to do, not an error" result,
 * same convention as emailProvider.ts's NotConfiguredError being caught
 * (not propagated) in advanceSequences.ts.
 */
export async function runInboxPollingTick(dbPool: Pick<Pool, "query">): Promise<InboxPollTickResult> {
  const result: InboxPollTickResult = {
    configured: false,
    messagesFetched: 0,
    bouncesRecorded: 0,
    bouncesUnattributable: 0,
    repliesIngested: 0,
    unclassifiable: 0,
    errors: 0,
  };

  const imapModule = await loadImapModule();
  const mailbox = imapModule.getConfiguredMailboxIdentity();
  if (!mailbox) {
    return result; // honest no-op: IMAP not configured in this environment
  }
  result.configured = true;

  const provider = imapModule.getImapMailboxProvider();
  const sinceUid = await getCursor(dbPool, mailbox);

  let messages: Awaited<ReturnType<typeof provider.fetchNewMessages>>;
  try {
    messages = await provider.fetchNewMessages(sinceUid);
  } catch (err) {
    if (err instanceof imapModule.NotConfiguredError) {
      result.configured = false;
      return result;
    }
    logger.error({ err, mailbox }, "inbox polling: fetchNewMessages failed");
    result.errors += 1;
    return result;
  }

  result.messagesFetched = messages.length;
  if (messages.length === 0) return result;

  const { classifyMailboxMessage } = await loadBounceClassificationModule();
  const { recordCommunicationEvent } = await loadCommunicationEventsModule();
  const { ingestClassifiedReply } = await loadReplyIngestionModule();

  let maxUid = sinceUid;
  for (const message of messages) {
    maxUid = Math.max(maxUid, message.uid);
    try {
      const candidateIds = [...message.inReplyTo, ...message.references];
      const correlation = candidateIds.length > 0 ? await findSentMessageCorrelation(dbPool, candidateIds) : null;

      const classified = classifyMailboxMessage({
        from: message.from,
        subject: message.subject,
        headers: message.headers,
        textBody: message.textBody,
        correlatesToSentMessage: correlation !== null,
      });

      if (classified.classification === "bounce") {
        if (!correlation) {
          result.bouncesUnattributable += 1;
          logger.warn(
            { uid: message.uid, from: message.from, subject: message.subject, reasons: classified.reasons },
            "inbox polling: bounce-shaped message does not correlate to any sent message in this environment -- cannot attribute to a tenant, left unrecorded",
          );
          continue;
        }
        const severity = classified.bounceSeverity ?? "hard";
        await withTenantContext(correlation.tenantId, async (client) => {
          await recordCommunicationEvent(client, {
            tenantId: correlation.tenantId,
            projectId: correlation.projectId,
            leadId: correlation.leadId,
            sequenceEnrollmentId: correlation.sequenceEnrollmentId,
            channel: "email",
            eventType: "bounced",
            provider: "smtp",
            providerMessageId: candidateIds.find((id) => id) ?? null,
            detail: { confidence: classified.confidence, severity, reasons: classified.reasons, subject: message.subject },
          });

          // Only a HARD bounce permanently suppresses the address -- it
          // means the mailbox/domain itself is invalid or refusing mail
          // outright, so no future send could ever succeed. A SOFT bounce
          // (mailbox full, greylisted, temporarily deferred) is recorded for
          // visibility but intentionally does NOT suppress: the address may
          // still be reachable later, and the existing per-enrollment
          // consecutive-failure backoff in advanceSequences.ts already
          // protects against hammering a currently-unreachable mailbox.
          if (severity !== "hard") return;

          const leadRow = await client.query<{ email: string | null }>(
            `SELECT email FROM leads WHERE id = $1 AND tenant_id = $2`,
            [correlation.leadId, correlation.tenantId],
          );
          const email = leadRow.rows[0]?.email ?? null;
          if (email) {
            await client.query(
              `INSERT INTO suppression_list (tenant_id, email, reason, channel, source_note)
               VALUES ($1, $2, 'bounced', 'all', $3)
               ON CONFLICT DO NOTHING`,
              [correlation.tenantId, email, `Hard bounce detected via IMAP inbox poll (uid ${message.uid}, confidence ${classified.confidence})`],
            );
          }
        });
        result.bouncesRecorded += 1;
        continue;
      }

      if (classified.classification === "reply") {
        // classifyMailboxMessage only returns "reply" when a correlation
        // was found (see that module's own doc comment) -- correlation is
        // therefore always non-null here, but this is checked explicitly
        // rather than asserted, since a caller change elsewhere must never
        // silently make this unsafe.
        if (!correlation) {
          result.unclassifiable += 1;
          logger.error({ uid: message.uid }, "inbox polling: classified as reply with no correlation -- treating as unclassifiable");
          continue;
        }
        await withTenantContext(correlation.tenantId, async (client) => {
          const leadRow = await client.query<{ id: string; name: string | null; email: string | null }>(
            `SELECT id, name, email FROM leads WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
            [correlation.leadId, correlation.tenantId, correlation.projectId],
          );
          if (leadRow.rowCount === 0) {
            logger.warn({ uid: message.uid, correlation }, "inbox polling: correlated lead no longer exists, skipping reply ingestion");
            return;
          }
          await ingestClassifiedReply(client, leadRow.rows[0], {
            tenantId: correlation.tenantId,
            projectId: correlation.projectId,
            leadId: correlation.leadId,
            channel: "email",
            content: message.textBody ?? message.subject ?? "(empty reply body)",
            userId: null,
          });
        });
        result.repliesIngested += 1;
        continue;
      }

      // unclassifiable: never guessed into a wrong category -- logged and
      // left alone, per this task's own explicit requirement.
      result.unclassifiable += 1;
      logger.info(
        { uid: message.uid, from: message.from, subject: message.subject },
        "inbox polling: message did not match any bounce signal and does not correlate to a sent message -- left unclassified",
      );
    } catch (err) {
      result.errors += 1;
      logger.error({ err, uid: message.uid }, "inbox polling: failed to process one message");
    }
  }

  // Advance the cursor past every message fetched this tick, regardless of
  // per-message success/failure (see this file's header comment on why).
  await saveCursor(dbPool, mailbox, maxUid);

  return result;
}

const DEFAULT_INTERVAL_MS = Number(process.env.INBOX_POLLING_INTERVAL_MS ?? 5 * 60 * 1000); // every 5 minutes

/**
 * Starts the real recurring loop: polls once immediately, then every
 * INBOX_POLLING_INTERVAL_MS (default 5 minutes -- more frequent than the
 * 15-minute sequence scheduler, since bounces/replies are user-facing
 * signals worth noticing sooner). Returns the interval handle so
 * apps/worker/src/index.ts can clearInterval it on shutdown, same
 * convention as every other cron in this file's family.
 */
export function startInboxPollingCron(dbPool: Pick<Pool, "query">): ReturnType<typeof setInterval> {
  const run = (): void => {
    runInboxPollingTick(dbPool)
      .then((result) => {
        if (!result.configured) return; // honest no-op, nothing worth logging every tick
        if (result.messagesFetched > 0) {
          logger.info(result, "inbox polling tick processed new mailbox messages");
        }
      })
      .catch((err) => logger.error({ err }, "inbox polling tick failed"));
  };

  run();
  return setInterval(run, DEFAULT_INTERVAL_MS);
}
