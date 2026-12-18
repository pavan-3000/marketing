import type { PoolClient } from "pg";

/**
 * Real installation-verification for the analytics tracking snippet
 * (packages/embed-widget/analytics.js -> apps/api/src/routes/publicAnalytics.ts).
 *
 * NEW FILE, deliberately separate from lib/siteAnalytics.ts (which a
 * sibling change is actively touching for device/browser/OS categorization)
 * to keep this diff additive and collision-free. Reads the SAME
 * site_sessions table that lib/siteAnalytics.ts reads — no new schema.
 *
 * The honesty rule this exists to satisfy: a customer can copy the embed
 * snippet and never actually paste it anywhere, or paste it on the wrong
 * site, and today's dashboard has zero way to tell them that. Every field
 * below is a real SQL aggregate over rows an actual tracked beacon wrote —
 * nothing here is a guessed/assumed boolean.
 */
export interface InstallationStatus {
  /** Hours threshold used to decide `verified` below (not configurable by the caller yet, but surfaced for clarity). */
  thresholdHours: number;
  /** True only when a real, non-bot site_sessions row exists within thresholdHours. */
  verified: boolean;
  /** ISO timestamp of the single most recent session ever seen for this project (bot or not), or null if none ever arrived. */
  lastEventAt: string | null;
  /** Host (e.g. "www.example.com") parsed from that most-recent session's landing_url, or null if it had none/was unparseable. */
  lastEventDomain: string | null;
  /** True when lastEventDomain is known but doesn't match any of the project's allowed_origins hosts — a real, surfaceable misconfiguration signal. */
  domainMismatch: boolean;
  /** Total non-bot sessions ever recorded for this project (for context — "verified" only looks at the recent window, this shows the full history exists or doesn't). */
  totalSessionsEver: number;
  /**
   * Growth Journey Stage 3 fix: when a real diagnostic event has been
   * accepted by the real ingestion endpoint (see
   * lib/testWebsiteConnection.ts's `trackingVerified` check), this is set
   * exactly once and never cleared — independent of whether any real human
   * visitor has ever arrived. null until that has happened.
   */
  trackingSetupVerifiedAt: string | null;
}

function hostOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).host || null;
  } catch {
    return null;
  }
}

export async function computeInstallationStatus(
  tenantDb: PoolClient,
  tenantId: string,
  projectId: string,
  opts: { thresholdHours?: number } = {},
): Promise<InstallationStatus> {
  const thresholdHours = Math.max(1, Math.min(24 * 30, Math.trunc(opts.thresholdHours ?? 24)));
  const since = `now() - interval '${thresholdHours} hours'`;

  const lastSessionResult = await tenantDb.query<{ started_at: string; landing_url: string | null }>(
    `SELECT started_at, landing_url
     FROM site_sessions
     WHERE tenant_id = $1 AND project_id = $2
     ORDER BY started_at DESC
     LIMIT 1`,
    [tenantId, projectId],
  );

  const recentNonBotResult = await tenantDb.query<{ count: number }>(
    `SELECT count(*)::int AS count
     FROM site_sessions
     WHERE tenant_id = $1 AND project_id = $2 AND is_bot = false AND started_at >= ${since}`,
    [tenantId, projectId],
  );

  const totalSessionsResult = await tenantDb.query<{ count: number }>(
    `SELECT count(*)::int AS count
     FROM site_sessions
     WHERE tenant_id = $1 AND project_id = $2 AND is_bot = false`,
    [tenantId, projectId],
  );

  const allowedOriginsResult = await tenantDb.query<{ allowed_origins: string[] | null }>(
    `SELECT allowed_origins FROM projects WHERE id = $1 AND tenant_id = $2`,
    [projectId, tenantId],
  );

  const trackingVerifiedResult = await tenantDb.query<{ tracking_verified_at: string | null }>(
    `SELECT tracking_verified_at FROM project_profiles WHERE tenant_id = $1 AND project_id = $2`,
    [tenantId, projectId],
  );

  const lastRow = lastSessionResult.rows[0];
  const lastEventAt = lastRow?.started_at ?? null;
  const lastEventDomain = hostOf(lastRow?.landing_url ?? null);

  const allowedOrigins = allowedOriginsResult.rows[0]?.allowed_origins ?? [];
  const allowedHosts = allowedOrigins.map((origin) => hostOf(origin)).filter((h): h is string => Boolean(h));
  const domainMismatch = Boolean(lastEventDomain) && allowedHosts.length > 0 && !allowedHosts.includes(lastEventDomain as string);

  return {
    thresholdHours,
    verified: (recentNonBotResult.rows[0]?.count ?? 0) > 0,
    lastEventAt,
    lastEventDomain,
    domainMismatch,
    totalSessionsEver: totalSessionsResult.rows[0]?.count ?? 0,
    trackingSetupVerifiedAt: trackingVerifiedResult.rows[0]?.tracking_verified_at ?? null,
  };
}
