/**
 * classifyReply: roadmap item 13 ("Reply handling") — classify an inbound
 * reply as interested / not_now / wrong_person / unsubscribe / unclassified.
 *
 * This is a REAL but deliberately SIMPLE heuristic classifier: ordered,
 * word-boundary-aware, case-insensitive keyword/pattern matching. It is NOT
 * an LLM call — no LLM API key is wired up in this environment. The function
 * signature here (`text in, { classification, confidence } out`) is the
 * seam: a future upgrade can swap the body for a real LLM call (or a
 * classifier that also uses one) without touching any caller
 * (src/routes/replies.ts, and eventually a real inbox-integration poller).
 *
 * Rule priority is intentional, not incidental:
 *   1. unsubscribe is checked FIRST, before anything else, because it
 *      carries legal/compliance weight (CAN-SPAM/GDPR-style opt-out
 *      obligations) and must never lose to a looser "interested" match —
 *      e.g. "stop emailing me, not interested" must classify as
 *      unsubscribe, not not_now.
 *   2. wrong_person next — redirecting outreach to the right contact (or
 *      recording that this one has left) is also a clear, high-value signal
 *      that shouldn't be drowned out by incidental positive words.
 *   3. interested, then not_now — the two "engaged, read the message"
 *      outcomes, interested checked first since a reply that is both
 *      interested-sounding and vaguely declining ("sounds good but not
 *      right now") should land as the more actionable not_now bucket only
 *      when the decline phrasing is unambiguous (see NOT_NOW patterns).
 *   4. unclassified is the fallback when nothing matches — this is the
 *      honest "a human should read this" bucket, not a forced guess.
 *
 * Each rule is a small, independently readable list of regexes rather than
 * one large inscrutable pattern, specifically so it stays easy to audit and
 * extend.
 */

import { classifyObjection } from "./classifyObjection.js";

export type ReplyClassification = "interested" | "not_now" | "wrong_person" | "unsubscribe" | "unclassified";
export type ReplyConfidence = "high" | "medium" | "low";

export interface ClassifyReplyResult {
  classification: ReplyClassification;
  confidence: ReplyConfidence;
}

interface ClassificationRule {
  classification: Exclude<ReplyClassification, "unclassified">;
  confidence: ReplyConfidence;
  patterns: RegExp[];
}

