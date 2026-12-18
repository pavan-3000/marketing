import { describe, it, expect } from "vitest";
import { classifyMailboxMessage } from "../src/lib/bounceClassification.js";

describe("classifyMailboxMessage", () => {
  it("classifies a real DSN content-type as a high-confidence bounce", () => {
    const result = classifyMailboxMessage({
      from: "mailer-daemon@example.com",
      subject: "Undelivered Mail Returned to Sender",
      headers: { "content-type": 'multipart/report; report-type=delivery-status; boundary="x"' },
      correlatesToSentMessage: true,
    });
    expect(result.classification).toBe("bounce");
    expect(result.confidence).toBe("high");
    expect(result.reasons).toContain("content_type_delivery_status_report");
  });

  it("classifies two corroborating weak signals (bounce sender + bounce subject) as a medium-confidence bounce", () => {
    const result = classifyMailboxMessage({
      from: "postmaster@example.com",
      subject: "Delivery Status Notification (Failure)",
      headers: {},
      correlatesToSentMessage: false,
    });
    expect(result.classification).toBe("bounce");
    expect(result.confidence).toBe("medium");
  });

  it("classifies exactly one weak signal as a low-confidence bounce, not unclassifiable", () => {
    const result = classifyMailboxMessage({
      from: "mailer-daemon@example.com",
      subject: "Hello there",
      headers: {},
      correlatesToSentMessage: false,
    });
    expect(result.classification).toBe("bounce");
    expect(result.confidence).toBe("low");
  });

  it("classifies a correlated, non-bounce-shaped message as a genuine reply", () => {
    const result = classifyMailboxMessage({
      from: "prospect@example.com",
      subject: "Re: following up",
      headers: {},
      correlatesToSentMessage: true,
    });
    expect(result).toEqual({
      classification: "reply",
      confidence: "high",
      reasons: ["in_reply_to_correlates_to_sent_message"],
    });
  });

  it("never guesses: an uncorrelated, non-bounce-shaped message is unclassifiable", () => {
    const result = classifyMailboxMessage({
      from: "someone@example.com",
      subject: "Hello",
      headers: {},
      correlatesToSentMessage: false,
    });
    expect(result.classification).toBe("unclassifiable");
  });

  it("classifies a DSN body with Status: 5.1.1 as a HARD bounce", () => {
    const result = classifyMailboxMessage({
      from: "mailer-daemon@example.com",
      subject: "Undelivered Mail Returned to Sender",
      headers: { "content-type": 'multipart/report; report-type=delivery-status; boundary="x"' },
      textBody: "Action: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 user unknown",
      correlatesToSentMessage: true,
    });
    expect(result.classification).toBe("bounce");
    expect(result.bounceSeverity).toBe("hard");
  });

  it("classifies a DSN body with Status: 4.2.2 (mailbox full, temporary) as a SOFT bounce", () => {
    const result = classifyMailboxMessage({
      from: "mailer-daemon@example.com",
      subject: "Delivery Status Notification (Delay)",
      headers: { "content-type": 'multipart/report; report-type=delivery-status; boundary="x"' },
      textBody: "Action: delayed\nStatus: 4.2.2\nDiagnostic-Code: smtp; 452 4.2.2 mailbox full",
      correlatesToSentMessage: true,
    });
    expect(result.classification).toBe("bounce");
    expect(result.bounceSeverity).toBe("soft");
  });

  it("falls back to phrase-based severity when no DSN body is present: 'no such user' -> hard", () => {
    const result = classifyMailboxMessage({
      from: "postmaster@example.com",
      subject: "Delivery Status Notification (Failure): no such user here",
      headers: {},
      correlatesToSentMessage: false,
    });
    expect(result.classification).toBe("bounce");
    expect(result.bounceSeverity).toBe("hard");
  });

  it("falls back to phrase-based severity when no DSN body is present: 'mailbox full' -> soft", () => {
    const result = classifyMailboxMessage({
      from: "postmaster@example.com",
      subject: "Delivery Status Notification (Failure): mailbox full, try again later",
      headers: {},
      correlatesToSentMessage: false,
    });
    expect(result.classification).toBe("bounce");
    expect(result.bounceSeverity).toBe("soft");
  });

  it("defaults to HARD severity (the safe direction) when no DSN body or recognizable phrase is present", () => {
    const result = classifyMailboxMessage({
      from: "mailer-daemon@example.com",
      subject: "Hello there",
      headers: {},
      correlatesToSentMessage: false,
    });
    expect(result.classification).toBe("bounce");
    expect(result.bounceSeverity).toBe("hard");
  });

  it("an auto-replied out-of-office with no other bounce signal and no correlation is NOT forced into bounce (only one weak signal still counts as low-confidence bounce by design, documented via reasons)", () => {
    const result = classifyMailboxMessage({
      from: "someone@example.com",
      subject: "Out of office",
      headers: { "auto-submitted": "auto-replied" },
      correlatesToSentMessage: false,
    });
    // Exactly one weak signal (auto-submitted) -> low-confidence bounce per
    // this module's documented "erring toward over-suppression is safe"
    // policy -- asserted explicitly so a future change to that policy is a
    // deliberate, reviewed decision, not an accidental regression.
    expect(result.classification).toBe("bounce");
    expect(result.confidence).toBe("low");
    expect(result.reasons).toEqual(["auto_submitted_auto_replied"]);
  });
});
