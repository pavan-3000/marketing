import { Router } from "express";
import { createHash } from "node:crypto";
import { z } from "zod";
import { pool } from "../db/pool.js";
import { Errors } from "../lib/httpError.js";
import { rateLimitMiddleware } from "../middleware/rateLimit.js";
import { env } from "../config/env.js";
import { logger } from "../lib/logger.js";
import { isLikelyBot } from "../lib/botDetection.js";
import { parseUserAgent } from "../lib/userAgentParser.js";
import { leadInputSchema, ingestLead } from "../lib/leadIngestion.js";
import { recordLeadVisitorCorrelation } from "../lib/visitorLeadCorrelation.js";
import { normalizeEmail } from "../lib/dedup.js";
import { CONVERSION_EVENT_NAMES } from "../lib/conversionEventNames.js";
import { redactSensitiveProperties } from "../lib/sensitivePropertyRedaction.js";
import { ANALYTICS_DIAGNOSTIC_EVENT_NAME } from "../lib/analyticsDiagnosticEvent.js";

/**
 * Mounted at /api/v1/public (app.ts is off-limits this round — mount this
 * router there alongside publicLeadsRouter/publicLandingPagesRouter, with
 * the same `publicCors` reflect-any-origin + per-route allowlist-check
 * pattern — see this feature's handback for the exact line).
 *
 * Milestone 2 (P1): real first-party website analytics ingestion. The
 * GENERAL-PURPOSE counterpart to publicLandingPages.ts's `/track` endpoint
 * (which stays exactly as-is for landing-page-specific page_view/
 * form_submit/download events feeding the existing experiment_results A/B
 * pipeline) — this endpoint is for the new site-wide tracking snippet
 * (packages/embed-widget/analytics.js), usable on ANY page of a tracked
 * site, not just a published landing page.
 *
 * Unauthenticated-by-design, protected the SAME way as every other public
 * endpoint in this codebase:
 *   1. The project's own public_api_key in the URL.
 *   2. An Origin allowlist checked against the project's allowed_origins.
 *   3. Rate limiting, per IP and per key (higher default allowance than
 *      the lead-capture endpoints — see env.publicAnalyticsRateLimitPer*).
 *   4. IP hashed (never stored raw) for rate-limit keying only — no IP is
 *      ever written to site_visitors/site_sessions/site_pageviews/site_events.
 *
 * Bot filtering: a deterministic, honestly-incomplete User-Agent check (see
 * src/lib/botDetection.ts) computed once, at session creation, and stored
 * on site_sessions.is_bot. Bot sessions/pageviews/events are still written
 * (transparency — nothing is silently dropped), but
 * src/lib/siteAnalytics.ts excludes them from the real traffic numbers it
 * reports.
 *
 * Device/browser/OS: also computed once, at session creation, from the
 * same real User-Agent header, via the deterministic best-effort
 * classifier src/lib/userAgentParser.ts, and stored on
 * site_sessions.device_type/browser/os. No IP-geolocation (no country/
 * region) is computed here — see 654_add_device_geo_to_site_sessions.sql
 * for why those columns exist but stay honestly NULL for now.
 *
 * Tracking-consent gate: before anything is written, this endpoint checks
 * the project's website_tracking_configs row (655_create_website_tracking_
 * configs.sql) — if tracking is disabled, or DNT is honored and this
 * request's own DNT header is set, the beacon is accepted (201) but
 * silently dropped, never written anywhere.
 */
export const publicAnalyticsRouter = Router();

function hashIp(ip: string): string {
  return createHash("sha256").update(ip).digest("hex").slice(0, 32);
}

const perIpLimiter = rateLimitMiddleware({
  windowMs: 60_000,
  max: env.publicAnalyticsRateLimitPerIpPerMin,
  name: "public-analytics-ip",
  keyFn: (req) => hashIp(req.ip ?? "unknown"),
});

const perKeyLimiter = rateLimitMiddleware({
  windowMs: 60_000,
  max: env.publicAnalyticsRateLimitPerKeyPerMin,
  name: "public-analytics-key",
  keyFn: (req) => req.params.projectPublicKey,
});

const publicKeyParamSchema = z.string().trim().min(8).max(200);

const trackingFieldSchema = z.string().trim().max(2048).optional();
const shortFieldSchema = z.string().trim().max(500).optional();

