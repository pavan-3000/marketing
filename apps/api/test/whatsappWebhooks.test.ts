import { createHmac } from "node:crypto";
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

// Same mocked-pg-client pattern as chatwootWebhooks.test.ts / listmonkWebhooks.test.ts.
const queryMock = vi.fn();
const releaseMock = vi.fn();
const connectMock = vi.fn(async () => ({ query: queryMock, release: releaseMock }));

vi.mock("../src/db/pool.js", () => ({
  pool: { connect: connectMock },
}));

// Real env.ts (not a partial `vi.mock`) — set before import, same trap/fix
// documented in chatwootWebhooks.test.ts (a partial config/env.js mock
// breaks logger.ts's pino({ level: env.logLevel }) call).
const APP_SECRET = "test-app-secret";
const VERIFY_TOKEN = "test-verify-token";
process.env.WHATSAPP_BUSINESS_APP_SECRET = APP_SECRET;
process.env.WHATSAPP_BUSINESS_WEBHOOK_VERIFY_TOKEN = VERIFY_TOKEN;

const { whatsappWebhooksRouter } = await import("../src/routes/whatsappWebhooks.js");
const { errorHandler } = await import("../src/middleware/errorHandler.js");

function buildApp() {
  const app = express();
  // Mirrors app.ts's express.json({ verify }) exactly — the route verifies
  // its HMAC signature over req.rawBody.
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as express.Request).rawBody = buf;
      },
    }),
  );
  app.use("/api/v1/webhooks/whatsapp", whatsappWebhooksRouter);
  app.use(errorHandler);
  return app;
}

function sign(body: unknown, secret = APP_SECRET): string {
  const raw = JSON.stringify(body);
  return "sha256=" + createHmac("sha256", secret).update(raw).digest("hex");
}

function signedRequest(app: express.Express, body: Record<string, unknown>) {
  return request(app).post("/api/v1/webhooks/whatsapp").set("X-Hub-Signature-256", sign(body)).send(body);
}

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";
const LEAD_1 = "55555555-5555-5555-5555-555555555555";
const ENROLLMENT_1 = "66666666-6666-6666-6666-666666666666";
const PHONE_NUMBER_ID = "1234567890";

function statusPayload(statuses: Array<Record<string, unknown>>, phoneNumberId: string = PHONE_NUMBER_ID) {
  return {
    entry: [
      {
        changes: [
          {
            value: {
              metadata: { phone_number_id: phoneNumberId },
              statuses,
            },
          },
        ],
      },
    ],
  };
}

beforeEach(() => {
  queryMock.mockReset();
  releaseMock.mockReset();
  connectMock.mockClear();
});

describe("GET /api/v1/webhooks/whatsapp — Meta's subscription handshake", () => {
  it("echoes the challenge back for a correctly-verified subscription request", async () => {
    const app = buildApp();
    const res = await request(app)
      .get("/api/v1/webhooks/whatsapp")
      .query({ "hub.mode": "subscribe", "hub.verify_token": VERIFY_TOKEN, "hub.challenge": "echo-me" });

    expect(res.status).toBe(200);
    expect(res.text).toBe("echo-me");
  });

  it("rejects an incorrect verify token with 403", async () => {
    const app = buildApp();
    const res = await request(app)
      .get("/api/v1/webhooks/whatsapp")
      .query({ "hub.mode": "subscribe", "hub.verify_token": "wrong", "hub.challenge": "echo-me" });

    expect(res.status).toBe(403);
  });
});

describe("POST /api/v1/webhooks/whatsapp — signature auth", () => {
  it("rejects a request with no signature at all", async () => {
    const app = buildApp();
    const res = await request(app).post("/api/v1/webhooks/whatsapp").send(statusPayload([]));

    expect(res.status).toBe(401);
    expect(connectMock).not.toHaveBeenCalled();
  });

  it("rejects a tampered signature with 401", async () => {
    const app = buildApp();
    const res = await request(app)
      .post("/api/v1/webhooks/whatsapp")
      .set("X-Hub-Signature-256", "sha256=" + "0".repeat(64))
      .send(statusPayload([]));

    expect(res.status).toBe(401);
    expect(connectMock).not.toHaveBeenCalled();
  });
});

