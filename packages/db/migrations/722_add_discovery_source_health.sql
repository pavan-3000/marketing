-- Up Migration
--
-- Sprint 1.1 ("Restore Reliable Live Company Discovery") Task 5 — provider
-- resilience. The existing discovery waterfall (lib/discoveryRun.ts's
-- runDiscoveryWaterfall, reusing lib/providerWaterfall.ts) already tries
-- every configured discovery_sources row in order and records a per-attempt
-- outcome (success/no_result/error) without ever letting one source's
-- failure abort the run — that part needed no redesign.
--
-- What was missing: nothing remembered a source's outcome ACROSS runs. A
-- source whose upstream is confirmed, repeatedly dead (e.g. Overpass when
-- every configured mirror is down) got hit with a real network request on
-- every single discovery run forever — exactly the "do not repeatedly hammer
-- mirrors" instruction this sprint's diagnosis explicitly warns against, and
-- the opposite of an honest "provider health status based on real requests"
-- (sprint task 5's own wording).
--
-- health_status / consecutive_failures / last_health_checked_at are updated
-- by lib/discoveryRun.ts's recordDiscoverySourceHealth() after every REAL
-- waterfall attempt (never guessed, never set by a migration default beyond
-- the honest "unknown" starting state). A source that has failed
-- DEGRADE_AFTER_CONSECUTIVE_FAILURES (see discoveryRun.ts) times in a row is
-- marked 'degraded'; buildDiscoveryWaterfallProviders then skips a
-- *recently*-checked degraded source (within its own cooldown window)
-- without making a network call at all, recording that skip as a clear,
-- honest "in cooldown" error attempt — a real circuit breaker, not a redesign
-- of the waterfall itself. One real success resets a source straight back to
-- 'healthy'.
ALTER TABLE discovery_sources
  ADD COLUMN health_status text NOT NULL DEFAULT 'unknown'
    CHECK (health_status IN ('unknown', 'healthy', 'degraded')),
  ADD COLUMN consecutive_failures int NOT NULL DEFAULT 0,
  ADD COLUMN last_health_checked_at timestamptz;

CREATE INDEX idx_discovery_sources_health_status ON discovery_sources (health_status);

-- Down Migration

DROP INDEX IF EXISTS idx_discovery_sources_health_status;
ALTER TABLE discovery_sources
  DROP COLUMN IF EXISTS last_health_checked_at,
  DROP COLUMN IF EXISTS consecutive_failures,
  DROP COLUMN IF EXISTS health_status;
