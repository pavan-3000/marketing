/**
 * bounceClassification: classifies one inbound mailbox message (read via
 * imapMailboxProvider.ts) as a bounce/DSN report, a genuine human reply, or
 * unclassifiable.
 *
 * This is a REAL but deliberately HONEST heuristic classifier, not a full
 * RFC 3464 (Delivery Status Notification) parser -- building a perfect DSN
 * parser is real engineering effort with diminishing returns (most real
 * mail providers' bounce messages are heuristically very recognizable
 * without one), and this codebase's own convention (classifyReply.ts's own
 * doc comment, the `source_confidence`/`verification_state` pattern used
 * elsewhere) is to be explicit about confidence rather than overclaim
 * precision. Every result carries a `confidence` so a caller can treat a
 * "low" result more cautiously (e.g. still suppress on a bounce, since a
 * false-positive bounce just means one real contact gets suppressed a
 * little too eagerly, which is the safe direction to err in -- but log it
 * distinctly from a "high" one).
 *
 * Signals used, roughly in the order real mail-transfer-agent bounce
 * messages actually carry them (checked from strongest/most specific to
 * weakest):
 *   1. Content-Type: multipart/report; report-type=delivery-status -- the
 *      actual RFC 3464 content-type real MTAs (Postfix/Exim/Sendmail/
 *      Office365/Gmail) set on a genuine bounce. Strongest signal.
 *   2. Auto-Submitted: auto-replied -- RFC 3834's standard
 *      auto-response marker. Present on bounces AND on some
 *      out-of-office auto-replies, so this alone is only medium
 *      confidence and is one of several signals, not the only one.
 *   3. Sender address pattern -- mailer-daemon@/postmaster@/
 *      mail-delivery-subsystem@, the conventional bounce-sender local
 *      parts nearly every MTA uses.
 *   4. Subject-line pattern -- "Undelivered Mail Returned to Sender",
 *      "Delivery Status Notification (Failure)", "Mail delivery failed",
 *      "failure notice", etc. -- the conventional human-readable subjects
 *      real bounces carry.
 *
 * A message matching NONE of the bounce signals above AND carrying a real
 * In-Reply-To/References header pointing back at a message_id this
 * codebase actually sent (checked by the caller, inboxPollingCron.ts, via
 * communication_events) is treated as a genuine reply. A message matching
 * neither a bounce signal nor correlating to any sent message is
 * "unclassifiable" -- never guessed into a wrong category, left alone and
 * logged, exactly as this task's own spec requires.
 */

export type MailboxMessageClassification = "bounce" | "reply" | "unclassifiable";
export type MailboxClassificationConfidence = "high" | "medium" | "low";
/**
 * Permanent (never retry -- the mailbox/domain itself is invalid or
 * refusing mail, e.g. "user unknown", "mailbox unavailable") vs temporary
 * (worth retrying later -- e.g. "mailbox full", "quota exceeded", a
 * greylisting/throttling defer). Only meaningful when classification ===
 * "bounce"; null otherwise. When a bounce is detected but neither a DSN
 * Status/Action code nor a recognizable hard/soft phrase is present, this
 * defaults to "hard" -- the same "erring toward over-suppression is the
 * safe direction" policy this module already documents for confidence.
 */
export type BounceSeverity = "hard" | "soft";

export interface ClassifyMailboxMessageInput {
  from: string | null;
  subject: string | null;
  /** Lower-cased header name -> raw value, exactly as imapMailboxProvider.ts returns them. */
  headers: Record<string, string>;
  /** The DSN report body (or plain-text bounce body), when available -- used only to refine hard/soft bounce severity. */
  textBody?: string | null;
  /** Whether the caller already found a sent-message correlation for this message's In-Reply-To/References. */
  correlatesToSentMessage: boolean;
}

export interface ClassifyMailboxMessageResult {
  classification: MailboxMessageClassification;
  confidence: MailboxClassificationConfidence;
  /** Set only when classification === "bounce". */
  bounceSeverity?: BounceSeverity;
  /** Which concrete signal(s) drove this result -- kept for the audit trail recorded into communication_events.detail. */
  reasons: string[];
}

const BOUNCE_SENDER_PATTERNS: RegExp[] = [
  /^mailer-daemon@/i,
  /^postmaster@/i,
  /^mail-delivery-subsystem@/i,
  /^no-?reply@.*\b(bounce|mailer)\b/i,
];

const BOUNCE_SUBJECT_PATTERNS: RegExp[] = [
  /undeliver(ed|able)/i,
  /delivery status notification/i,
  /delivery.*fail(ed|ure)/i,
  /mail delivery failed/i,
  /returned to sender/i,
  /failure notice/i,
  /message (could not be|was not) delivered/i,
  /not delivered.*recipient/i,
];

