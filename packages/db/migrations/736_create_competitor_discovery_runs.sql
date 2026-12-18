-- Up Migration
--
-- Competitor discovery as a background run: POST /competitors/discover used
-- to run the full search + up-to-12-candidate crawl + relevance-scoring
-- pipeline synchronously inside the HTTP request — on a production host
-- sitting behind Cloudflare's proxy, Cloudflare's own edge timeout (~100s,
-- not configurable below Enterprise) cuts the connection and returns a 524
-- long before this pipeline can finish, regardless of nginx's own
-- proxy_read_timeout. This table lets the route return immediately (202 +
-- runId) and do the real work after responding, via
-- apps/api/src/db/pool.ts's existing withTenantContext helper (the
-- sanctioned pattern for "a write that happens outside any HTTP request" —
-- see its own doc comment) — no new queue/worker needed, since every
-- dependency (search providers, crawl4ai client, relevance scoring) already
-- lives in apps/api itself and apps/api is a long-running process, not
-- serverless.
CREATE TABLE competitor_discovery_runs (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  project_id     uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed', 'failed')),
  result         jsonb,
  error_message  text,
  requested_by   uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  started_at     timestamptz,
  completed_at   timestamptz
);

CREATE INDEX idx_competitor_discovery_runs_project ON competitor_discovery_runs (project_id, created_at DESC);
CREATE INDEX idx_competitor_discovery_runs_tenant ON competitor_discovery_runs (tenant_id);

ALTER TABLE competitor_discovery_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE competitor_discovery_runs FORCE ROW LEVEL SECURITY;

CREATE POLICY competitor_discovery_runs_isolation ON competitor_discovery_runs
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- Down Migration

DROP POLICY IF EXISTS competitor_discovery_runs_isolation ON competitor_discovery_runs;
DROP TABLE IF EXISTS competitor_discovery_runs;