const collectSchema = z.object({
  type: z.enum(["pageview", "event"]),
  visitorId: z.string().trim().min(8).max(100),
  sessionId: z.string().trim().min(8).max(100),
  // Opaque, client-generated idempotency token for THIS beacon (not the
  // visitor/session) — see migration
  // 755_add_client_event_id_to_site_pageviews_and_events.sql. Optional so
  // older cached copies of analytics.js (or any other caller) that never
  // send one keep working exactly as before, with no dedup applied to them.
  eventId: z.string().trim().min(8).max(100).optional(),
  url: trackingFieldSchema,
  path: shortFieldSchema,
  referrer: trackingFieldSchema,
  utmSource: shortFieldSchema,
  utmMedium: shortFieldSchema,
  utmCampaign: shortFieldSchema,
  utmTerm: shortFieldSchema,
  utmContent: shortFieldSchema,
  // Custom-event fields — required when type === "event", ignored otherwise.
  eventName: z.string().trim().min(1).max(200).optional(),
  properties: z.record(z.string(), z.unknown()).optional(),
  // Real-conversion gap closed here: a generic `event` beacon (unlike the
  // landing-page builder's own structured form) carries no guaranteed
  // contact fields at all — `properties` above is an arbitrary bag a
  // customer's own site script controls, so it's never trusted as the
  // source of a real CRM lead. `contact` is a SEPARATE, narrow, validated
  // block a customer's form-submit tracking call can optionally include
  // (see POST handler below: only a form_submit/conversion event whose
  // `contact.email` actually parses as a real email ever creates a lead —
  // never fabricated, never inferred from `properties`). Purely additive:
  // existing callers that never send `contact` are completely unaffected,
  // same "graceful if-present" convention as
  // src/lib/visitorLeadCorrelation.ts's visitorId/sessionId.
  contact: z
    .object({
      email: z.string().trim().email().max(320).optional(),
      name: z.string().trim().max(200).optional(),
      phone: z.string().trim().max(50).optional(),
    })
    .optional(),
});

interface ResolvedProject {
  id: string;
  tenantId: string;
}

type ProjectResolution =
  | { ok: true; project: ResolvedProject }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "forbidden_origin" };

/**
 * Visitor-analytics authorization is DELIBERATELY SEPARATE from
 * `projects.public_widget_enabled`/`allowed_origins` (the lead-capture
 * widget's own gate, still used as-is by publicLeads.ts/
 * publicLandingPages.ts — untouched here). Those two were previously shared
 * by this endpoint too, which meant a customer had to go enable "accept
 * submissions from this widget" (a lead-capture/chat setting) just to get
 * their *analytics* tracking script authorized — confusing, and wrong: a
 * site can reasonably want visit tracking without accepting lead-capture
 * submissions, or vice versa.
 *
 * Instead, the permitted origin for analytics is derived automatically from
 * the project's own saved `project_profiles.website_url` (Stage 3's
 * "Connect your website" step, routes/profile.ts) — the moment a customer
 * saves that address, their site's origin is authorized; no separate toggle,
 * no manual "allowed origins" list to maintain, and it can never drift out
 * of sync with what's actually saved. Comparison is by host only (scheme
 * and path are irrelevant to CORS-style origin checks), case-insensitive,
 * and tolerant of a "www." prefix on either side (a very common mismatch
 * that would otherwise lock out a real, correctly-configured site).
 */
function hostOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).host.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

// Distinguishes "unknown/disabled key" (404) from "known key, disallowed
// origin" (403) -- same two-outcome split as routes/publicLeads.ts, so a
// misconfigured-but-real project's CORS error is never masked as a 404.
async function resolveProject(
  client: import("pg").PoolClient,
  projectPublicKey: string,
  origin: string | null,
): Promise<ProjectResolution> {
  await client.query("SELECT set_config('app.lookup_public_api_key', $1, true)", [projectPublicKey]);

  const projectResult = await client.query(
    `SELECT p.id, p.tenant_id, pp.website_url
     FROM projects p
     LEFT JOIN project_profiles pp ON pp.project_id = p.id AND pp.tenant_id = p.tenant_id
     WHERE p.public_api_key = $1`,
    [projectPublicKey],
  );

  if (projectResult.rowCount === 0) {
    return { ok: false, reason: "not_found" };
  }

  const project = projectResult.rows[0];
  const savedHost = hostOf(project.website_url);
  const originHost = hostOf(origin);
  if (!savedHost || !originHost || savedHost !== originHost) {
    return { ok: false, reason: "forbidden_origin" };
  }

  await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [project.tenant_id]);
  return { ok: true, project: { id: project.id, tenantId: project.tenant_id } };
}

