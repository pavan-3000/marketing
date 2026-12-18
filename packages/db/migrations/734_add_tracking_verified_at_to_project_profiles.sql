-- Up Migration
--
-- Growth Journey Stage 3 fix: a customer must NOT have to wait for a real
-- human visitor to complete Visitor Analytics setup. tracking_verified_at is
-- set exactly once, server-side, by
-- apps/api/src/lib/testWebsiteConnection.ts's trackingVerified check, only
-- after a real diagnostic event (see apps/api/src/lib/analyticsDiagnosticEvent.ts)
-- was actually accepted by the real public ingestion endpoint
-- (apps/api/src/routes/publicAnalytics.ts) -- never set speculatively, never
-- cleared once set (a transient later failure, e.g. the site going down,
-- must not un-complete a stage the customer already finished). Read by
-- apps/api/src/lib/journeyStages.ts's visitorAnalyticsSignal as an
-- independent OR alongside the pre-existing "a real visitor session exists"
-- signal, so neither legacy tenants nor newly-verified ones regress.
ALTER TABLE project_profiles ADD COLUMN IF NOT EXISTS tracking_verified_at timestamptz;

-- Down Migration

ALTER TABLE project_profiles DROP COLUMN IF EXISTS tracking_verified_at;