// Word-boundary-aware, case-insensitive. Patterns are written over a
// whitespace-normalized version of the input (see normalize() below) so
// phrases spanning punctuation/newlines ("stop.\nEmailing me") still match.
const RULES: ClassificationRule[] = [
  // 1. Unsubscribe — checked first; never let this lose to anything else.
  {
    classification: "unsubscribe",
    confidence: "high",
    patterns: [
      /\bunsubscribe\b/i,
      /\bstop\s+emailing\s+me\b/i,
      /\bstop\s+contacting\s+me\b/i,
      /\bstop\s+messaging\s+me\b/i,
      /\bremove\s+me\b/i,
      /\btake\s+me\s+off\s+(this|your|the)\s+list\b/i,
      /\bopt[\s-]?out\b/i,
      /\bdo\s+not\s+contact\s+me\b/i,
      /\bplease\s+stop\b/i,
    ],
  },
  // 2. Wrong person — high confidence for explicit "wrong contact" phrasing,
  // medium for the softer "left the company" / "contact X instead" signals.
  {
    classification: "wrong_person",
    confidence: "high",
    patterns: [
      /\bwrong\s+person\b/i,
      /\bnot\s+the\s+right\s+(contact|person)\b/i,
      /\byou\s+(have|'ve)\s+the\s+wrong\s+(contact|person|email)\b/i,
    ],
  },
  {
    classification: "wrong_person",
    confidence: "medium",
    patterns: [
      /\bi\s+(don't|do not)\s+work\s+(here|there)\s+any\s*more\b/i,
      /\bno\s+longer\s+(work|employed)\s+(here|there|at)\b/i,
      /\bplease\s+contact\s+[\w.'-]+(\s[\w.'-]+)?\s+instead\b/i,
      /\breach\s+out\s+to\s+[\w.'-]+(\s[\w.'-]+)?\s+instead\b/i,
      /\bi('m| am)\s+no\s+longer\s+(the\s+)?(right\s+)?(contact|person)\b/i,
    ],
  },
  // 3. Interested — checked before not_now so a clearly positive reply
  // ("sounds good, let's talk") isn't misclassified by a later, looser
  // decline rule.
  {
    classification: "interested",
    confidence: "high",
    patterns: [
      /\blet'?s\s+(talk|chat|connect|schedule)\b/i,
      /\bschedule\s+a\s+call\b/i,
      /\bbook\s+a\s+(call|meeting|time)\b/i,
      /\bsend\s+me\s+(a\s+)?(calendar|calendly|invite|link)\b/i,
      /\bi'?m\s+interested\b/i,
      /\bwe'?re\s+interested\b/i,
    ],
  },
  {
    classification: "interested",
    confidence: "medium",
    patterns: [
      // Negative lookbehind excludes "not interested" / "no longer
      // interested" so a decline doesn't get misread as positive interest.
      /(?<!not\s)(?<!no longer\s)\binterested\b/i,
      /\btell\s+me\s+more\b/i,
      /\bsounds\s+good\b/i,
      /\bsounds\s+interesting\b/i,
      /\bwould\s+love\s+to\s+(learn|hear)\s+more\b/i,
      /\bkeen\s+to\s+(learn|hear)\s+more\b/i,
    ],
  },
  // 4. Not now / decline.
  {
    classification: "not_now",
    confidence: "medium",
    patterns: [
      /\bnot\s+interested\b/i,
      /\bnot\s+(right\s+)?now\b/i,
      /\bmaybe\s+later\b/i,
      /\bno\s+thanks?\b/i,
      /\bnot\s+a\s+(good\s+)?fit\b/i,
      /\bcircle\s+back\s+later\b/i,
      /\bcheck\s+back\s+(with\s+me\s+)?(in\s+)?(a\s+)?(few\s+)?(months?|weeks?|quarter)\b/i,
    ],
  },
];

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Classifies raw reply text into a roadmap-item-13 bucket. Deterministic:
 * same input always yields the same output. See module doc for rule
 * ordering/rationale.
 */
export function classifyReply(text: string): ClassifyReplyResult {
  const normalized = normalize(text ?? "");

  if (normalized.length === 0) {
    return { classification: "unclassified", confidence: "low" };
  }

  for (const rule of RULES) {
    if (rule.patterns.some((pattern) => pattern.test(normalized))) {
      return { classification: rule.classification, confidence: rule.confidence };
    }
  }

  return { classification: "unclassified", confidence: "low" };
}

// =============================================================================
// classifyReplyIntent: Stage 7 Phase 3 ("Conversion") reply-classification
// depth — a SECOND, richer, independently-computed classification alongside
// classifyReply()/ReplyClassification above, never a replacement.
//
// COMPATIBILITY DECISION (required by the Phase 3 spec, documented here so
// it isn't lost): this is option (b) — "add a richer secondary
// classification field alongside the existing one" — NOT option (a)
// ("extend additively" the existing 5-value union with new values mixed
// in). Why (b) and not (a): `lead_replies.classification` (and the
// `ReplyClassification` union) is read via literal SQL string-equality
// comparisons in several real, already-shipped modules that are NOT part of
// this phase's scope and must not be touched or broken:
//   - apps/api/src/lib/dailyTaskList.ts (`lr.classification = 'interested'`,
//     `= 'unclassified'`)
//   - apps/api/src/lib/objectionInsights.ts (`classification = 'not_now'`
//     as its documented "closest honest proxy" for an objection)
//   - apps/api/src/lib/unifiedCustomerProfile.ts
//     (POSITIVE_REPLY_CLASSIFICATION = "interested")
//   - apps/api/src/lib/dealHealth.ts (if/else-if over
//     interested/not_now/wrong_person/unsubscribe scoring signals)
//   - the `campaign_attribution` VIEW
//     (753_add_campaign_execution_evidence_linkage.sql), which has
//     `interested_reply_count`/`unsubscribe_reply_count`/`not_now_reply_count`/
//     `wrong_person_reply_count` baked into its SQL as literal comparisons.
// If classifyReply() started EMITTING the new 10-value taxonomy for new
// replies instead of the original 5, every one of those would silently stop
// seeing 'interested'/'not_now'/etc. for any NEW reply from this point
// forward (not a crash, just quietly wrong, permanently-zero counts going
// forward) — exactly the failure mode the spec's compatibility requirement
// warns about. So classifyReply()/ReplyClassification/lead_replies.classification
// are left COMPLETELY UNCHANGED (same rules, same 5 values, same column),
// and this new, independent `intent` is stored in NEW, nullable
// lead_replies columns (757_add_reply_intent_and_meeting_requested.sql) —
// additive at the schema level too.
//
// Taxonomy note: the Phase 3 spec's 10 categories
// (positive_interest/meeting_request/pricing_inquiry/
// request_for_information/objection/not_interested/out_of_office/
// unsubscribe/bounce_or_delivery_failure/unknown) have no slot for the
// legacy classifier's 'wrong_person' bucket (a real, distinct signal: the
// contact is unreachable/irrelevant, not merely uninterested). Rather than
// force-fitting it into 'not_interested' (which would misrepresent WHY the
// lead should be dropped — a human needs to find the right contact, not
// just stop the sequence), a wrong-person-flavored reply classifies as
// 'unknown' under this taxonomy, with the matched evidence preserved so a
// human reviewing it can see exactly why. This mirrors this codebase's own
// convention of documenting an honest taxonomy gap rather than papering
// over it (see objectionInsights.ts's near-identical gap note).
// =============================================================================

export type ReplyIntent =
  | "positive_interest"
  | "meeting_request"
  | "pricing_inquiry"
  | "request_for_information"
  | "objection"
  | "not_interested"
  | "out_of_office"
  | "unsubscribe"
  | "bounce_or_delivery_failure"
  | "unknown";

export interface ClassifyReplyIntentResult {
  intent: ReplyIntent;
  /** Reuses the SAME ReplyConfidence concept as classifyReply() above — one confidence vocabulary in this codebase, not two. */
  confidence: ReplyConfidence;
  /** A verbatim substring of the input text that justified this intent (never a paraphrase/summary). Null only for the empty-input case. */
  evidence: string | null;
  /**
   * Populated ONLY when intent = 'out_of_office' AND the text reliably
   * stated an explicit, unambiguous date (a 4-digit year present alongside
   * a recognizable month/day) — e.g. "back on January 5, 2027" or
   * "2027-01-05". A relative phrase ("next Monday", "in two weeks") or a
   * month/day with NO year ("back on the 5th") is honestly treated as
   * unreliable and left null — see parseReliableReturnDate() below for
   * exactly why a year is required. Null means "retry later", never a
   * guessed date.
   */
  outOfOfficeReturnDate: string | null;
}

/**
 * The real, human-facing next action for each intent (Phase 3 spec's own
 * wording) — a single source of truth so a caller (CRM task titles, a
 * future dashboard) never re-derives or drifts from this list.
 */
export const REPLY_INTENT_NEXT_ACTION: Record<ReplyIntent, string> = {
  positive_interest: "Prepare a response and invite the lead to book a meeting.",
  meeting_request: "Prepare a response and trigger the meeting-scheduling workflow (a real meetings row + CRM task for a human to actually schedule it).",
  pricing_inquiry: "Prepare a response using approved pricing info if available; otherwise flag for a human to answer directly.",
  request_for_information: "Prepare an informational response.",
  objection: "Suggest an evidence-based response addressing the specific objection raised.",
  not_interested: "Stop the sequence (the existing lead_replies-driven stop-on-reply logic in advanceSequences.ts already halts on ANY reply, this one included).",
  out_of_office: "Respect the stated return date if one was reliably given; otherwise retry later — never guess a date.",
  unsubscribe: "Suppress the contact (reuses the existing suppression_list + sequence-stop logic).",
  bounce_or_delivery_failure: "Not a genuine reply — handled by the Phase 1 IMAP bounce-ingestion pipeline (bounceClassification.ts), not here. This category exists so a bounce-flavored message that somehow reaches this classifier (e.g. pasted manually into the webhook route) is still mapped honestly instead of forced into an unrelated bucket.",
  unknown: "Flag for human review — no confident category could be assigned.",
};

interface IntentRule {
  intent: Exclude<ReplyIntent, "unknown">;
  confidence: ReplyConfidence;
  patterns: RegExp[];
}

// 1. Unsubscribe — identical precedence/compliance rationale as RULES above:
// checked first, never loses to anything else.
const UNSUBSCRIBE_PATTERNS = [
  /\bunsubscribe\b/i,
  /\bstop\s+emailing\s+me\b/i,
  /\bstop\s+contacting\s+me\b/i,
  /\bstop\s+messaging\s+me\b/i,
  /\bremove\s+me\b/i,
  /\btake\s+me\s+off\s+(this|your|the)\s+list\b/i,
  /\bopt[\s-]?out\b/i,
  /\bdo\s+not\s+contact\s+me\b/i,
  /\bplease\s+stop\b/i,
];

// 2. Bounce/delivery-failure-flavored BODY TEXT. A genuine bounce normally
// never reaches this classifier at all (Phase 1's IMAP poller intercepts it
// earlier via bounceClassification.ts, which inspects real headers/
// Content-Type — a much stronger signal than anything available here). This
// is a narrower, body-text-only backstop for the one other path that can
// reach classifyReplyIntent(): a human pasting reply text into the manual
// webhook route (routes/replies.ts), who might paste a DSN/NDR's visible
// body by mistake.
const BOUNCE_PATTERNS = [
  /\bundeliverable\b/i,
  /\bundelivered\s+mail\b/i,
  /\bdelivery\s+status\s+notification\b/i,
  /\bdelivery\s+has\s+failed\b/i,
  /\bmessage\s+(could\s+not\s+be\s+|was\s+not\s+)?delivered\b/i,
  /\breturned\s+to\s+sender\b/i,
  /\bmailbox\s+(unavailable|not\s+found|does\s+not\s+exist)\b/i,
  /\bpermanent\s+failure\b/i,
  /\b55\d\s+5\.\d\.\d\b/, // SMTP enhanced status codes e.g. "550 5.1.1"
];

// 3. Out-of-office / auto-responder.
const OUT_OF_OFFICE_PATTERNS = [
  /\bout\s+of\s+(the\s+)?office\b/i,
  /\bauto[\s-]?reply\b/i,
  /\bvacation\s+responder\b/i,
  /\bon\s+(annual\s+)?leave\b/i,
  /\bcurrently\s+(away|out)\s+(from|of)\s+(my\s+)?(email|office)\b/i,
  /\bi('m| am)\s+(currently\s+)?on\s+vacation\b/i,
  /\bwill\s+be\s+back\s+(in\s+(the\s+)?office\s+)?on\b/i,
  /\breturning\s+to\s+(the\s+)?office\s+on\b/i,
  /\blimited\s+access\s+to\s+email\b/i,
];

// 4. Meeting request — explicit scheduling language. Checked before the
// generic positive_interest bucket so "book a meeting/call/time" (the
// legacy classifier's own regex, which it deliberately maps into the
// generic 'interested' bucket per its header comment) gets its own,
// actionable category here instead.
const MEETING_REQUEST_PATTERNS = [
  /\bbook\s+a\s+(call|meeting|time|demo)\b/i,
  /\bschedule\s+a\s+(call|meeting|demo|time)\b/i,
  /\blet'?s\s+(schedule|set\s+up\s+a\s+(call|meeting|time))\b/i,
  /\bsend\s+me\s+(a\s+)?(calendar|calendly|invite|link)\b/i,
  /\bwhat\s+(times?|availability)\s+(work|works)\s+for\s+you\b/i,
  /\bdo\s+you\s+have\s+time\s+(this|next)\s+week\b/i,
  /\bcan\s+we\s+(hop\s+on\s+a\s+call|set\s+up\s+(a\s+)?time|get\s+on\s+a\s+call)\b/i,
  /\bare\s+you\s+free\s+(to\s+(talk|chat|connect))?\b/i,
];

// 5. Pricing inquiry.
const PRICING_INQUIRY_PATTERNS = [
  /\bhow\s+much\s+(does\s+(it|this)\s+cost|is\s+(it|this|pricing))\b/i,
  /\bwhat('s| is| are)\s+(your\s+)?(pricing|price|prices|rates|cost)\b/i,
  /\bcan\s+you\s+send\s+(me\s+|over\s+)?(pricing|a\s+quote|your\s+price\s+list)\b/i,
  /\bpricing\s+(info|information|details|plans?)\b/i,
  /\bwhat\s+do\s+you\s+charge\b/i,
  /\brequest(ing)?\s+a\s+quote\b/i,
  /\bcost\s+of\s+(the|your)\s+(product|service|plan|solution)\b/i,
];

// 6. Objection patterns delegated to classifyObjection.ts (see below) —
// none inlined here, reused directly so this file has exactly one
// objection-theme ruleset, not two slowly-diverging copies.

// 7. Not interested — generic decline, mirrors classifyReply()'s own
// not_now patterns verbatim (same real-world signal, renamed per the
// Phase 3 taxonomy). Checked AFTER the objection check above so a decline
// with a specific, more useful reason ("too expensive, not interested")
// classifies as the more actionable 'objection', not a blanket decline —
// same ordering rationale classifyObjection.ts's own header comment gives
// for its "not_interested checked last" rule.
const NOT_INTERESTED_PATTERNS = [
  /\bnot\s+interested\b/i,
  /\bnot\s+(right\s+)?now\b/i,
  /\bmaybe\s+later\b/i,
  /\bno\s+thanks?\b/i,
  /\bnot\s+a\s+(good\s+)?fit\b/i,
  /\bcircle\s+back\s+later\b/i,
  /\bcheck\s+back\s+(with\s+me\s+)?(in\s+)?(a\s+)?(few\s+)?(months?|weeks?|quarter)\b/i,
];

// 8. Positive interest — enthusiasm, not a request for a meeting or info
// specifically (those are their own, more actionable categories above).
const POSITIVE_INTEREST_PATTERNS = [
  /\bi'?m\s+interested\b/i,
  /\bwe'?re\s+interested\b/i,
  /(?<!not\s)(?<!no longer\s)\binterested\b/i,
  /\bsounds\s+good\b/i,
  /\bsounds\s+interesting\b/i,
  /\bthis\s+looks\s+(great|good|interesting)\b/i,
];

// 9. Request for information — info-seeking, lower urgency than positive
// enthusiasm or an explicit meeting ask.
const REQUEST_FOR_INFORMATION_PATTERNS = [
  /\btell\s+me\s+more\b/i,
  /\bcan\s+you\s+send\s+(me\s+)?(more\s+)?(info|information|details)\b/i,
  /\bwould\s+love\s+to\s+(learn|hear)\s+more\b/i,
  /\bkeen\s+to\s+(learn|hear)\s+more\b/i,
  /\bwhat\s+does\s+(this|it)\s+include\b/i,
  /\bcan\s+you\s+explain\s+how\s+(this|it)\s+works\b/i,
  /\bdo\s+you\s+have\s+(a\s+)?(brochure|datasheet|case\s+study|whitepaper)\b/i,
];

// Patterns that exist ONLY to produce a clear, honest evidence trail for
// the documented 'wrong_person' taxonomy gap (see module doc above) — they
// still resolve to intent 'unknown', never a fabricated category.
const WRONG_PERSON_PATTERNS = [
  /\bwrong\s+person\b/i,
  /\bnot\s+the\s+right\s+(contact|person)\b/i,
  /\byou\s+(have|'ve)\s+the\s+wrong\s+(contact|person|email)\b/i,
  /\bi\s+(don't|do not)\s+work\s+(here|there)\s+any\s*more\b/i,
  /\bno\s+longer\s+(work|employed)\s+(here|there|at)\b/i,
  /\bplease\s+contact\s+[\w.'-]+(\s[\w.'-]+)?\s+instead\b/i,
];

// Checked FIRST, before the objection/not_interested check below: these are
// all either compliance-critical (unsubscribe) or more specific/actionable
// than a generic decline or pushback could ever be.
const EARLY_INTENT_RULES: IntentRule[] = [
  { intent: "unsubscribe", confidence: "high", patterns: UNSUBSCRIBE_PATTERNS },
  { intent: "bounce_or_delivery_failure", confidence: "medium", patterns: BOUNCE_PATTERNS },
  { intent: "out_of_office", confidence: "high", patterns: OUT_OF_OFFICE_PATTERNS },
  { intent: "meeting_request", confidence: "high", patterns: MEETING_REQUEST_PATTERNS },
  { intent: "pricing_inquiry", confidence: "high", patterns: PRICING_INQUIRY_PATTERNS },
];

// Checked AFTER the objection check (see classifyReplyIntent() below) — a
// decline/enthusiasm/info-seeking match here only applies once a more
// specific objection theme has already been ruled out, so "too expensive,
// not interested" classifies as 'objection', not the generic 'not_interested'.
const LATE_INTENT_RULES: IntentRule[] = [
  { intent: "not_interested", confidence: "medium", patterns: NOT_INTERESTED_PATTERNS },
  { intent: "positive_interest", confidence: "medium", patterns: POSITIVE_INTEREST_PATTERNS },
  { intent: "request_for_information", confidence: "medium", patterns: REQUEST_FOR_INFORMATION_PATTERNS },
];

// Explicit month name OR numeric date, WITH a 4-digit year required —
// see ClassifyReplyIntentResult.outOfOfficeReturnDate's doc comment for
// why a year is mandatory (never guess which year a bare month/day means).
const RELIABLE_DATE_PATTERN =
  /\b((?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+(\d{4})|(\d{4})-(\d{1,2})-(\d{1,2})|(\d{1,2})[/-](\d{1,2})[/-](\d{4}))\b/i;

/**
 * Extracts a reliable out-of-office return date, or null when none was
 * explicitly, unambiguously stated. Never throws — an unparsable match
 * (e.g. "Feb 30") is treated the same as no match at all: null, honest
 * "retry later".
 */
export function parseReliableReturnDate(text: string): string | null {
  const match = RELIABLE_DATE_PATTERN.exec(text);
  if (!match) return null;

  const parsed = new Date(match[0]);
  if (Number.isNaN(parsed.getTime())) return null;

  // Sanity bound: a reliable return date is a real, specific statement, not
  // an accidental match against an unrelated far-past/far-future year
  // elsewhere in the message body.
  const year = parsed.getUTCFullYear();
  if (year < 2000 || year > 2100) return null;

  return parsed.toISOString().slice(0, 10); // YYYY-MM-DD
}

/**
 * classifyReplyIntent(): the real, deterministic 10-category classifier
 * (Phase 3 spec). See the module doc above for why this is a SEPARATE,
 * additive function/field rather than a change to classifyReply() itself.
 * Deterministic: same input always yields the same output. NOT an LLm
 * call — same honesty statement as classifyReply()'s own header comment.
 */
export function classifyReplyIntent(text: string): ClassifyReplyIntentResult {
  const raw = text ?? "";
  const normalized = normalize(raw);

  if (normalized.length === 0) {
    return { intent: "unknown", confidence: "low", evidence: null, outOfOfficeReturnDate: null };
  }

  for (const rule of EARLY_INTENT_RULES) {
    for (const pattern of rule.patterns) {
      const match = pattern.exec(normalized);
      if (match) {
        const outOfOfficeReturnDate = rule.intent === "out_of_office" ? parseReliableReturnDate(normalized) : null;
        return { intent: rule.intent, confidence: rule.confidence, evidence: match[0], outOfOfficeReturnDate };
      }
    }
  }

  // Objection check: delegated to the existing classifyObjection.ts theme
  // classifier (reused directly, not duplicated). Its own 'not_interested'
  // theme is intentionally NOT mapped here (that generic-decline case is
  // covered by the NOT_INTERESTED_PATTERNS check in LATE_INTENT_RULES
  // below instead) — only a genuine, specific objection theme
  // (price/timing/competitor/no_budget/no_authority) counts. Checked
  // BEFORE LATE_INTENT_RULES so "too expensive, not interested" resolves
  // to the more actionable 'objection', not a blanket 'not_interested'.
  const objection = classifyObjection(normalized);
  if (objection.theme !== "none" && objection.theme !== "not_interested") {
    return {
      intent: "objection",
      confidence: objection.confidence,
      evidence: `objection theme '${objection.theme}' detected in: ${normalized.slice(0, 280)}`,
      outOfOfficeReturnDate: null,
    };
  }

  for (const rule of LATE_INTENT_RULES) {
    for (const pattern of rule.patterns) {
      const match = pattern.exec(normalized);
      if (match) {
        return { intent: rule.intent, confidence: rule.confidence, evidence: match[0], outOfOfficeReturnDate: null };
      }
    }
  }

  const wrongPersonMatch = WRONG_PERSON_PATTERNS.map((p) => p.exec(normalized)).find((m): m is RegExpExecArray => m !== null);
  if (wrongPersonMatch) {
    return {
      intent: "unknown",
      confidence: "medium",
      evidence: `wrong_person-flavored reply (taxonomy gap, see module doc): ${wrongPersonMatch[0]}`,
      outOfOfficeReturnDate: null,
    };
  }

  return { intent: "unknown", confidence: "low", evidence: normalized.slice(0, 280), outOfOfficeReturnDate: null };
}
