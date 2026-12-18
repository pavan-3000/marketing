import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const queryMock = vi.fn();
const releaseMock = vi.fn();
const connectMock = vi.fn(async () => ({ query: queryMock, release: releaseMock }));

vi.mock("../src/db/pool.js", () => ({
  pool: { connect: connectMock },
}));

// Deterministic, environment-independent configured/not_configured states —
// this environment's own real .env may have real SMTP/WhatsApp credentials
// set (confirmed by direct investigation of this deployment), so these are
// mocked rather than relying on getEmailProvider()/getWhatsAppProviderForTenant()'s
// real env/credential resolution, same as competitors.test.ts mocking
// ssrfGuard.ts's real network behavior away.
class FakeNotConfiguredEmailProvider {}
class FakeConfiguredEmailProvider {}
const getEmailProviderMock = vi.fn();
vi.mock("../src/lib/emailProvider.js", () => ({
  getEmailProvider: (...args: unknown[]) => getEmailProviderMock(...args),
  NotConfiguredEmailProvider: FakeNotConfiguredEmailProvider,
}));

class FakeNotConfiguredWhatsAppProvider {}
class FakeConfiguredWhatsAppProvider {}
vi.mock("../src/lib/whatsAppProvider.js", () => ({
  NotConfiguredWhatsAppCloudApiProvider: FakeNotConfiguredWhatsAppProvider,
}));

const getWhatsAppProviderForTenantMock = vi.fn();
vi.mock("../src/lib/channelProviders.js", () => ({
  getWhatsAppProviderForTenant: (...args: unknown[]) => getWhatsAppProviderForTenantMock(...args),
}));

const { channelStatusRouter } = await import("../src/routes/channelStatus.js");
const { errorHandler } = await import("../src/middleware/errorHandler.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/tenants/:tenantId/projects/:projectId/channels/status", channelStatusRouter);
  app.use(errorHandler);
  return app;
}

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";
const USER_1 = "user-1";

beforeEach(() => {
  queryMock.mockReset();
  releaseMock.mockReset();
  connectMock.mockClear();
  getEmailProviderMock.mockReset();
  getWhatsAppProviderForTenantMock.mockReset();
});

function mockMembership(role = "owner") {
  return [
    undefined,
    undefined,
    { rowCount: 1, rows: [{ id: "m1", role, status: "active" }] },
  ];
}

function queueResponses(responses: unknown[]) {
  for (const r of responses) {
    queryMock.mockResolvedValueOnce(r);
  }
}

describe("GET /channels/status", () => {
  it("reports all three channels honestly when nothing is configured", async () => {
    const app = buildApp();
    getEmailProviderMock.mockReturnValue(new FakeNotConfiguredEmailProvider());
    getWhatsAppProviderForTenantMock.mockResolvedValue(new FakeNotConfiguredWhatsAppProvider());
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 0, rows: [] }, // no postiz integration row
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/channels/status`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.channels).toEqual([
      { channel: "email", configured: false, status: "not_configured", detail: expect.stringContaining("SMTP_HOST") },
      { channel: "whatsapp", configured: false, status: "not_configured", detail: expect.stringContaining("WhatsApp") },
      { channel: "social", configured: false, status: "not_connected", detail: expect.stringContaining("Postiz") },
    ]);
  });

  it("reports each channel as configured/connected when its own real resolution says so", async () => {
    const app = buildApp();
    getEmailProviderMock.mockReturnValue(new FakeConfiguredEmailProvider());
    getWhatsAppProviderForTenantMock.mockResolvedValue(new FakeConfiguredWhatsAppProvider());
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] },
      { rowCount: 1, rows: [{ status: "connected" }] },
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/channels/status`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.channels).toEqual([
      { channel: "email", configured: true, status: "configured", detail: null },
      { channel: "whatsapp", configured: true, status: "configured", detail: null },
      { channel: "social", configured: true, status: "connected", detail: null },
    ]);
  });

  it("passes tenantId/projectId through to getWhatsAppProviderForTenant, never a different tenant's", async () => {
    const app = buildApp();
    getEmailProviderMock.mockReturnValue(new FakeNotConfiguredEmailProvider());
    getWhatsAppProviderForTenantMock.mockResolvedValue(new FakeNotConfiguredWhatsAppProvider());
    queueResponses([...mockMembership(), { rowCount: 1, rows: [{}] }, { rowCount: 0, rows: [] }]);

    await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/channels/status`)
      .set("X-Dev-User-Id", USER_1);

    expect(getWhatsAppProviderForTenantMock).toHaveBeenCalledWith(expect.anything(), TENANT_A, PROJECT_1);
  });

  it("404s when the project doesn't belong to this tenant", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), { rowCount: 0, rows: [] }]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/channels/status`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(404);
  });
});
