-- Up Migration
--
-- Stage 5 spec Part 5: weekly discovery scheduler config + idempotent
-- per-week job tracking. Previously absent entirely — discovery runs
-- (discovery_sources / discoveryRun.ts) were always manually triggered via
-- POST .../run, with no automation/eligibility/schedule concept anywhere in
-- this schema.
--
-- discovery_automation_settings: one row per project (UNIQUE project_id),
-- created lazily by the API on first PUT rather than seeded, same
-- "settings row created on demand" convention as other per-project settings
-- tables in this codebase. `enabled` + a real `icp_profile_id` pointing at
-- an APPROVED icp_profiles row (enforced at the application layer in
-- weeklyDiscoveryCron.ts / discoveryAutomation.ts, not a DB trigger, same
-- convention as icp_profiles.is_primary's own at-most-one-primary rule being
-- enforced partly at the app layer) are what the weekly scheduler checks for
-- tenant/project eligibility.
CREATE TABLE discovery_automation_settings (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  project_id             uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  enabled                boolean NOT NULL DEFAULT false,
  icp_profile_id         uuid REFERENCES icp_profiles (id) ON DELETE SET NULL,
  weekly_target          int NOT NULL DEFAULT 10 CHECK (weekly_target > 0 AND weekly_target <= 500),
  schedule_day_of_week   int NOT NULL DEFAULT 1 CHECK (schedule_day_of_week BETWEEN 0 AND 6),
  schedule_hour_utc      int NOT NULL DEFAULT 6 CHECK (schedule_hour_utc BETWEEN 0 AND 23),
  timezone               text NOT NULL DEFAULT 'UTC',
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER trg_discovery_automation_settings_set_updated_at
  BEFORE UPDATE ON discovery_automation_settings
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

CREATE UNIQUE INDEX uq_discovery_automation_settings_project ON discovery_automation_settings (project_id);
CREATE INDEX idx_discovery_automation_settings_tenant ON discovery_automation_settings (tenant_id);

ALTER TABLE discovery_automation_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE discovery_automation_settings FORCE ROW LEVEL SECURITY;

CREATE POLICY discovery_automation_settings_isolation ON discovery_automation_settings
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- weekly_discovery_runs: one row per (project, week), the idempotency guard
-- the spec requires ("a retry must never create a duplicate job"). week_start_date
-- is the Monday (UTC) of the ISO week the run covers; the UNIQUE index below
-- is what makes "has this project's weekly job already been created for this
-- week" a single INSERT ... ON CONFLICT DO NOTHING rather than a
-- race-prone SELECT-then-INSERT.
CREATE TABLE weekly_discovery_runs (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  project_id               uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  icp_profile_id           uuid REFERENCES icp_profiles (id) ON DELETE SET NULL,
  week_start_date          date NOT NULL,
  status                   text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed', 'failed', 'partial')),
  organizations_discovered int NOT NULL DEFAULT 0,
  organizations_qualified  int NOT NULL DEFAULT 0,
  error_message            text,
  started_at               timestamptz,
  completed_at             timestamptz,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER trg_weekly_discovery_runs_set_updated_at
  BEFORE UPDATE ON weekly_discovery_runs
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

CREATE UNIQUE INDEX uq_weekly_discovery_runs_project_week ON weekly_discovery_runs (project_id, week_start_date);
CREATE INDEX idx_weekly_discovery_runs_tenant ON weekly_discovery_runs (tenant_id);

ALTER TABLE weekly_discovery_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE weekly_discovery_runs FORCE ROW LEVEL SECURITY;

CREATE POLICY weekly_discovery_runs_isolation ON weekly_discovery_runs
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- Down Migration

DROP POLICY IF EXISTS weekly_discovery_runs_isolation ON weekly_discovery_runs;
DROP TABLE IF EXISTS weekly_discovery_runs;
DROP POLICY IF EXISTS discovery_automation_settings_isolation ON discovery_automation_settings;
DROP TABLE IF EXISTS discovery_automation_settings;
