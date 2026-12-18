/**
 * Shared, honest definition of which `site_events.event_name` values count
 * as a real website-tracker "conversion" (form submission / signup), used by
 * BOTH the public ingestion endpoint (routes/publicAnalytics.ts, to decide
 * whether to attempt a lead-create from a `contact` block) and the
 * authenticated analytics aggregates (lib/siteAnalytics.ts,
 * lib/websiteVisitorIntelligence.ts, to count/report "form submissions" and
 * compute a conversion rate) — a single source of truth so the two can never
 * silently drift apart.
 *
 * Matched case-insensitively since `eventName` is an arbitrary string a
 * customer's own site script chooses to send (see packages/embed-widget/
 * analytics.js's track()), not an enum this backend controls.
 */
export const CONVERSION_EVENT_NAMES = new Set(["form_submit", "conversion"]);

export function isConversionEventName(eventName: string | null | undefined): boolean {
  if (!eventName) return false;
  return CONVERSION_EVENT_NAMES.has(eventName.trim().toLowerCase());
}
