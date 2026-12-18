import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const queryMock = vi.fn();
const releaseMock = vi.fn();
const connectMock = vi.fn(async () => ({ query: queryMock, release: releaseMock }));

vi.mock("../src/db/pool.js", () => ({
  pool: { connect: connectMock },
}));

const { publicAnalyticsRouter } = await import("../src/routes/publicAnalytics.js");
const { errorHandler } = await import("../src/middleware/errorHandler.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/public", publicAnalyticsRouter);
  app.use(errorHandler);
  return app;
}

const ALLOWED_ORIGIN = "https://customer-site.example";

beforeEach(() => {
  queryMock.mockReset();
  releaseMock.mockReset();
  connectMock.mockClear();
});

// Analytics authorization is derived from the project's own saved
// project_profiles.website_url (host-matched against the request's Origin),
// NOT from projects.allowed_origins/public_widget_enabled (those stay
// scoped to the separate lead-capture widget — see publicAnalytics.ts's
// resolveProject doc comment for the full reasoning).
function resolvedProjectRow(websiteUrl: string | null = ALLOWED_ORIGIN) {
  return {
    rowCount: 1,
    rows: [
      {
        id: "project-1",
        tenant_id: "tenant-1",
        website_url: websiteUrl,
      },
    ],
  };
}

