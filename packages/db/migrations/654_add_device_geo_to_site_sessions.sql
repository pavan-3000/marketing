-- Up Migration
--
-- Website Visitor Intelligence follow-up: `site_sessions` already stores the
-- raw `user_agent` string (see 501_create_site_sessions.sql) but nothing
-- parsed it into device/browser/OS categories, and nothing geolocated a
-- session's country/region. This migration adds both as real columns,
-- computed/populated honestly:
--
-- device_type/browser/os: populated at ingestion time
-- (apps/api/src/routes/publicAnalytics.ts) from the real User-Agent header,
-- via the new deterministic, best-effort classifier
-- apps/api/src/lib/userAgentParser.ts (same "deterministic, not ML"
-- convention as botDetection.ts — see that module's own honesty note).
-- Nullable because a session row can predate this column (existing rows)
-- or have no User-Agent at all.
--
-- country/region: NOT populated by this migration. This codebase has no
-- existing IP-geolocation capability (checked apps/api/src/lib for
-- geoip/ipapi/maxmind/ipinfo — none exist), and no third-party
-- geolocation provider is configured or approved to call out to with a
-- visitor's real IP (privacy-sensitive, and this endpoint already goes out
-- of its way to never persist a raw IP — see publicAnalytics.ts's own doc
-- comment). Adding these columns now (always NULL until a real provider is
-- wired up in a follow-up) is the honest choice over either fabricating a
-- country or leaving the schema gap undocumented.
ALTER TABLE site_sessions
  ADD COLUMN device_type text CHECK (device_type IN ('desktop', 'mobile', 'tablet', 'unknown')),
  ADD COLUMN browser     text CHECK (browser IN ('chrome', 'safari', 'firefox', 'edge', 'other', 'unknown')),
  ADD COLUMN os          text CHECK (os IN ('windows', 'macos', 'ios', 'android', 'linux', 'other', 'unknown')),
  ADD COLUMN country     text, -- always NULL for now — see comment above; honest gap, not a guess
  ADD COLUMN region      text; -- always NULL for now — see comment above; honest gap, not a guess

CREATE INDEX idx_site_sessions_device_type ON site_sessions (tenant_id, project_id, device_type);
CREATE INDEX idx_site_sessions_browser ON site_sessions (tenant_id, project_id, browser);
CREATE INDEX idx_site_sessions_os ON site_sessions (tenant_id, project_id, os);

-- Down Migration

DROP INDEX IF EXISTS idx_site_sessions_os;
DROP INDEX IF EXISTS idx_site_sessions_browser;
DROP INDEX IF EXISTS idx_site_sessions_device_type;

ALTER TABLE site_sessions
  DROP COLUMN IF EXISTS region,
  DROP COLUMN IF EXISTS country,
  DROP COLUMN IF EXISTS os,
  DROP COLUMN IF EXISTS browser,
  DROP COLUMN IF EXISTS device_type;
