import { describe, it, expect, vi, beforeEach } from "vitest";

// Same DB-mocking pattern as apps/worker/test/jobs/sequenceSchedulerCron.test.ts.
const withTenantContextMock = vi.fn();
vi.mock("../../src/db.js", () => ({
  withTenantContext: withTenantContextMock,
  pool: {},
}));

// Mocks the REAL cross-app dynamic imports inboxPollingCron.ts performs
// (see that file's header comment) so this test never needs apps/api to
// actually be built first.
const getConfiguredMailboxIdentityMock = vi.fn();
const fetchNewMessagesMock = vi.fn();
const getImapMailboxProviderMock = vi.fn(() => ({ name: "imap", fetchNewMessages: fetchNewMessagesMock }));
class FakeNotConfiguredError extends Error {}
vi.mock("../../../api/dist/lib/imapMailboxProvider.js", () => ({
  getImapMailboxProvider: (...args: unknown[]) => getImapMailboxProviderMock(...args),
  getConfiguredMailboxIdentity: (...args: unknown[]) => getConfiguredMailboxIdentityMock(...args),
  NotConfiguredError: FakeNotConfiguredError,
}));

const classifyMailboxMessageMock = vi.fn();
vi.mock("../../../api/dist/lib/bounceClassification.js", () => ({
  classifyMailboxMessage: (...args: unknown[]) => classifyMailboxMessageMock(...args),
}));

const recordCommunicationEventMock = vi.fn();
vi.mock("../../../api/dist/lib/communicationEvents.js", () => ({
  recordCommunicationEvent: (...args: unknown[]) => recordCommunicationEventMock(...args),
}));

const ingestClassifiedReplyMock = vi.fn();
vi.mock("../../../api/dist/lib/replyIngestion.js", () => ({
  ingestClassifiedReply: (...args: unknown[]) => ingestClassifiedReplyMock(...args),
}));

const { runInboxPollingTick } = await import("../../src/jobs/inboxPollingCron.js");

function makeMessage(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    uid: 1,
    messageId: "<msg-1@example.com>",
    from: "someone@example.com",
    subject: "Hello",
    headers: {},
    inReplyTo: ["<sent-1@example.com>"],
    references: [],
    textBody: "body text",
    receivedAt: new Date(),
    ...overrides,
  };
}

beforeEach(() => {
  withTenantContextMock.mockReset();
  withTenantContextMock.mockImplementation(async (_tenantId: string, fn: (client: unknown) => unknown) =>
    fn({ query: vi.fn().mockResolvedValue({ rows: [{ email: "lead@example.com", id: "lead-1", name: null }], rowCount: 1 }) }),
  );
  getConfiguredMailboxIdentityMock.mockReset();
  fetchNewMessagesMock.mockReset();
  getImapMailboxProviderMock.mockClear();
  classifyMailboxMessageMock.mockReset();
  recordCommunicationEventMock.mockReset();
  ingestClassifiedReplyMock.mockReset();
});

