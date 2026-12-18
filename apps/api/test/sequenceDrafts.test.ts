import { describe, it, expect, vi, beforeEach } from "vitest";
import type { PoolClient } from "pg";

/**
 * Tests for apps/api/src/lib/sequenceDrafts.ts — mocks lib/leadEvidence.js /
 * lib/draftMessage.js / lib/suppression.js directly (same convention as
 * test/sequences.test.ts) so these tests exercise only this module's own
 * orchestration (idempotency, real-row creation, honest refusal when no
 * evidence exists), never a real evidence-assembly algorithm.
 */

const loadLeadEvidenceMock = vi.fn();
vi.mock("../src/lib/leadEvidence.js", () => ({
  loadLeadEvidence: (...args: unknown[]) => loadLeadEvidenceMock(...args),
}));

const draftMessageMock = vi.fn();
vi.mock("../src/lib/draftMessage.js", () => ({
  draftMessage: (...args: unknown[]) => draftMessageMock(...args),
}));

const checkSendEligibilityMock = vi.fn();
vi.mock("../src/lib/suppression.js", () => ({
  checkSendEligibility: (...args: unknown[]) => checkSendEligibilityMock(...args),
}));

const generatePersonalizedDraftMock = vi.fn();
vi.mock("../src/lib/aiMessagePersonalization.js", () => ({
  generatePersonalizedDraft: (...args: unknown[]) => generatePersonalizedDraftMock(...args),
}));

const { prepareDraftForEnrollment } = await import("../src/lib/sequenceDrafts.js");

const TENANT_ID = "tenant-1";
const PROJECT_ID = "project-1";
const ENROLLMENT_ID = "enrollment-1";
const LEAD_ID = "lead-1";

function fakeClient() {
  const q = vi.fn();
  return { client: { query: q } as unknown as PoolClient, q };
}

beforeEach(() => {
  loadLeadEvidenceMock.mockReset();
  draftMessageMock.mockReset();
  checkSendEligibilityMock.mockReset();
  checkSendEligibilityMock.mockResolvedValue({ eligible: true, blockReasons: [] });
  generatePersonalizedDraftMock.mockReset();
  // Default: AI personalization not configured, so existing tests that
  // don't care about it exercise the deterministic draftMessage() fallback
  // exactly as before.
  generatePersonalizedDraftMock.mockResolvedValue({
    status: "not_configured",
    variants: null,
    messageType: null,
    angle: null,
    angleRationale: null,
    unsourcedClaims: [],
    providerName: null,
    modelUsed: null,
    message: "No LLM provider is configured.",
    usage: null,
  });
});