/**
 * The real conversion-to-CRM bridge this file was missing: called only for
 * a form_submit/conversion event that carries a real `contact.email` (see
 * collectSchema's `contact` field and the POST handler's guard above).
 * Reuses the EXACT same ingestLead() path every other real lead in this
 * codebase goes through (src/lib/leadIngestion.ts) — never a second
 * lead-insert mechanism — tagged source: 'website_tracker' (distinct from
 * 'public_widget', which already means the separate lead-capture widget /
 * landing-page builder form) so the two can be told apart in reporting.
 *
 * UTM/referrer/landing_url are read back from the just-upserted
 * site_sessions row rather than from this beacon's own body: per this
 * file's own ON-CONFLICT-DO-NOTHING session-insert convention, those are
 * fixed at first contact — a form_submit beacon fired later in the session
 * usually carries none of them itself, so reading the session row is what
 * actually "passes through the real UTM/referrer/landing_url already
 * captured on the session" rather than silently losing it.
 *
 * Links back to the triggering visitor/session via the EXISTING
 * leads.visitor_id/session_id columns (505_add_visitor_session_to_leads.sql)
 * — no new FK column needed — using the same recordLeadVisitorCorrelation()
 * helper routes/publicLeads.ts and routes/publicLandingPages.ts already
 * call for this exact purpose.
 */
async function maybeCreateLeadFromConversionEvent(
  client: import("pg").PoolClient,
  project: ResolvedProject,
  body: z.infer<typeof collectSchema>,
  origin: string | null,
): Promise<void> {
  const email = body.contact?.email;
  if (!email) return;
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail) return;

  // Idempotency / duplicate-resubmission guard: a real visitor double-
  // clicking submit, or reloading the page right after a successful submit,
  // re-fires the SAME form_submit beacon for the SAME session. ingestLead()
  // itself has no built-in dedup (every call is an unconditional INSERT —
  // by design, since it's the same path internal/import callers use for
  // genuinely distinct repeat submissions), so this is a single, narrow
  // check scoped to this one conversion path: same tenant+project+session
  // with the same normalized email already has a lead, reusing dedup.ts's
  // normalizeEmail — the same normalizer leadPromotion.ts already uses for
  // cross-lead contact dedup — rather than inventing a second mechanism.
  const existing = await client.query(
    `SELECT id FROM leads WHERE tenant_id = $1 AND project_id = $2 AND session_id = $3 AND lower(trim(email)) = $4 LIMIT 1`,
    [project.tenantId, project.id, body.sessionId, normalizedEmail],
  );
  if (existing.rowCount && existing.rowCount > 0) {
    logger.info(
      { projectId: project.id, sessionId: body.sessionId },
      "public analytics conversion event: duplicate resubmission for this session/email, lead not re-created",
    );
    return;
  }

  const sessionResult = await client.query<{
    referrer: string | null;
    landing_url: string | null;
    utm_source: string | null;
    utm_medium: string | null;
    utm_campaign: string | null;
    utm_term: string | null;
    utm_content: string | null;
  }>(
    `SELECT referrer, landing_url, utm_source, utm_medium, utm_campaign, utm_term, utm_content
     FROM site_sessions WHERE tenant_id = $1 AND project_id = $2 AND session_id = $3`,
    [project.tenantId, project.id, body.sessionId],
  );
  const session = sessionResult.rows[0] ?? {
    referrer: null,
    landing_url: null,
    utm_source: null,
    utm_medium: null,
    utm_campaign: null,
    utm_term: null,
    utm_content: null,
  };

  const referrerUrl = (session.referrer ?? body.referrer ?? "").trim().slice(0, 500);

  const input = leadInputSchema.parse({
    name: body.contact?.name,
    email,
    customFields: {
      phone: body.contact?.phone ?? null,
      eventName: body.eventName,
      landingUrl: session.landing_url ?? body.url ?? null,
      properties: body.properties ?? {},
    },
    utmSource: session.utm_source ?? body.utmSource,
    utmMedium: session.utm_medium ?? body.utmMedium,
    utmCampaign: session.utm_campaign ?? body.utmCampaign,
    utmTerm: session.utm_term ?? body.utmTerm,
    utmContent: session.utm_content ?? body.utmContent,
    referrerUrl: referrerUrl.length > 0 ? referrerUrl : undefined,
  });

  const lead = await ingestLead({
    client,
    tenantId: project.tenantId,
    projectId: project.id,
    input,
    source: "website_tracker",
    origin,
  });

  await recordLeadVisitorCorrelation(client, project.tenantId, lead.id, body.visitorId, body.sessionId);
}

