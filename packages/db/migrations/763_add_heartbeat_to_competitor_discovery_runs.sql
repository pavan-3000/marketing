-- Up Migration
--
-- competitor_discovery_runs had no liveness signal at all (confirmed: no
-- heartbeat column, no reaper, nothing bumping progress) -- the exact same
-- gap weekly_discovery_runs had before migration 737 added
-- last_heartbeat_at to it. Without this, a run that gets stuck at
-- status='running' (e.g. the api process restarts/redeploys mid-run,
-- before the final completed/failed UPDATE) is picked up forever by
-- POST /discover's in-flight check, which always hands back that SAME dead
-- run instead of starting a new one -- the user sees "Searching..." (or a
-- 5-minute poll timeout, repeated on every retry) permanently. bumped by
-- runCompetitorDiscoveryInBackground after each search query completes (real
-- forward progress, not a timer), mirroring weeklyDiscoveryCron.ts's
-- recordStage()-driven heartbeat exactly.
ALTER TABLE competitor_discovery_runs ADD COLUMN last_heartbeat_at timestamptz;

-- Down Migration

ALTER TABLE competitor_discovery_runs DROP COLUMN last_heartbeat_at;