describe("POST /api/v1/webhooks/whatsapp — delivery-status processing", () => {
  it("accepts a signed delivery-status event, resolves the tenant by phone_number_id, and never re-records an already-recorded 'sent' status", async () => {
    const app = buildApp();
    queryMock
      .mockResolvedValueOnce(undefined) // BEGIN
      .mockResolvedValueOnce(undefined) // set_config lookup_whatsapp_phone_number_id
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ tenant_id: TENANT_A }] }) // integrations lookup
      .mockResolvedValueOnce(undefined) // set_config current_tenant_id
      .mockResolvedValueOnce(undefined) // COMMIT (no 'sent' status to correlate — skipped before any lookup)
      .mockResolvedValueOnce(undefined); // release (not a query, included defensively)

    const res = await signedRequest(
      app,
      statusPayload([{ id: "wamid.abc123", status: "sent", timestamp: "1700000000", recipient_id: "15551234567" }]),
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true, processed: 0 });
    // 'sent' is already recorded synchronously by advanceSequences.ts at
    // send time — the webhook never re-records it, and never even attempts
    // a communication_events lookup for it.
    const lookupCalls = queryMock.mock.calls.filter(
      ([sql]) => typeof sql === "string" && sql.includes("FROM communication_events"),
    );
    expect(lookupCalls).toHaveLength(0);
  });

  it("records a real 'delivered' event correlated to the send's provider_message_id", async () => {
    const app = buildApp();
    queryMock
      .mockResolvedValueOnce(undefined) // BEGIN
      .mockResolvedValueOnce(undefined) // set_config lookup_whatsapp_phone_number_id
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ tenant_id: TENANT_A }] }) // integrations lookup
      .mockResolvedValueOnce(undefined) // set_config current_tenant_id
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ tenant_id: TENANT_A, project_id: PROJECT_1, lead_id: LEAD_1, sequence_enrollment_id: ENROLLMENT_1 }],
      }) // findCommunicationEventByProviderMessageId
      .mockResolvedValueOnce({ rowCount: 1, rows: [] }) // INSERT communication_events (delivered)
      .mockResolvedValueOnce(undefined); // COMMIT

    const res = await signedRequest(
      app,
      statusPayload([{ id: "wamid.abc123", status: "delivered", timestamp: "1700000000", recipient_id: "15551234567" }]),
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true, processed: 1 });

    const insertCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO communication_events"),
    );
    expect(insertCall).toBeDefined();
    expect(insertCall![1]).toEqual(
      expect.arrayContaining([TENANT_A, PROJECT_1, LEAD_1, ENROLLMENT_1, "whatsapp", "delivered", "whatsapp_business", "wamid.abc123"]),
    );
  });

  it("maps a 'read' status to the 'opened' event type", async () => {
    const app = buildApp();
    queryMock
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ tenant_id: TENANT_A }] })
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ tenant_id: TENANT_A, project_id: PROJECT_1, lead_id: LEAD_1, sequence_enrollment_id: null }],
      })
      .mockResolvedValueOnce({ rowCount: 1, rows: [] })
      .mockResolvedValueOnce(undefined);

    const res = await signedRequest(app, statusPayload([{ id: "wamid.abc123", status: "read", timestamp: "1700000000" }]));

    expect(res.status).toBe(200);
    const insertCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO communication_events"),
    );
    expect(insertCall![1]).toEqual(expect.arrayContaining(["opened"]));
  });

  it("returns 200 with processed: 0 for an unrecognized phone_number_id — never guesses a tenant", async () => {
    const app = buildApp();
    queryMock
      .mockResolvedValueOnce(undefined) // BEGIN
      .mockResolvedValueOnce(undefined) // set_config lookup_whatsapp_phone_number_id
      .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // integrations lookup: none
      .mockResolvedValueOnce(undefined); // ROLLBACK

    const res = await signedRequest(
      app,
      statusPayload([{ id: "wamid.abc123", status: "delivered", timestamp: "1700000000" }], "unknown-phone-id"),
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true, processed: 0, reason: "unknown_phone_number_id" });
  });

  it("skips a message id this environment never recorded a 'provider_accepted' row for, rather than guessing an association", async () => {
    const app = buildApp();
    queryMock
      .mockResolvedValueOnce(undefined) // BEGIN
      .mockResolvedValueOnce(undefined) // set_config lookup_whatsapp_phone_number_id
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ tenant_id: TENANT_A }] }) // integrations lookup
      .mockResolvedValueOnce(undefined) // set_config current_tenant_id
      .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // findCommunicationEventByProviderMessageId: none
      .mockResolvedValueOnce(undefined); // COMMIT

    const res = await signedRequest(
      app,
      statusPayload([{ id: "wamid.never-sent", status: "delivered", timestamp: "1700000000" }]),
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true, processed: 0 });
  });
});