describe("prepareDraftForEnrollment", () => {
  it("creates a real message_drafts row + variants for all channels draftMessage returns, tagged with sequence_enrollment_id", async () => {
    const { client, q } = fakeClient();
    q.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: ENROLLMENT_ID, lead_id: LEAD_ID, sequence_id: "seq-1" }] }); // enrollment lookup
    q.mockResolvedValueOnce({ rowCount: 0, rows: [] }); // no existing draft
    q.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: LEAD_ID, name: "Jane", email: "jane@example.com" }] }); // lead
    loadLeadEvidenceMock.mockResolvedValueOnce({ summary: "Strong fit", facts: ["Matches ICP"] });
    draftMessageMock.mockReturnValueOnce({
      variants: [
        { channel: "email", subject: "Hi", body: "Email body" },
        { channel: "whatsapp", body: "WA body" },
      ],
      unsourcedClaims: [],
    });
    q.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: "draft-1" }] }); // INSERT message_drafts
    q.mockResolvedValueOnce(undefined); // INSERT variant 1
    q.mockResolvedValueOnce(undefined); // INSERT variant 2
    q.mockResolvedValueOnce(undefined); // INSERT audit_events

    const result = await prepareDraftForEnrollment(client, TENANT_ID, PROJECT_ID, ENROLLMENT_ID, "user-1");

    expect(result.alreadyExisted).toBe(false);
    expect(result.draftId).toBe("draft-1");
    expect(result.evidenceAutoAssembled).toBe(true);

    const insertDraftCall = q.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes("INSERT INTO message_drafts"));
    expect(insertDraftCall![1]).toEqual([TENANT_ID, PROJECT_ID, LEAD_ID, ENROLLMENT_ID, "Strong fit", "[]", "user-1"]);

    const variantInserts = q.mock.calls.filter(([sql]) => typeof sql === "string" && sql.includes("INSERT INTO message_draft_variants"));
    expect(variantInserts).toHaveLength(2);
  });

  it("is idempotent: returns the existing non-rejected draft instead of creating a second one", async () => {
    const { client, q } = fakeClient();
    q.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: ENROLLMENT_ID, lead_id: LEAD_ID, sequence_id: "seq-1" }] }); // enrollment lookup
    q.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: "existing-draft" }] }); // existing non-rejected draft found
    q.mockResolvedValueOnce({ rowCount: 1, rows: [{ email: "jane@example.com" }] }); // lead email lookup for eligibility

    const result = await prepareDraftForEnrollment(client, TENANT_ID, PROJECT_ID, ENROLLMENT_ID, "user-1");

    expect(result.alreadyExisted).toBe(true);
    expect(result.draftId).toBe("existing-draft");
    expect(loadLeadEvidenceMock).not.toHaveBeenCalled();
    expect(draftMessageMock).not.toHaveBeenCalled();
  });

  it("refuses (never fabricates) when the lead has no evidence yet for an evidence-grounded draft", async () => {
    const { client, q } = fakeClient();
    q.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: ENROLLMENT_ID, lead_id: LEAD_ID, sequence_id: "seq-1" }] }); // enrollment lookup
    q.mockResolvedValueOnce({ rowCount: 0, rows: [] }); // no existing draft
    q.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: LEAD_ID, name: "Jane", email: "jane@example.com" }] }); // lead
    loadLeadEvidenceMock.mockResolvedValueOnce(null);

    await expect(prepareDraftForEnrollment(client, TENANT_ID, PROJECT_ID, ENROLLMENT_ID, "user-1")).rejects.toThrow(
      /no lead score, buying signal, or ICP match/,
    );
    expect(draftMessageMock).not.toHaveBeenCalled();
  });

  it("uses the AI-personalized draft instead of the deterministic template when generatePersonalizedDraft returns status 'ok'", async () => {
    const { client, q } = fakeClient();
    q.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: ENROLLMENT_ID, lead_id: LEAD_ID, sequence_id: "seq-1" }] }); // enrollment lookup
    q.mockResolvedValueOnce({ rowCount: 0, rows: [] }); // no existing draft
    q.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: LEAD_ID, name: "Jane", email: "jane@example.com" }] }); // lead
    loadLeadEvidenceMock.mockResolvedValueOnce({ summary: "Strong fit", facts: ["Matches ICP"] });
    generatePersonalizedDraftMock.mockResolvedValueOnce({
      status: "ok",
      variants: [{ channel: "email", subject: "AI subject", body: "AI body" }],
      messageType: "first_contact",
      angle: "icp_fit",
      angleRationale: "Matches ICP",
      unsourcedClaims: [],
      providerName: "gemini",
      modelUsed: "gemini-2.5-flash-lite",
      message: null,
      usage: { inputTokens: 10, outputTokens: 10 },
    });
    q.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: "draft-1" }] }); // INSERT message_drafts
    q.mockResolvedValueOnce(undefined); // INSERT variant 1
    q.mockResolvedValueOnce(undefined); // INSERT audit_events

    const result = await prepareDraftForEnrollment(client, TENANT_ID, PROJECT_ID, ENROLLMENT_ID, "user-1");

    expect(result.generationMethod).toBe("ai_personalized");
    expect(draftMessageMock).not.toHaveBeenCalled();
    const variantInserts = q.mock.calls.filter(([sql]) => typeof sql === "string" && sql.includes("INSERT INTO message_draft_variants"));
    expect(variantInserts).toHaveLength(1);
    expect(variantInserts[0][1]).toContain("AI subject");
  });

  it("falls back to the deterministic template when generatePersonalizedDraft returns a non-ok status", async () => {
    const { client, q } = fakeClient();
    q.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: ENROLLMENT_ID, lead_id: LEAD_ID, sequence_id: "seq-1" }] }); // enrollment lookup
    q.mockResolvedValueOnce({ rowCount: 0, rows: [] }); // no existing draft
    q.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: LEAD_ID, name: "Jane", email: "jane@example.com" }] }); // lead
    loadLeadEvidenceMock.mockResolvedValueOnce({ summary: "Strong fit", facts: ["Matches ICP"] });
    generatePersonalizedDraftMock.mockResolvedValueOnce({
      status: "error",
      variants: null,
      messageType: null,
      angle: null,
      angleRationale: null,
      unsourcedClaims: [],
      providerName: "gemini",
      modelUsed: null,
      message: "The AI provider request failed.",
      usage: null,
    });
    draftMessageMock.mockReturnValueOnce({
      variants: [{ channel: "email", subject: "Template subject", body: "Template body" }],
      unsourcedClaims: [],
    });
    q.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: "draft-2" }] }); // INSERT message_drafts
    q.mockResolvedValueOnce(undefined); // INSERT variant 1
    q.mockResolvedValueOnce(undefined); // INSERT audit_events

    const result = await prepareDraftForEnrollment(client, TENANT_ID, PROJECT_ID, ENROLLMENT_ID, "user-1");

    expect(result.generationMethod).toBe("deterministic_template");
    expect(draftMessageMock).toHaveBeenCalledTimes(1);
  });

  it("404s when the enrollment does not belong to this project", async () => {
    const { client, q } = fakeClient();
    q.mockResolvedValueOnce({ rowCount: 0, rows: [] }); // enrollment lookup misses

    await expect(prepareDraftForEnrollment(client, TENANT_ID, PROJECT_ID, ENROLLMENT_ID, "user-1")).rejects.toThrow(/not found/i);
  });
});