function derivePath(url: string | undefined): string {
  if (!url) return "/";
  try {
    return new URL(url).pathname || "/";
  } catch {
    // Not an absolute URL (e.g. the client only sent a path) — use it as-is,
    // truncated to a sane length.
    return url.slice(0, 500);
  }
}

/**
 * POST /api/v1/public/projects/:projectPublicKey/analytics/collect
 *
 * Accepts either a `pageview` beacon (written to site_pageviews, plus a
 * site_sessions upsert so a session's referrer/landing_url/UTM/is_bot are
 * captured once, at first contact) or a custom `event` beacon (written to
 * site_events). Both always upsert site_visitors (first_seen_at/
 * last_seen_at) and ensure a site_sessions row exists for the given
 * sessionId — a page firing a custom event before its first pageview (e.g.
 * a click handler higher up the page) still gets a valid session row.
 */
publicAnalyticsRouter.post(
  "/projects/:projectPublicKey/analytics/collect",
  perIpLimiter,
  perKeyLimiter,
  async (req, res, next) => {
    const client = await pool.connect();
    let settled = false;
    let rollbackFailed = false;
    try {
      const projectPublicKey = publicKeyParamSchema.parse(req.params.projectPublicKey);
      const origin = req.header("origin") ?? null;
      const body = collectSchema.parse(req.body);

      if (body.type === "event" && !body.eventName) {
        client.release();
        settled = true;
        next(Errors.badRequest("eventName is required when type is 'event'"));
        return;
      }

      await client.query("BEGIN");
      const resolution = await resolveProject(client, projectPublicKey, origin);
      if (!resolution.ok) {
        await client.query("ROLLBACK");
        settled = true;
        client.release();
        if (resolution.reason === "forbidden_origin") {
          logger.warn({ projectPublicKey, origin }, "public analytics beacon rejected: origin not allowlisted");
          next(Errors.forbidden("Origin not allowed for this project"));
        } else {
          logger.warn({ projectPublicKey, origin }, "public analytics beacon rejected: unknown/disabled project public key");
          next(Errors.notFound("Unknown or disabled project key"));
        }
        return;
      }
      const project = resolution.project;

      // Per-project SERVER-SIDE tracking config (see
      // packages/db/migrations/655_create_website_tracking_configs.sql) —
      // distinct from the UNRELATED consent_records table (outbound-email
      // compliance). A project with no row yet gets the honest defaults
      // (tracking_enabled=true, respect_dnt=true), matching this column's
      // own DEFAULTs, so existing projects are unaffected until a tenant
      // actually configures this. If tracking is disabled, or DNT is being
      // respected and this request's own DNT header says the visitor asked
      // not to be tracked, the event is honestly dropped — the customer's
      // site still gets a normal 201 (a dropped analytics beacon must never
      // surface as an error to the embedding page, same posture as every
      // other failure mode in this file).
      const trackingConfigResult = await client.query<{ tracking_enabled: boolean; respect_dnt: boolean }>(
        `SELECT tracking_enabled, respect_dnt FROM website_tracking_configs WHERE tenant_id = $1 AND project_id = $2`,
        [project.tenantId, project.id],
      );
      const trackingConfig = trackingConfigResult.rows[0] ?? { tracking_enabled: true, respect_dnt: true };
      const dntRequested = req.header("dnt") === "1";
      if (!trackingConfig.tracking_enabled || (trackingConfig.respect_dnt && dntRequested)) {
        await client.query("ROLLBACK");
        settled = true;
        client.release();
        logger.info(
          { projectId: project.id, trackingEnabled: trackingConfig.tracking_enabled, dntRequested },
          "public analytics beacon dropped: tracking disabled or DNT honored for this project",
        );
        res.status(201).json({ tracked: false });
        return;
      }

      // Server-initiated diagnostic ping (Growth Journey Stage 3's Test
      // Connection check — see lib/analyticsDiagnosticEvent.ts). Every real
      // authorization/consent check above already ran and passed for this
      // exact project, which is the real thing this check exists to prove —
      // deliberately returns here WITHOUT writing any
      // site_visitors/site_sessions/site_events row, so it can never
      // fabricate or inflate a customer's real visitor analytics.
      if (body.type === "event" && body.eventName === ANALYTICS_DIAGNOSTIC_EVENT_NAME) {
        await client.query("ROLLBACK");
        settled = true;
        client.release();
        logger.info({ projectId: project.id }, "public analytics diagnostic ping accepted (no rows written)");
        res.status(201).json({ tracked: true, diagnostic: true });
        return;
      }

      const userAgent = req.header("user-agent") ?? null;
      const isBot = isLikelyBot(userAgent);
      const { deviceType, browser, os } = parseUserAgent(userAgent);

      await client.query(
        `INSERT INTO site_visitors (tenant_id, project_id, visitor_id, first_seen_at, last_seen_at)
         VALUES ($1, $2, $3, now(), now())
         ON CONFLICT (tenant_id, project_id, visitor_id)
         DO UPDATE SET last_seen_at = now()`,
        [project.tenantId, project.id, body.visitorId],
      );

      // Session row is created once, at first contact (pageview or event),
      // capturing referrer/landing_url/UTM/is_bot at that moment only — a
      // later beacon for the same sessionId never overwrites these (an
      // ON CONFLICT DO NOTHING insert), matching a real session's "these
      // are fixed at session start" semantics.
      await client.query(
        `INSERT INTO site_sessions (
           tenant_id, project_id, visitor_id, session_id, started_at,
           referrer, landing_url, utm_source, utm_medium, utm_campaign, utm_term, utm_content,
           user_agent, is_bot, device_type, browser, os
         )
         VALUES ($1, $2, $3, $4, now(), $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
         ON CONFLICT (tenant_id, project_id, session_id) DO NOTHING`,
        [
          project.tenantId,
          project.id,
          body.visitorId,
          body.sessionId,
          body.referrer ?? null,
          body.url ?? null,
          body.utmSource ?? null,
          body.utmMedium ?? null,
          body.utmCampaign ?? null,
          body.utmTerm ?? null,
          body.utmContent ?? null,
          userAgent,
          isBot,
          deviceType,
          browser,
          os,
        ],
      );

      if (body.type === "pageview") {
        // ON CONFLICT DO NOTHING against the partial unique index on
        // (tenant_id, project_id, client_event_id) — a resubmitted beacon
        // (same eventId) is silently ignored rather than double-counted; a
        // beacon with no eventId (older snippet) always inserts, matching
        // this endpoint's pre-existing behavior exactly.
        await client.query(
          `INSERT INTO site_pageviews (tenant_id, project_id, session_id, url, path, viewed_at, client_event_id)
           VALUES ($1, $2, $3, $4, $5, now(), $6)
           ON CONFLICT (tenant_id, project_id, client_event_id) WHERE client_event_id IS NOT NULL DO NOTHING`,
          [project.tenantId, project.id, body.sessionId, body.url ?? "", body.path ?? derivePath(body.url), body.eventId ?? null],
        );
      } else {
        // Privacy gate: `properties` is an arbitrary jsonb bag a customer's
        // own site script controls (see packages/embed-widget/analytics.js's
        // track()) — nothing stops that script from accidentally (or
        // carelessly) passing a raw password/SSN/card-number field through
        // it. redactSensitiveProperties() strips/redacts any key that looks
        // like sensitive form data BEFORE it is ever written, so this table
        // can never become a store of secrets this platform never asked for
        // (spec: "no collection of sensitive form data"). This is additive
        // defense-in-depth: it does not change the `contact` block's own
        // narrow, explicit email/name/phone fields below, which are already
        // the only fields ever used to create a lead.
        const safeProperties = redactSensitiveProperties(body.properties ?? {});
        await client.query(
          `INSERT INTO site_events (tenant_id, project_id, session_id, event_name, properties, occurred_at, client_event_id)
           VALUES ($1, $2, $3, $4, $5::jsonb, now(), $6)
           ON CONFLICT (tenant_id, project_id, client_event_id) WHERE client_event_id IS NOT NULL DO NOTHING`,
          [project.tenantId, project.id, body.sessionId, body.eventName, JSON.stringify(safeProperties), body.eventId ?? null],
        );

        // Closes the real gap: this endpoint previously wrote a form_submit
        // beacon as telemetry ONLY — never reaching the CRM. Only ever
        // fires for an event the caller tagged as a real conversion AND
        // that actually carries a real, validated email (never fabricated,
        // never inferred from the arbitrary `properties` bag) — an
        // anonymous pageview/click never reaches this branch at all.
        if (body.eventName && CONVERSION_EVENT_NAMES.has(body.eventName.trim().toLowerCase()) && body.contact?.email) {
          await maybeCreateLeadFromConversionEvent(client, project, body, origin);
        }
      }

      await client.query("COMMIT");
      settled = true;
      client.release();
      res.status(201).json({ tracked: true });
    } catch (err) {
      if (!settled) {
        await client.query("ROLLBACK").catch(() => {
          rollbackFailed = true;
        });
        client.release(rollbackFailed);
      }
      next(err);
    }
  },
);
