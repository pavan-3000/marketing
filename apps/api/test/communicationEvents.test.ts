import { describe, it, expect, vi, beforeEach } from "vitest";

const { recordCommunicationEvent, findCommunicationEventByProviderMessageId } = await import(
  "../src/lib/communicationEvents.js"
);

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";
const LEAD_1 = "55555555-5555-5555-5555-555555555555";
const ENROLLMENT_1 = "66666666-6666-6666-6666-666666666666";

describe("recordCommunicationEvent", () => {
  it("inserts a real communication_events row with the idempotent ON CONFLICT clause", async () => {
    const queryMock = vi.fn().mockResolvedValue({ rowCount: 1, rows: [] });
    await recordCommunicationEvent(
      { query: queryMock },
      {
        tenantId: TENANT_A,
        projectId: PROJECT_1,
        leadId: LEAD_1,
        sequenceEnrollmentId: ENROLLMENT_1,
        channel: "email",
        eventType: "provider_accepted",
        provider: "smtp",
        providerMessageId: "abc123",
      },
    );

    expect(queryMock).toHaveBeenCalledTimes(1);
    const [sql, params] = queryMock.mock.calls[0];
    expect(sql).toContain("INSERT INTO communication_events");
    expect(sql).toContain("ON CONFLICT (tenant_id, provider, provider_message_id, event_type)");
    expect(params).toEqual([
      TENANT_A,
      PROJECT_1,
      LEAD_1,
      ENROLLMENT_1,
      "email",
      "provider_accepted",
      "smtp",
      "abc123",
      "{}",
      null,
    ]);
  });

  it("serializes a detail object and a null sequenceEnrollmentId/providerMessageId as null, never undefined", async () => {
    const queryMock = vi.fn().mockResolvedValue({ rowCount: 1, rows: [] });
    await recordCommunicationEvent(
      { query: queryMock },
      {
        tenantId: TENANT_A,
        projectId: PROJECT_1,
        leadId: LEAD_1,
        channel: "email",
        eventType: "failed",
        provider: "smtp",
        detail: { error: "SMTP connection refused" },
      },
    );

    const [, params] = queryMock.mock.calls[0];
    expect(params[3]).toBeNull(); // sequenceEnrollmentId
    expect(params[7]).toBeNull(); // providerMessageId
    expect(params[8]).toBe(JSON.stringify({ error: "SMTP connection refused" }));
  });
});

describe("findCommunicationEventByProviderMessageId", () => {
  it("returns the tenant/project/lead/enrollment of the 'provider_accepted' row for a known messageId", async () => {
    const queryMock = vi.fn().mockResolvedValue({
      rowCount: 1,
      rows: [{ tenant_id: TENANT_A, project_id: PROJECT_1, lead_id: LEAD_1, sequence_enrollment_id: ENROLLMENT_1 }],
    });

    const result = await findCommunicationEventByProviderMessageId({ query: queryMock }, "whatsapp_business", "wamid.abc123");

    expect(result).toEqual({
      tenantId: TENANT_A,
      projectId: PROJECT_1,
      leadId: LEAD_1,
      sequenceEnrollmentId: ENROLLMENT_1,
    });
    const [sql, params] = queryMock.mock.calls[0];
    expect(sql).toContain("event_type = 'provider_accepted'");
    expect(params).toEqual(["whatsapp_business", "wamid.abc123"]);
  });

  it("returns null for a messageId this environment never recorded — never guesses an association", async () => {
    const queryMock = vi.fn().mockResolvedValue({ rowCount: 0, rows: [] });
    const result = await findCommunicationEventByProviderMessageId({ query: queryMock }, "whatsapp_business", "unknown-id");
    expect(result).toBeNull();
  });
});