// RFC 3464 DSN body fields: "Status: 5.1.1" (permanent) / "Status: 4.2.2"
// (transient) and "Action: failed" / "Action: delayed" are the
// machine-readable severity signals a real DSN report body carries.
const DSN_PERMANENT_STATUS = /status:\s*5\.\d+\.\d+/i;
const DSN_TRANSIENT_STATUS = /status:\s*4\.\d+\.\d+/i;
const DSN_PERMANENT_ACTION = /action:\s*failed/i;
const DSN_TRANSIENT_ACTION = /action:\s*(delayed|deferred)/i;

// Human-readable phrasing real MTAs use when no DSN body is present (or as
// corroboration) -- "hard" meaning the address/mailbox/domain itself is
// invalid or refusing mail outright, "soft" meaning a retry later could
// plausibly succeed.
const HARD_BOUNCE_PHRASES: RegExp[] = [
  /user unknown/i,
  /no such user/i,
  /mailbox unavailable/i,
  /address rejected/i,
  /recipient address rejected/i,
  /does not exist/i,
  /invalid recipient/i,
  /unknown user/i,
];
const SOFT_BOUNCE_PHRASES: RegExp[] = [
  /mailbox full/i,
  /quota exceeded/i,
  /over quota/i,
  /try again later/i,
  /temporarily deferred/i,
  /temporary failure/i,
  /throttl/i,
  /greylist/i,
];

function resolveBounceSeverity(subject: string, textBody: string | null | undefined): BounceSeverity {
  const body = textBody ?? "";
  if (DSN_PERMANENT_STATUS.test(body) || DSN_PERMANENT_ACTION.test(body)) return "hard";
  if (DSN_TRANSIENT_STATUS.test(body) || DSN_TRANSIENT_ACTION.test(body)) return "soft";
  if (HARD_BOUNCE_PHRASES.some((p) => p.test(body) || p.test(subject))) return "hard";
  if (SOFT_BOUNCE_PHRASES.some((p) => p.test(body) || p.test(subject))) return "soft";
  // No recognizable severity signal -- default to "hard" (the safe
  // direction: a contact mistakenly treated as a permanent bounce is
  // merely suppressed a little too eagerly, never re-sent into an
  // actually-dead mailbox).
  return "hard";
}

export function classifyMailboxMessage(input: ClassifyMailboxMessageInput): ClassifyMailboxMessageResult {
  const reasons: string[] = [];
  const contentType = input.headers["content-type"] ?? "";
  const autoSubmitted = input.headers["auto-submitted"] ?? "";
  const from = input.from ?? "";
  const subject = input.subject ?? "";

  const hasDsnContentType = /multipart\/report/i.test(contentType) && /report-type\s*=\s*delivery-status/i.test(contentType);
  if (hasDsnContentType) reasons.push("content_type_delivery_status_report");

  const hasAutoReplied = /auto-replied/i.test(autoSubmitted);
  if (hasAutoReplied) reasons.push("auto_submitted_auto_replied");

  const hasBounceSender = BOUNCE_SENDER_PATTERNS.some((p) => p.test(from));
  if (hasBounceSender) reasons.push("bounce_sender_address_pattern");

  const hasBounceSubject = BOUNCE_SUBJECT_PATTERNS.some((p) => p.test(subject));
  if (hasBounceSubject) reasons.push("bounce_subject_pattern");

  // High confidence: the strongest, most specific real-MTA signal (the DSN
  // content-type itself) is present, optionally corroborated by others.
  if (hasDsnContentType) {
    return { classification: "bounce", confidence: "high", bounceSeverity: resolveBounceSeverity(subject, input.textBody), reasons };
  }

  // Medium confidence: two or more weaker signals agree (e.g. a
  // mailer-daemon sender AND a bounce-shaped subject) -- strong enough to
  // act on (suppress + record 'bounced'), but each signal alone is less
  // specific than the DSN content-type.
  const weakSignalCount = [hasAutoReplied, hasBounceSender, hasBounceSubject].filter(Boolean).length;
  if (weakSignalCount >= 2) {
    return { classification: "bounce", confidence: "medium", bounceSeverity: resolveBounceSeverity(subject, input.textBody), reasons };
  }

  // Low confidence: exactly one weak signal. Still classified as a bounce
  // (erring toward over-suppressing one real contact is the safe
  // direction for a compliance-sensitive gate), but flagged distinctly so
  // an operator reviewing communication_events.detail can see this was the
  // weakest tier of evidence.
  if (weakSignalCount === 1) {
    return { classification: "bounce", confidence: "low", bounceSeverity: resolveBounceSeverity(subject, input.textBody), reasons };
  }

  if (input.correlatesToSentMessage) {
    return { classification: "reply", confidence: "high", reasons: ["in_reply_to_correlates_to_sent_message"] };
  }

  return { classification: "unclassifiable", confidence: "low", reasons: ["no_bounce_signal_no_sent_message_correlation"] };
}
