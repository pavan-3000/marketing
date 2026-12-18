/**
 * Reserved event name for the server-initiated "real diagnostic tracking
 * event" check (Growth Journey Stage 3 completion — see
 * testWebsiteConnection.ts's `trackingVerified` check, and
 * publicAnalytics.ts's collect handler for how it's recognized). Never
 * emitted by the real client-side embed-widget/analytics.js script, and
 * double-underscore-wrapped so a customer's own site events could never
 * accidentally collide with it.
 *
 * When this event name is received, the collect endpoint still runs every
 * real authorization check (unknown/disabled key, origin allowlist,
 * tracking-enabled/DNT gate) — proving the full pipeline genuinely accepts a
 * request for this project — but deliberately writes NO row to
 * site_visitors/site_sessions/site_events, so running this check can never
 * fabricate or inflate a customer's real visitor analytics.
 */
export const ANALYTICS_DIAGNOSTIC_EVENT_NAME = "__devlaunch_connection_test__";