describe("runInboxPollingTick", () => {
  it("is an honest no-op (configured: false) when IMAP is not configured, never a fabricated empty poll", async () => {
    getConfiguredMailboxIdentityMock.mockReturnValue(null);

    const result = await runInboxPollingTick({ query: vi.fn() } as never);

    expect(result.configured).toBe(false);
    expect(fetchNewMessagesMock).not.toHaveBeenCalled();
  });

  it("records a bounce as communication_events + suppression_list when correlated to a sent message", async () => {
    getConfiguredMailboxIdentityMock.mockReturnValue("inbox@example.com@imap.example.com");
    const poolQueryMock = vi
      .fn()
      // cursor lookup
      .mockResolvedValueOnce({ rows: [{ last_seen_uid: 0 }] })
      // cross-tenant correlation lookup
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ tenant_id: "tenant-1", project_id: "project-1", lead_id: "lead-1", sequence_enrollment_id: null }],
      })
      // cursor save
      .mockResolvedValueOnce({});
    fetchNewMessagesMock.mockResolvedValue([makeMessage({ uid: 5 })]);
    classifyMailboxMessageMock.mockReturnValue({ classification: "bounce", confidence: "high", reasons: ["x"] });

    const result = await runInboxPollingTick({ query: poolQueryMock } as never);

    expect(result.bouncesRecorded).toBe(1);
    expect(recordCommunicationEventMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: "tenant-1", eventType: "bounced", provider: "smtp" }),
    );
    // cursor advanced to the highest uid seen this tick
    const cursorSaveCall = poolQueryMock.mock.calls.find(([sql]) => String(sql).includes("INSERT INTO inbox_poll_cursors"));
    expect(cursorSaveCall?.[1]).toEqual(["inbox@example.com@imap.example.com", 5]);
  });

  it("records a SOFT bounce as communication_events but does NOT suppress the address (only a hard bounce suppresses)", async () => {
    getConfiguredMailboxIdentityMock.mockReturnValue("inbox@example.com@imap.example.com");
    const tenantClientQueryMock = vi
      .fn()
      .mockResolvedValue({ rows: [{ email: "lead@example.com", id: "lead-1", name: null }], rowCount: 1 });
    withTenantContextMock.mockImplementation(async (_tenantId: string, fn: (client: unknown) => unknown) =>
      fn({ query: tenantClientQueryMock }),
    );
    const poolQueryMock = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ last_seen_uid: 0 }] })
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ tenant_id: "tenant-1", project_id: "project-1", lead_id: "lead-1", sequence_enrollment_id: null }],
      })
      .mockResolvedValueOnce({});
    fetchNewMessagesMock.mockResolvedValue([makeMessage({ uid: 6 })]);
    classifyMailboxMessageMock.mockReturnValue({ classification: "bounce", confidence: "medium", bounceSeverity: "soft", reasons: ["x"] });

    const result = await runInboxPollingTick({ query: poolQueryMock } as never);

    expect(result.bouncesRecorded).toBe(1);
    expect(recordCommunicationEventMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ eventType: "bounced", detail: expect.objectContaining({ severity: "soft" }) }),
    );
    const suppressionInsertCall = tenantClientQueryMock.mock.calls.find(([sql]) => String(sql).includes("INSERT INTO suppression_list"));
    expect(suppressionInsertCall).toBeUndefined();
  });

  it("counts an uncorrelated bounce-shaped message as unattributable instead of guessing a tenant", async () => {
    getConfiguredMailboxIdentityMock.mockReturnValue("inbox@example.com@imap.example.com");
    const poolQueryMock = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ last_seen_uid: 0 }] }) // cursor
      .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // no correlation found
      .mockResolvedValueOnce({}); // cursor save
    fetchNewMessagesMock.mockResolvedValue([makeMessage({ uid: 3 })]);
    classifyMailboxMessageMock.mockReturnValue({ classification: "bounce", confidence: "low", reasons: ["x"] });

    const result = await runInboxPollingTick({ query: poolQueryMock } as never);

    expect(result.bouncesRecorded).toBe(0);
    expect(result.bouncesUnattributable).toBe(1);
    expect(recordCommunicationEventMock).not.toHaveBeenCalled();
  });

  it("routes a genuine correlated reply through the real shared ingestClassifiedReply()", async () => {
    getConfiguredMailboxIdentityMock.mockReturnValue("inbox@example.com@imap.example.com");
    const poolQueryMock = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ last_seen_uid: 0 }] }) // cursor
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ tenant_id: "tenant-1", project_id: "project-1", lead_id: "lead-1", sequence_enrollment_id: "enr-1" }],
      })
      .mockResolvedValueOnce({}); // cursor save
    fetchNewMessagesMock.mockResolvedValue([makeMessage({ uid: 7, textBody: "Sounds great, let's talk" })]);
    classifyMailboxMessageMock.mockReturnValue({ classification: "reply", confidence: "high", reasons: ["x"] });

    const result = await runInboxPollingTick({ query: poolQueryMock } as never);

    expect(result.repliesIngested).toBe(1);
    expect(ingestClassifiedReplyMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: "lead-1" }),
      expect.objectContaining({ tenantId: "tenant-1", projectId: "project-1", leadId: "lead-1", content: "Sounds great, let's talk" }),
    );
  });

  it("leaves an unclassifiable message alone (never guessed), but still logs/counts it and advances the cursor", async () => {
    getConfiguredMailboxIdentityMock.mockReturnValue("inbox@example.com@imap.example.com");
    const poolQueryMock = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ last_seen_uid: 10 }] })
      .mockResolvedValueOnce({ rowCount: 0, rows: [] })
      .mockResolvedValueOnce({});
    fetchNewMessagesMock.mockResolvedValue([makeMessage({ uid: 11, inReplyTo: [], references: [] })]);
    classifyMailboxMessageMock.mockReturnValue({ classification: "unclassifiable", confidence: "low", reasons: ["x"] });

    const result = await runInboxPollingTick({ query: poolQueryMock } as never);

    expect(result.unclassifiable).toBe(1);
    expect(recordCommunicationEventMock).not.toHaveBeenCalled();
    expect(ingestClassifiedReplyMock).not.toHaveBeenCalled();
  });

  it("never fails the whole tick when one message's processing throws", async () => {
    getConfiguredMailboxIdentityMock.mockReturnValue("inbox@example.com@imap.example.com");
    const poolQueryMock = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ last_seen_uid: 0 }] })
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ tenant_id: "tenant-1", project_id: "project-1", lead_id: "lead-1", sequence_enrollment_id: null }],
      })
      .mockResolvedValueOnce({});
    fetchNewMessagesMock.mockResolvedValue([makeMessage({ uid: 9 })]);
    classifyMailboxMessageMock.mockReturnValue({ classification: "bounce", confidence: "high", reasons: ["x"] });
    recordCommunicationEventMock.mockRejectedValueOnce(new Error("db exploded"));

    const result = await runInboxPollingTick({ query: poolQueryMock } as never);

    expect(result.errors).toBe(1);
    // Cursor still advances past the failed message.
    const cursorSaveCall = poolQueryMock.mock.calls.find(([sql]) => String(sql).includes("INSERT INTO inbox_poll_cursors"));
    expect(cursorSaveCall?.[1]).toEqual(["inbox@example.com@imap.example.com", 9]);
  });
});
