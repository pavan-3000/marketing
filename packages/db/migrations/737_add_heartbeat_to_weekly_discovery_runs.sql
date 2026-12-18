-- Up Migration
--
-- Live Discovery Progress Center: weekly_discovery_runs had no liveness
-- signal at all during a long-running pipeline (confirmed by a direct
-- search of this codebase — no heartbeat column, no BullMQ job.updateProgress
-- usage, anywhere). `last_heartbeat_at` is bumped every time
-- weeklyDiscoveryCron.ts's recordStage() successfully writes a
-- pipeline_stage_executions row for this run (see that function's own doc
-- comment) — i.e. real forward progress, not a timer. A run whose
-- `status = 'running'` but whose `last_heartbeat_at` has gone stale (no
-- stage activity for several minutes) is the honest signal the frontend
-- uses to show "No recent progress — checking worker status" instead of
-- silently assuming the run is still healthy.
ALTER TABLE weekly_discovery_runs ADD COLUMN last_heartbeat_at timestamptz;

-- Down Migration

ALTER TABLE weekly_discovery_runs DROP COLUMN last_heartbeat_at;
