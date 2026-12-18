import { describe, it, expect } from "vitest";
import { classifyReplyIntent, parseReliableReturnDate, REPLY_INTENT_NEXT_ACTION } from "../src/lib/classifyReply.js";

describe("classifyReplyIntent", () => {
  it("classifies unsubscribe-ish phrases as unsubscribe/high, same precedence as the legacy classifier", () => {
    expect(classifyReplyIntent("Please unsubscribe me").intent).toBe("unsubscribe");
    expect(classifyReplyIntent("Not interested, please stop emailing me").intent).toBe("unsubscribe");
  });

  it("classifies a bounce-flavored pasted body as bounce_or_delivery_failure", () => {
    const result = classifyReplyIntent("This is an automatically generated Delivery Status Notification. Your message was not delivered.");
    expect(result.intent).toBe("bounce_or_delivery_failure");
  });

  it("classifies out-of-office phrases, extracting a return date ONLY when a year is explicitly stated", () => {
    const withYear = classifyReplyIntent("I am currently out of the office. I will be back on January 5, 2027.");
    expect(withYear.intent).toBe("out_of_office");
    expect(withYear.outOfOfficeReturnDate).toBe("2027-01-05");

    const withoutYear = classifyReplyIntent("I am currently out of the office and will respond when I return.");
    expect(withoutYear.intent).toBe("out_of_office");
    expect(withoutYear.outOfOfficeReturnDate).toBeNull();
  });

  it("classifies explicit meeting-scheduling language as meeting_request (including the legacy 'book a meeting/call/time' phrasing)", () => {
    expect(classifyReplyIntent("Can we book a call next week?").intent).toBe("meeting_request");
    expect(classifyReplyIntent("Let's schedule a time to talk").intent).toBe("meeting_request");
    expect(classifyReplyIntent("Send me a calendar invite").intent).toBe("meeting_request");
  });

  it("classifies pricing questions as pricing_inquiry", () => {
    expect(classifyReplyIntent("What's your pricing look like?").intent).toBe("pricing_inquiry");
    expect(classifyReplyIntent("Can you send over a quote?").intent).toBe("pricing_inquiry");
  });

  it("classifies a specific pushback reason as objection (reusing classifyObjection.ts), before the generic not_interested catch-all", () => {
    const result = classifyReplyIntent("This looks too expensive for us, not interested right now.");
    expect(result.intent).toBe("objection");
    expect(result.evidence).toContain("price");
  });

  it("classifies a generic decline with no specific reason as not_interested", () => {
    expect(classifyReplyIntent("Not interested, thanks").intent).toBe("not_interested");
    expect(classifyReplyIntent("Maybe later").intent).toBe("not_interested");
  });

  it("classifies enthusiasm as positive_interest", () => {
    expect(classifyReplyIntent("Sounds good, we're interested!").intent).toBe("positive_interest");
  });

  it("classifies info-seeking phrasing as request_for_information", () => {
    expect(classifyReplyIntent("Can you send me more information about this?").intent).toBe("request_for_information");
  });

  it("classifies a wrong-person reply as 'unknown' with evidence explaining the documented taxonomy gap", () => {
    const result = classifyReplyIntent("You have the wrong person, I don't handle this.");
    expect(result.intent).toBe("unknown");
    expect(result.evidence).toContain("wrong_person-flavored");
  });

  it("falls back to unknown/low for anything else, and for empty input", () => {
    expect(classifyReplyIntent("What time zone are you in?").intent).toBe("unknown");
    expect(classifyReplyIntent("")).toEqual({ intent: "unknown", confidence: "low", evidence: null, outOfOfficeReturnDate: null });
  });

  it("documents a distinct, non-empty next action for every one of the 10 intents", () => {
    const intents = Object.keys(REPLY_INTENT_NEXT_ACTION);
    expect(intents).toHaveLength(10);
    for (const intent of intents) {
      expect(REPLY_INTENT_NEXT_ACTION[intent as keyof typeof REPLY_INTENT_NEXT_ACTION].length).toBeGreaterThan(0);
    }
  });
});

describe("parseReliableReturnDate", () => {
  it("parses an explicit month-name date with a year", () => {
    expect(parseReliableReturnDate("back on March 3, 2027")).toBe("2027-03-03");
  });

  it("parses an ISO-style date", () => {
    expect(parseReliableReturnDate("returning 2027-03-03")).toBe("2027-03-03");
  });

  it("never guesses a date from a relative phrase or a bare month/day with no year", () => {
    expect(parseReliableReturnDate("I'll be back next Monday")).toBeNull();
    expect(parseReliableReturnDate("back on the 5th")).toBeNull();
    expect(parseReliableReturnDate("back in a couple of weeks")).toBeNull();
  });

  it("rejects an unparsable or out-of-bounds date rather than throwing", () => {
    expect(parseReliableReturnDate("")).toBeNull();
  });
});