describe("POST /api/v1/public/projects/:projectPublicKey/analytics/collect", () => {
  it("rejects an unknown project public key with 404 and never writes any tracking rows", async () => {
    queryMock
      .mockResolvedValueOnce(undefined) // BEGIN
      .mockResolvedValueOnce(undefined) // set_config lookup key
      .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // project lookup: none found
      .mockResolvedValueOnce(undefined); // ROLLBACK

    const app = buildApp();
    const res = await request(app)
      .post("/api/v1/public/projects/pk_totally_unknown_key_xxxxx/analytics/collect")
      .set("Origin", ALLOWED_ORIGIN)
      .send({
        type: "pageview",
        visitorId: "visitor_aaaaaaaaaaaa",
        sessionId: "session_aaaaaaaaaaaa",
        url: "https://customer-site.example/",
      });

    expect(res.status).toBe(404);
    expect(queryMock).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO site_pageviews"), expect.anything());
  });

  it("rejects a request from a non-allowlisted origin, even with a valid key", async () => {
    queryMock
      .mockResolvedValueOnce(undefined) // BEGIN
      .mockResolvedValueOnce(undefined) // set_config lookup key
      .mockResolvedValueOnce(resolvedProjectRow())
      .mockResolvedValueOnce(undefined); // ROLLBACK

    const app = buildApp();
    const res = await request(app)
      .post("/api/v1/public/projects/pk_valid_key_but_bad_origin/analytics/collect")
      .set("Origin", "https://evil-site.example")
      .send({
        type: "pageview",
        visitorId: "visitor_aaaaaaaaaaaa",
        sessionId: "session_aaaaaaaaaaaa",
      });

    expect(res.status).toBe(403);
  });

  it("rejects every origin when the project has no saved website_url yet — nothing is auto-authorized before Stage 3's Connect-website step completes", async () => {
    queryMock
      .mockResolvedValueOnce(undefined) // BEGIN
      .mockResolvedValueOnce(undefined) // set_config lookup key
      .mockResolvedValueOnce(resolvedProjectRow(null))
      .mockResolvedValueOnce(undefined); // ROLLBACK

    const app = buildApp();
    const res = await request(app)
      .post("/api/v1/public/projects/pk_no_website_saved/analytics/collect")
      .set("Origin", ALLOWED_ORIGIN)
      .send({ type: "pageview", visitorId: "visitor_aaaaaaaaaaaa", sessionId: "session_aaaaaaaaaaaa" });

    expect(res.status).toBe(403);
  });

  it("tolerates a www./non-www. mismatch between the saved website_url and the real Origin header", async () => {
    queryMock
      .mockResolvedValueOnce(undefined) // BEGIN
      .mockResolvedValueOnce(undefined) // set_config lookup key
      .mockResolvedValueOnce(resolvedProjectRow("https://www.customer-site.example"))
      .mockResolvedValueOnce(undefined) // set_config current_tenant_id
      .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // tracking-config lookup: no row -> honest defaults
      .mockResolvedValueOnce(undefined) // INSERT site_visitors
      .mockResolvedValueOnce(undefined) // INSERT site_sessions
      .mockResolvedValueOnce(undefined) // INSERT site_pageviews
      .mockResolvedValueOnce(undefined); // COMMIT

    const app = buildApp();
    const res = await request(app)
      .post("/api/v1/public/projects/pk_www_tolerant/analytics/collect")
      .set("Origin", ALLOWED_ORIGIN) // no "www." prefix, unlike the saved website_url above
      .send({ type: "pageview", visitorId: "visitor_aaaaaaaaaaaa", sessionId: "session_aaaaaaaaaaaa" });

    expect(res.status).toBe(201);
  });

  it("accepts a valid pageview beacon and writes visitor + session + pageview rows", async () => {
    queryMock
      .mockResolvedValueOnce(undefined) // BEGIN
      .mockResolvedValueOnce(undefined) // set_config lookup key
      .mockResolvedValueOnce(resolvedProjectRow())
      .mockResolvedValueOnce(undefined) // set_config current_tenant_id
      .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // tracking-config lookup: no row -> honest defaults
      .mockResolvedValueOnce(undefined) // INSERT site_visitors
      .mockResolvedValueOnce(undefined) // INSERT site_sessions
      .mockResolvedValueOnce(undefined) // INSERT site_pageviews
      .mockResolvedValueOnce(undefined); // COMMIT

    const app = buildApp();
    const res = await request(app)
      .post("/api/v1/public/projects/pk_valid/analytics/collect")
      .set("Origin", ALLOWED_ORIGIN)
      .set("User-Agent", "Mozilla/5.0 (real browser)")
      .send({
        type: "pageview",
        visitorId: "visitor_aaaaaaaaaaaa",
        sessionId: "session_aaaaaaaaaaaa",
        url: "https://customer-site.example/pricing?utm_source=newsletter",
        referrer: "https://google.com/",
        utmSource: "newsletter",
      });

    expect(res.status).toBe(201);
    expect(res.body).toEqual({ tracked: true });

    expect(queryMock).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO site_visitors"), expect.anything());
    expect(queryMock).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO site_sessions"), expect.anything());
    const pageviewCall = queryMock.mock.calls.find((call) => typeof call[0] === "string" && call[0].includes("INSERT INTO site_pageviews"));
    expect(pageviewCall).toBeDefined();
    expect(pageviewCall![1]).toContain("session_aaaaaaaaaaaa");
  });

  it("includes the client-supplied eventId as an ON CONFLICT idempotency key on the site_pageviews insert, when the beacon sends one", async () => {
    queryMock
      .mockResolvedValueOnce(undefined) // BEGIN
      .mockResolvedValueOnce(undefined) // set_config lookup key
      .mockResolvedValueOnce(resolvedProjectRow())
      .mockResolvedValueOnce(undefined) // set_config current_tenant_id
      .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // tracking-config lookup
      .mockResolvedValueOnce(undefined) // INSERT site_visitors
      .mockResolvedValueOnce(undefined) // INSERT site_sessions
      .mockResolvedValueOnce(undefined) // INSERT site_pageviews (ON CONFLICT DO NOTHING)
      .mockResolvedValueOnce(undefined); // COMMIT

    const app = buildApp();
    const res = await request(app)
      .post("/api/v1/public/projects/pk_valid/analytics/collect")
      .set("Origin", ALLOWED_ORIGIN)
      .send({
        type: "pageview",
        visitorId: "visitor_aaaaaaaaaaaa",
        sessionId: "session_aaaaaaaaaaaa",
        eventId: "event_bbbbbbbbbbbb",
      });

    expect(res.status).toBe(201);
    const pageviewCall = queryMock.mock.calls.find((call) => typeof call[0] === "string" && call[0].includes("INSERT INTO site_pageviews"));
    expect(pageviewCall).toBeDefined();
    expect(pageviewCall![0]).toContain("ON CONFLICT");
    expect(pageviewCall![1]).toContain("event_bbbbbbbbbbbb");
  });

  it("still accepts a pageview beacon with no eventId at all (older cached snippet), inserting with a null idempotency key", async () => {
    queryMock
      .mockResolvedValueOnce(undefined) // BEGIN
      .mockResolvedValueOnce(undefined) // set_config lookup key
      .mockResolvedValueOnce(resolvedProjectRow())
      .mockResolvedValueOnce(undefined) // set_config current_tenant_id
      .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // tracking-config lookup
      .mockResolvedValueOnce(undefined) // INSERT site_visitors
      .mockResolvedValueOnce(undefined) // INSERT site_sessions
      .mockResolvedValueOnce(undefined) // INSERT site_pageviews
      .mockResolvedValueOnce(undefined); // COMMIT

    const app = buildApp();
    const res = await request(app)
      .post("/api/v1/public/projects/pk_valid/analytics/collect")
      .set("Origin", ALLOWED_ORIGIN)
      .send({ type: "pageview", visitorId: "visitor_aaaaaaaaaaaa", sessionId: "session_aaaaaaaaaaaa" });

    expect(res.status).toBe(201);
    const pageviewCall = queryMock.mock.calls.find((call) => typeof call[0] === "string" && call[0].includes("INSERT INTO site_pageviews"));
    expect(pageviewCall![1]).toContain(null);
  });

  it("marks a known crawler User-Agent's session as a bot (still stored, never dropped)", async () => {
    queryMock
      .mockResolvedValueOnce(undefined) // BEGIN
      .mockResolvedValueOnce(undefined) // set_config lookup key
      .mockResolvedValueOnce(resolvedProjectRow())
      .mockResolvedValueOnce(undefined) // set_config current_tenant_id
      .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // tracking-config lookup: no row -> honest defaults
      .mockResolvedValueOnce(undefined) // INSERT site_visitors
      .mockResolvedValueOnce(undefined) // INSERT site_sessions
      .mockResolvedValueOnce(undefined) // INSERT site_pageviews
      .mockResolvedValueOnce(undefined); // COMMIT

    const app = buildApp();
    const res = await request(app)
      .post("/api/v1/public/projects/pk_valid/analytics/collect")
      .set("Origin", ALLOWED_ORIGIN)
      .set("User-Agent", "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)")
      .send({
        type: "pageview",
        visitorId: "visitor_bbbbbbbbbbbb",
        sessionId: "session_bbbbbbbbbbbb",
        url: "https://customer-site.example/",
      });

    expect(res.status).toBe(201);
    const sessionCall = queryMock.mock.calls.find((call) => typeof call[0] === "string" && call[0].includes("INSERT INTO site_sessions"));
    expect(sessionCall).toBeDefined();
    // is_bot is bound somewhere among the trailing params (now followed by
    // device_type/browser/os) — check presence rather than a fixed index.
    expect(sessionCall![1]).toContain(true);
  });

  it("accepts a custom event beacon and writes a site_events row", async () => {
    queryMock
      .mockResolvedValueOnce(undefined) // BEGIN
      .mockResolvedValueOnce(undefined) // set_config lookup key
      .mockResolvedValueOnce(resolvedProjectRow())
      .mockResolvedValueOnce(undefined) // set_config current_tenant_id
      .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // tracking-config lookup: no row -> honest defaults
      .mockResolvedValueOnce(undefined) // INSERT site_visitors
      .mockResolvedValueOnce(undefined) // INSERT site_sessions
      .mockResolvedValueOnce(undefined) // INSERT site_events
      .mockResolvedValueOnce(undefined); // COMMIT

    const app = buildApp();
    const res = await request(app)
      .post("/api/v1/public/projects/pk_valid/analytics/collect")
      .set("Origin", ALLOWED_ORIGIN)
      .send({
        type: "event",
        visitorId: "visitor_cccccccccccc",
        sessionId: "session_cccccccccccc",
        eventName: "form_submitted",
        properties: { formId: "contact" },
      });

    expect(res.status).toBe(201);
    const eventCall = queryMock.mock.calls.find((call) => typeof call[0] === "string" && call[0].includes("INSERT INTO site_events"));
    expect(eventCall).toBeDefined();
    expect(eventCall![1]).toContain("form_submitted");
  });

  it("redacts sensitive-looking property keys before writing site_events.properties (privacy gate)", async () => {
    queryMock
      .mockResolvedValueOnce(undefined) // BEGIN
      .mockResolvedValueOnce(undefined) // set_config lookup key
      .mockResolvedValueOnce(resolvedProjectRow())
      .mockResolvedValueOnce(undefined) // set_config current_tenant_id
      .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // tracking-config lookup: no row -> honest defaults
      .mockResolvedValueOnce(undefined) // INSERT site_visitors
      .mockResolvedValueOnce(undefined) // INSERT site_sessions
      .mockResolvedValueOnce(undefined) // INSERT site_events
      .mockResolvedValueOnce(undefined); // COMMIT

    const app = buildApp();
    const res = await request(app)
      .post("/api/v1/public/projects/pk_valid/analytics/collect")
      .set("Origin", ALLOWED_ORIGIN)
      .send({
        type: "event",
        visitorId: "visitor_dddddddddddd",
        sessionId: "session_dddddddddddd",
        eventName: "newsletter_signup",
        properties: { formId: "newsletter", password: "hunter2", creditCardNumber: "4111111111111111", plan: "pro" },
      });

    expect(res.status).toBe(201);
    const eventCall = queryMock.mock.calls.find((call) => typeof call[0] === "string" && call[0].includes("INSERT INTO site_events"));
    expect(eventCall).toBeDefined();
    const storedProperties = JSON.parse(eventCall![1][4] as string);
    expect(storedProperties.password).toBe("[redacted]");
    expect(storedProperties.creditCardNumber).toBe("[redacted]");
    // Non-sensitive keys pass through untouched.
    expect(storedProperties.formId).toBe("newsletter");
    expect(storedProperties.plan).toBe("pro");
  });

  it("persists device/browser/os parsed from the real User-Agent header on the new site_sessions columns", async () => {
    queryMock
      .mockResolvedValueOnce(undefined) // BEGIN
      .mockResolvedValueOnce(undefined) // set_config lookup key
      .mockResolvedValueOnce(resolvedProjectRow())
      .mockResolvedValueOnce(undefined) // set_config current_tenant_id
      .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // tracking-config lookup: no row -> honest defaults
      .mockResolvedValueOnce(undefined) // INSERT site_visitors
      .mockResolvedValueOnce(undefined) // INSERT site_sessions
      .mockResolvedValueOnce(undefined) // INSERT site_pageviews
      .mockResolvedValueOnce(undefined); // COMMIT

    const app = buildApp();
    const res = await request(app)
      .post("/api/v1/public/projects/pk_valid/analytics/collect")
      .set("Origin", ALLOWED_ORIGIN)
      .set(
        "User-Agent",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36",
      )
      .send({
        type: "pageview",
        visitorId: "visitor_iiiiiiiiiiii",
        sessionId: "session_iiiiiiiiiiii",
        url: "https://customer-site.example/",
      });

    expect(res.status).toBe(201);
    const sessionCall = queryMock.mock.calls.find(
      (call) => typeof call[0] === "string" && call[0].includes("INSERT INTO site_sessions"),
    );
    expect(sessionCall).toBeDefined();
    expect(sessionCall![0]).toContain("device_type");
    // device_type, browser, os are the last 3 bound parameters, in that order.
    const params = sessionCall![1];
    expect(params.slice(-3)).toEqual(["desktop", "chrome", "windows"]);
  });

  describe("per-project tracking-consent config (website_tracking_configs)", () => {
    it("drops the event (201, tracked: false) and writes nothing when tracking_enabled is false", async () => {
      queryMock
        .mockResolvedValueOnce(undefined) // BEGIN
        .mockResolvedValueOnce(undefined) // set_config lookup key
        .mockResolvedValueOnce(resolvedProjectRow())
        .mockResolvedValueOnce(undefined) // set_config current_tenant_id
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ tracking_enabled: false, respect_dnt: true }] }) // tracking-config
        .mockResolvedValueOnce(undefined); // ROLLBACK

      const app = buildApp();
      const res = await request(app)
        .post("/api/v1/public/projects/pk_valid/analytics/collect")
        .set("Origin", ALLOWED_ORIGIN)
        .send({
          type: "pageview",
          visitorId: "visitor_jjjjjjjjjjjj",
          sessionId: "session_jjjjjjjjjjjj",
          url: "https://customer-site.example/",
        });

      expect(res.status).toBe(201);
      expect(res.body).toEqual({ tracked: false });
      expect(queryMock).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO site_visitors"), expect.anything());
      expect(queryMock).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO site_sessions"), expect.anything());
      expect(queryMock).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO site_pageviews"), expect.anything());
    });

    it("drops the event when respect_dnt is true and the request carries a real DNT: 1 header", async () => {
      queryMock
        .mockResolvedValueOnce(undefined) // BEGIN
        .mockResolvedValueOnce(undefined) // set_config lookup key
        .mockResolvedValueOnce(resolvedProjectRow())
        .mockResolvedValueOnce(undefined) // set_config current_tenant_id
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ tracking_enabled: true, respect_dnt: true }] }) // tracking-config
        .mockResolvedValueOnce(undefined); // ROLLBACK

      const app = buildApp();
      const res = await request(app)
        .post("/api/v1/public/projects/pk_valid/analytics/collect")
        .set("Origin", ALLOWED_ORIGIN)
        .set("DNT", "1")
        .send({
          type: "pageview",
          visitorId: "visitor_kkkkkkkkkkkk",
          sessionId: "session_kkkkkkkkkkkk",
          url: "https://customer-site.example/",
        });

      expect(res.status).toBe(201);
      expect(res.body).toEqual({ tracked: false });
      expect(queryMock).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO site_sessions"), expect.anything());
    });

    it("still tracks a DNT request when respect_dnt is explicitly false for this project", async () => {
      queryMock
        .mockResolvedValueOnce(undefined) // BEGIN
        .mockResolvedValueOnce(undefined) // set_config lookup key
        .mockResolvedValueOnce(resolvedProjectRow())
        .mockResolvedValueOnce(undefined) // set_config current_tenant_id
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ tracking_enabled: true, respect_dnt: false }] }) // tracking-config
        .mockResolvedValueOnce(undefined) // INSERT site_visitors
        .mockResolvedValueOnce(undefined) // INSERT site_sessions
        .mockResolvedValueOnce(undefined) // INSERT site_pageviews
        .mockResolvedValueOnce(undefined); // COMMIT

      const app = buildApp();
      const res = await request(app)
        .post("/api/v1/public/projects/pk_valid/analytics/collect")
        .set("Origin", ALLOWED_ORIGIN)
        .set("DNT", "1")
        .send({
          type: "pageview",
          visitorId: "visitor_llllllllllll",
          sessionId: "session_llllllllllll",
          url: "https://customer-site.example/",
        });

      expect(res.status).toBe(201);
      expect(res.body).toEqual({ tracked: true });
      expect(queryMock).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO site_sessions"), expect.anything());
    });
  });

  describe("server-initiated diagnostic ping (Growth Journey Stage 3 Test Connection)", () => {
    it("accepts the reserved diagnostic event name and writes ZERO tracking rows", async () => {
      queryMock
        .mockResolvedValueOnce(undefined) // BEGIN
        .mockResolvedValueOnce(undefined) // set_config lookup key
        .mockResolvedValueOnce(resolvedProjectRow())
        .mockResolvedValueOnce(undefined) // set_config current_tenant_id
        .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // tracking-config lookup: no row -> honest defaults
        .mockResolvedValueOnce(undefined); // ROLLBACK

      const app = buildApp();
      const res = await request(app)
        .post("/api/v1/public/projects/pk_valid/analytics/collect")
        .set("Origin", ALLOWED_ORIGIN)
        .send({
          type: "event",
          visitorId: "diag_aaaaaaaaaaaa",
          sessionId: "diag_aaaaaaaaaaaa",
          eventName: "__devlaunch_connection_test__",
        });

      expect(res.status).toBe(201);
      expect(res.body).toEqual({ tracked: true, diagnostic: true });
      expect(queryMock).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO site_visitors"), expect.anything());
      expect(queryMock).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO site_sessions"), expect.anything());
      expect(queryMock).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO site_events"), expect.anything());
    });

    it("still enforces the real origin/key checks for the diagnostic event — a disallowed origin is rejected the same way", async () => {
      queryMock
        .mockResolvedValueOnce(undefined) // BEGIN
        .mockResolvedValueOnce(undefined) // set_config lookup key
        .mockResolvedValueOnce(resolvedProjectRow())
        .mockResolvedValueOnce(undefined); // ROLLBACK

      const app = buildApp();
      const res = await request(app)
        .post("/api/v1/public/projects/pk_valid/analytics/collect")
        .set("Origin", "https://evil-site.example")
        .send({
          type: "event",
          visitorId: "diag_bbbbbbbbbbbb",
          sessionId: "diag_bbbbbbbbbbbb",
          eventName: "__devlaunch_connection_test__",
        });

      expect(res.status).toBe(403);
    });

    it("honestly reports tracked:false (never fabricated success) when tracking is disabled for this project", async () => {
      queryMock
        .mockResolvedValueOnce(undefined) // BEGIN
        .mockResolvedValueOnce(undefined) // set_config lookup key
        .mockResolvedValueOnce(resolvedProjectRow())
        .mockResolvedValueOnce(undefined) // set_config current_tenant_id
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ tracking_enabled: false, respect_dnt: true }] }) // tracking-config
        .mockResolvedValueOnce(undefined); // ROLLBACK

      const app = buildApp();
      const res = await request(app)
        .post("/api/v1/public/projects/pk_valid/analytics/collect")
        .set("Origin", ALLOWED_ORIGIN)
        .send({
          type: "event",
          visitorId: "diag_cccccccccccc",
          sessionId: "diag_cccccccccccc",
          eventName: "__devlaunch_connection_test__",
        });

      expect(res.status).toBe(201);
      expect(res.body).toEqual({ tracked: false });
    });
  });

  it("rejects an 'event' beacon missing eventName with 400", async () => {
    const app = buildApp();
    const res = await request(app)
      .post("/api/v1/public/projects/pk_valid/analytics/collect")
      .set("Origin", ALLOWED_ORIGIN)
      .send({
        type: "event",
        visitorId: "visitor_dddddddddddd",
        sessionId: "session_dddddddddddd",
      });

    expect(res.status).toBe(400);
  });

  describe("form_submit/conversion -> real CRM lead", () => {
    function sessionRow(overrides: Record<string, unknown> = {}) {
      return {
        rowCount: 1,
        rows: [
          {
            referrer: "https://google.com/",
            landing_url: "https://customer-site.example/pricing",
            utm_source: "newsletter",
            utm_medium: "email",
            utm_campaign: "spring-launch",
            utm_term: null,
            utm_content: null,
            ...overrides,
          },
        ],
      };
    }

    it("creates exactly one real lead, correctly sourced/UTM-tagged/visitor-linked, for a form_submit with a real email", async () => {
      queryMock
        .mockResolvedValueOnce(undefined) // BEGIN
        .mockResolvedValueOnce(undefined) // set_config lookup key
        .mockResolvedValueOnce(resolvedProjectRow())
        .mockResolvedValueOnce(undefined) // set_config current_tenant_id
        .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // tracking-config lookup: no row -> honest defaults
        .mockResolvedValueOnce(undefined) // INSERT site_visitors
        .mockResolvedValueOnce(undefined) // INSERT site_sessions (ON CONFLICT DO NOTHING)
        .mockResolvedValueOnce(undefined) // INSERT site_events
        .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // dedup SELECT leads: none found
        .mockResolvedValueOnce(sessionRow()) // SELECT site_sessions (authoritative UTM/referrer/landing_url)
        .mockResolvedValueOnce({ rows: [{ id: "lead-1", created_at: "2026-01-01T00:00:00.000Z" }] }) // INSERT leads
        .mockResolvedValueOnce(undefined) // INSERT audit_events
        .mockResolvedValueOnce(undefined) // INSERT usage_events (lead_captured)
        .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // notifyTenantOwnersAndAdmins: no owners/admins
        .mockResolvedValueOnce(undefined) // UPDATE leads (recordLeadVisitorCorrelation)
        .mockResolvedValueOnce(undefined); // COMMIT

      const app = buildApp();
      const res = await request(app)
        .post("/api/v1/public/projects/pk_valid/analytics/collect")
        .set("Origin", ALLOWED_ORIGIN)
        .send({
          type: "event",
          visitorId: "visitor_eeeeeeeeeeee",
          sessionId: "session_eeeeeeeeeeee",
          eventName: "form_submit",
          properties: { formId: "contact" },
          contact: { email: "real.visitor@example.com", name: "Real Visitor", phone: "+1-555-0100" },
        });

      expect(res.status).toBe(201);

      const insertLeadCall = queryMock.mock.calls.find(
        ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO leads"),
      );
      expect(insertLeadCall).toBeDefined();
      // Only one lead insert happened for this single submission.
      expect(queryMock.mock.calls.filter(([sql]) => typeof sql === "string" && sql.includes("INSERT INTO leads")).length).toBe(1);

      const auditCall = queryMock.mock.calls.find(
        ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO audit_events"),
      );
      const auditMetadata = JSON.parse(auditCall![1][2]);
      expect(auditMetadata.source).toBe("website_tracker");

      const correlationCall = queryMock.mock.calls.find(
        ([sql]) => typeof sql === "string" && sql.includes("UPDATE leads SET visitor_id"),
      );
      expect(correlationCall).toBeDefined();
      expect(correlationCall![1]).toEqual(["visitor_eeeeeeeeeeee", "session_eeeeeeeeeeee", "lead-1", "tenant-1"]);
    });

    it("creates no lead for a form_submit with no email (unchanged analytics-only behavior)", async () => {
      queryMock
        .mockResolvedValueOnce(undefined) // BEGIN
        .mockResolvedValueOnce(undefined) // set_config lookup key
        .mockResolvedValueOnce(resolvedProjectRow())
        .mockResolvedValueOnce(undefined) // set_config current_tenant_id
        .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // tracking-config lookup: no row -> honest defaults
        .mockResolvedValueOnce(undefined) // INSERT site_visitors
        .mockResolvedValueOnce(undefined) // INSERT site_sessions
        .mockResolvedValueOnce(undefined) // INSERT site_events
        .mockResolvedValueOnce(undefined); // COMMIT

      const app = buildApp();
      const res = await request(app)
        .post("/api/v1/public/projects/pk_valid/analytics/collect")
        .set("Origin", ALLOWED_ORIGIN)
        .send({
          type: "event",
          visitorId: "visitor_ffffffffffff",
          sessionId: "session_ffffffffffff",
          eventName: "form_submit",
          properties: { formId: "newsletter" },
          // No `contact` at all — the common case for an arbitrary
          // third-party form_submit beacon.
        });

      expect(res.status).toBe(201);
      expect(queryMock).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO leads"), expect.anything());
    });

    it("does not create a second lead for a duplicate resubmission (same session + email)", async () => {
      queryMock
        .mockResolvedValueOnce(undefined) // BEGIN
        .mockResolvedValueOnce(undefined) // set_config lookup key
        .mockResolvedValueOnce(resolvedProjectRow())
        .mockResolvedValueOnce(undefined) // set_config current_tenant_id
        .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // tracking-config lookup: no row -> honest defaults
        .mockResolvedValueOnce(undefined) // INSERT site_visitors
        .mockResolvedValueOnce(undefined) // INSERT site_sessions
        .mockResolvedValueOnce(undefined) // INSERT site_events
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: "lead-existing" }] }) // dedup SELECT: already exists
        .mockResolvedValueOnce(undefined); // COMMIT

      const app = buildApp();
      const res = await request(app)
        .post("/api/v1/public/projects/pk_valid/analytics/collect")
        .set("Origin", ALLOWED_ORIGIN)
        .send({
          type: "event",
          visitorId: "visitor_gggggggggggg",
          sessionId: "session_gggggggggggg",
          eventName: "form_submit",
          contact: { email: "double.click@example.com" },
        });

      expect(res.status).toBe(201);
      expect(queryMock).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO leads"), expect.anything());
    });

    it("still accepts the OLD payload shape (no `contact` field at all) exactly as before — backward compatible", async () => {
      queryMock
        .mockResolvedValueOnce(undefined) // BEGIN
        .mockResolvedValueOnce(undefined) // set_config lookup key
        .mockResolvedValueOnce(resolvedProjectRow())
        .mockResolvedValueOnce(undefined) // set_config current_tenant_id
        .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // tracking-config lookup: no row -> honest defaults
        .mockResolvedValueOnce(undefined) // INSERT site_visitors
        .mockResolvedValueOnce(undefined) // INSERT site_sessions
        .mockResolvedValueOnce(undefined) // INSERT site_events
        .mockResolvedValueOnce(undefined); // COMMIT

      const app = buildApp();
      const res = await request(app)
        .post("/api/v1/public/projects/pk_valid/analytics/collect")
        .set("Origin", ALLOWED_ORIGIN)
        .send({
          type: "event",
          visitorId: "visitor_hhhhhhhhhhhh",
          sessionId: "session_hhhhhhhhhhhh",
          eventName: "form_submit",
          properties: { formId: "contact" },
        });

      expect(res.status).toBe(201);
      expect(res.body).toEqual({ tracked: true });
      expect(queryMock).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO leads"), expect.anything());
    });
  });
});
